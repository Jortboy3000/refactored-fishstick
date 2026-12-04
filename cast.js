// Play on the TV. Stream itself talks to the TV, and the TV fetches the video straight from
// Stream, so it works from any phone or browser, over plain http on your home network.
//
//  Chromecast / Google TV / "Chromecast built-in" TVs: found with mDNS, controlled over the
//    Cast protocol (TLS on port 8009) using Google's Default Media Receiver.
//  DLNA smart TVs (most Samsung, LG, Sony, Philips…): found with SSDP, controlled with UPnP
//    AVTransport. The TV plays the original file with its own decoder.
import tls from 'node:tls'
import dgram from 'node:dgram'
import makeMdns from 'multicast-dns'

const UA = 'Stream/1.0 (personal media app)'
const devices = new Map() // id -> { id, name, kind: 'chromecast'|'dlna', host, port, control?, rendering?, seen }
const manual = new Set() // "host" or "host:port" added by hand
let lastScan = 0

// ------------------------------------------------------------------ finding TVs
export async function discover ({ fresh = false } = {}) {
  if (fresh || Date.now() - lastScan > 30_000) {
    lastScan = Date.now()
    await Promise.all([scanCast(), scanDlna(), ...[...manual].map(probeManual)])
  }
  const cutoff = Date.now() - 10 * 60_000
  return [...devices.values()].filter(d => d.seen > cutoff || d.manual).sort((a, b) => a.name.localeCompare(b.name))
}

function scanCast () {
  return new Promise(resolve => {
    let mdns
    try { mdns = makeMdns({ reuseAddr: true }) } catch { return resolve() }
    const found = new Map() // instance name -> partial
    const finish = () => { try { mdns.destroy() } catch {} resolve() }
    mdns.on('error', finish)
    mdns.on('response', r => {
      const all = [...r.answers, ...r.additionals]
      const ips = Object.fromEntries(all.filter(a => a.type === 'A').map(a => [a.name, a.data]))
      for (const a of all) {
        if (a.type === 'PTR' && a.name === '_googlecast._tcp.local') found.set(a.data, found.get(a.data) || {})
        if (a.type === 'SRV' && a.name.endsWith('._googlecast._tcp.local')) Object.assign(found.get(a.name) || found.set(a.name, {}).get(a.name), { port: a.data.port, target: a.data.target })
        if (a.type === 'TXT' && a.name.endsWith('._googlecast._tcp.local')) {
          const txt = Object.fromEntries([].concat(a.data).map(b => String(b)).map(s => [s.slice(0, s.indexOf('=')), s.slice(s.indexOf('=') + 1)]))
          Object.assign(found.get(a.name) || found.set(a.name, {}).get(a.name), { fn: txt.fn, md: txt.md })
        }
      }
      for (const [inst, d] of found) {
        const host = d.target && ips[d.target]
        if (!host) continue
        const id = 'cc:' + host
        devices.set(id, { id, kind: 'chromecast', name: d.fn || inst.split('._googlecast')[0], model: d.md || 'Chromecast', host, port: d.port || 8009, seen: Date.now() })
      }
    })
    mdns.query({ questions: [{ name: '_googlecast._tcp.local', type: 'PTR' }] })
    setTimeout(() => mdns.query({ questions: [{ name: '_googlecast._tcp.local', type: 'PTR' }] }), 1000)
    setTimeout(finish, 3000)
  })
}

function scanDlna () {
  return new Promise(resolve => {
    let sock
    try { sock = dgram.createSocket({ type: 'udp4', reuseAddr: true }) } catch { return resolve() }
    const locations = new Set()
    sock.on('error', () => { try { sock.close() } catch {} resolve() })
    sock.on('message', buf => {
      const loc = /^location:\s*(\S+)/im.exec(buf.toString())?.[1]
      if (loc) locations.add(loc)
    })
    const msg = Buffer.from(['M-SEARCH * HTTP/1.1', 'HOST: 239.255.255.250:1900', 'MAN: "ssdp:discover"', 'MX: 2',
      'ST: urn:schemas-upnp-org:device:MediaRenderer:1', `USER-AGENT: ${UA}`, '', ''].join('\r\n'))
    sock.bind(0, () => {
      const send = () => sock.send(msg, 1900, '239.255.255.250', () => {})
      send(); setTimeout(send, 800)
    })
    setTimeout(async () => {
      try { sock.close() } catch {}
      await Promise.all([...locations].map(l => describeDlna(l).catch(() => {})))
      resolve()
    }, 2800)
  })
}

// Read a DLNA TV's description: its name and where to send play/pause
async function describeDlna (location, extra = {}) {
  const r = await fetch(location, { signal: AbortSignal.timeout(4000), headers: { 'User-Agent': UA } })
  const xml = await r.text()
  const tag = (s, t) => new RegExp(`<(?:\\w+:)?${t}>([^<]*)</(?:\\w+:)?${t}>`, 'i').exec(s)?.[1]?.trim()
  const service = type => {
    for (const m of xml.matchAll(/<(?:\w+:)?service>([\s\S]*?)<\/(?:\w+:)?service>/gi)) {
      if (new RegExp(`service:${type}:`, 'i').test(tag(m[1], 'serviceType') || '')) return new URL(tag(m[1], 'controlURL'), location).href
    }
    return null
  }
  const control = service('AVTransport')
  if (!control) return null
  const host = new URL(location).hostname
  const id = 'dlna:' + (tag(xml, 'UDN') || location)
  const d = { id, kind: 'dlna', name: decodeXml(tag(xml, 'friendlyName') || host), model: decodeXml(tag(xml, 'modelName') || 'Smart TV'), host, location, control, rendering: service('RenderingControl'), seen: Date.now(), ...extra }
  devices.set(id, d)
  return d
}

// A TV added by its address (for networks that block discovery)
export async function addManual (addr) {
  addr = String(addr || '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '')
  if (!/^[a-z0-9.-]+(:\d+)?$/i.test(addr)) throw new Error('Type the TV’s address, like 192.168.1.50')
  const d = await probeManual(addr)
  if (!d) throw new Error(`Couldn’t find a Chromecast or DLNA TV at ${addr}`)
  manual.add(addr)
  return d
}
export const manualList = () => [...manual]
export function setManual (list) { for (const a of list || []) manual.add(a) }

async function probeManual (addr) {
  const [host, port] = addr.split(':')
  // Chromecast?
  if (!port || port === '8009') {
    const ok = await new Promise(resolve => {
      const s = tls.connect({ host, port: 8009, rejectUnauthorized: false, timeout: 2500 }, () => { s.destroy(); resolve(true) })
      s.on('error', () => resolve(false)); s.on('timeout', () => { s.destroy(); resolve(false) })
    })
    if (ok) {
      const d = { id: 'cc:' + host, kind: 'chromecast', name: `Chromecast (${host})`, model: 'Chromecast', host, port: 8009, seen: Date.now(), manual: true }
      devices.set(d.id, d)
      return d
    }
  }
  // DLNA: try the description addresses TVs commonly use
  const tries = []
  for (const p of port ? [port] : [9197, 1400, 49152, 7676, 52235, 8060, 9000, 2869]) tries.push(`http://${host}:${p}/dmr`, `http://${host}:${p}/description.xml`, `http://${host}:${p}/`)
  for (const loc of tries) {
    const d = await describeDlna(loc, { manual: true }).catch(() => null)
    if (d) return d
  }
  return null
}
const decodeXml = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
const encodeXml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// ------------------------------------------------------------------ Chromecast (Cast v2 protocol)
// Messages are a tiny protobuf (CastMessage) with a 4-byte length in front
function varint (n) { const out = []; while (n > 127) { out.push((n & 127) | 128); n >>>= 7 } out.push(n); return Buffer.from(out) }
function field (no, type, value) {
  if (type === 0) return Buffer.concat([varint(no << 3), varint(value)])
  const b = Buffer.from(value, 'utf8')
  return Buffer.concat([varint((no << 3) | 2), varint(b.length), b])
}
function encode (src, dst, ns, data) {
  const body = Buffer.concat([field(1, 0, 0), field(2, 2, src), field(3, 2, dst), field(4, 2, ns), field(5, 0, 0), field(6, 2, JSON.stringify(data))])
  const len = Buffer.alloc(4); len.writeUInt32BE(body.length)
  return Buffer.concat([len, body])
}
function decode (buf) {
  const msg = {}; let i = 0
  const read = () => { let n = 0; let shift = 0; let b; do { b = buf[i++]; n |= (b & 127) << shift; shift += 7 } while (b & 128); return n >>> 0 }
  while (i < buf.length) {
    const key = read(); const no = key >> 3; const type = key & 7
    if (type === 0) { read(); continue }
    if (type !== 2) break
    const len = read(); const s = buf.subarray(i, i + len).toString('utf8'); i += len
    if (no === 2) msg.src = s; else if (no === 3) msg.dst = s; else if (no === 4) msg.ns = s; else if (no === 6) msg.data = s
  }
  try { msg.json = JSON.parse(msg.data) } catch {}
  return msg
}

const NS = {
  conn: 'urn:x-cast:com.google.cast.tp.connection',
  beat: 'urn:x-cast:com.google.cast.tp.heartbeat',
  recv: 'urn:x-cast:com.google.cast.receiver',
  media: 'urn:x-cast:com.google.cast.media'
}
const DEFAULT_RECEIVER = 'CC1AD845'

class CastClient {
  constructor (d) { this.d = d; this.reqId = 1; this.waiting = new Map(); this.status = null; this.transport = null; this.closed = false }
  connect () {
    return new Promise((resolve, reject) => {
      this.sock = tls.connect({ host: this.d.host, port: this.d.port || 8009, rejectUnauthorized: false }, () => {
        this.send('receiver-0', NS.conn, { type: 'CONNECT' })
        this.beat = setInterval(() => this.send('receiver-0', NS.beat, { type: 'PING' }), 5000)
        resolve()
      })
      let buf = Buffer.alloc(0)
      this.sock.on('data', c => {
        buf = Buffer.concat([buf, c])
        while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
          const n = buf.readUInt32BE(0); const m = decode(buf.subarray(4, 4 + n)); buf = buf.subarray(4 + n)
          this.onMessage(m)
        }
      })
      this.sock.on('error', e => { reject(e); this.close() })
      this.sock.on('close', () => this.close())
      this.sock.setTimeout(20_000, () => this.sock.destroy())
    })
  }
  send (dst, ns, data) { if (!this.closed) this.sock.write(encode('sender-stream', dst, ns, data)) }
  request (dst, ns, data, timeout = 15_000) {
    const requestId = this.reqId++
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.waiting.delete(requestId); reject(new Error('The TV didn’t answer')) }, timeout)
      this.waiting.set(requestId, j => { clearTimeout(t); resolve(j) })
      this.send(dst, ns, { ...data, requestId })
    })
  }
  onMessage (m) {
    const j = m.json || {}
    if (m.ns === NS.beat && j.type === 'PING') return this.send(m.src, NS.beat, { type: 'PONG' })
    if (m.ns === NS.media && j.type === 'MEDIA_STATUS') {
      const st = j.status?.[0]
      if (st) { this.media = st; this.mediaSessionId = st.mediaSessionId }
      else if (this.media) this.media = { ...this.media, playerState: 'IDLE', idleReason: this.media.idleReason || 'FINISHED' }
    }
    if (m.ns === NS.media && j.type === 'LOAD_FAILED') this.loadError = 'The TV couldn’t play this video'
    if (m.ns === NS.recv && j.type === 'RECEIVER_STATUS') {
      this.status = j.status
      const app = j.status?.applications?.find(a => a.appId === DEFAULT_RECEIVER)
      if (this.transport && !app) this.appGone = true // someone started something else on the TV
    }
    if (m.ns === NS.conn && j.type === 'CLOSE' && m.src === this.transport) this.appGone = true
    const w = j.requestId && this.waiting.get(j.requestId)
    if (w) { this.waiting.delete(j.requestId); w(j) }
  }
  async launch () {
    const st = await this.request('receiver-0', NS.recv, { type: 'LAUNCH', appId: DEFAULT_RECEIVER }, 25_000)
    const app = st.status?.applications?.find(a => a.appId === DEFAULT_RECEIVER)
    if (!app) throw new Error('The TV didn’t start the player')
    this.transport = app.transportId
    this.send(this.transport, NS.conn, { type: 'CONNECT' })
  }
  async load (media, currentTime) {
    this.loadError = null
    const r = await this.request(this.transport, NS.media, { type: 'LOAD', media, autoplay: true, currentTime: currentTime || 0, activeTrackIds: media.tracks?.length ? [1] : [] }, 30_000)
    if (r.type === 'LOAD_FAILED' || r.type === 'INVALID_REQUEST') throw new Error('The TV couldn’t play this video')
    if (r.status?.[0]) { this.media = r.status[0]; this.mediaSessionId = r.status[0].mediaSessionId }
  }
  media_ (type, extra = {}) { return this.request(this.transport, NS.media, { type, mediaSessionId: this.mediaSessionId, ...extra }) }
  close () {
    if (this.closed) return
    this.closed = true
    clearInterval(this.beat)
    for (const w of this.waiting.values()) try { w({}) } catch {}
    try { this.sock.destroy() } catch {}
  }
}

// ------------------------------------------------------------------ DLNA (UPnP AVTransport)
async function soap (url, service, action, args = {}) {
  const body = `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="urn:schemas-upnp-org:service:${service}:1">${Object.entries(args).map(([k, v]) => `<${k}>${encodeXml(v)}</${k}>`).join('')}</u:${action}></s:Body></s:Envelope>`
  const r = await fetch(url, { method: 'POST', body, signal: AbortSignal.timeout(8000), headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPACTION: `"urn:schemas-upnp-org:service:${service}:1#${action}"`, 'User-Agent': UA } })
  const text = await r.text()
  if (!r.ok) throw new Error(`The TV said no (${/<errorDescription>([^<]*)/.exec(text)?.[1] || r.status})`)
  return text
}
const hms = s => { s = Math.max(0, Math.floor(s)); return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` }
const secs = t => { const p = String(t || '').split(':').map(Number); return p.length === 3 && p.every(Number.isFinite) ? p[0] * 3600 + p[1] * 60 + p[2] : 0 }
function didl (m) {
  const proto = `http-get:*:${m.contentType}:DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000`
  return `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" xmlns:sec="http://www.sec.co.kr/"><item id="0" parentID="-1" restricted="1"><dc:title>${encodeXml(m.title)}</dc:title><upnp:class>object.item.videoItem.movie</upnp:class>${m.image ? `<upnp:albumArtURI>${encodeXml(m.image)}</upnp:albumArtURI>` : ''}${m.subtitles ? `<sec:CaptionInfoEx sec:type="srt">${encodeXml(m.subtitles)}</sec:CaptionInfoEx>` : ''}<res protocolInfo="${proto}"${m.duration ? ` duration="${hms(m.duration)}.000"` : ''}>${encodeXml(m.url)}</res></item></DIDL-Lite>`
}

// ------------------------------------------------------------------ sessions: one per TV
const playing = new Map() // device id -> session

// m: { url, hlsUrl, contentType, title, subtitle, image, subtitles: [{url, label, lang}], duration, compat, at, ref }
export async function play (deviceId, m) {
  const d = devices.get(deviceId)
  if (!d) throw new Error('That TV isn’t around any more. Search again.')
  await stop(deviceId).catch(() => {})
  const s = { d, ref: m.ref, title: m.title, started: Date.now(), duration: m.duration || 0 }
  if (d.kind === 'chromecast') {
    const c = new CastClient(d)
    s.cast = c
    await c.connect()
    await c.launch()
    // Chromecasts play MP4/WebM with H.264/VP9 and AAC/MP3/Opus; anything else goes through the converter
    const direct = m.compat === 'yes'
    s.converted = !direct
    await c.load({
      contentId: direct ? m.url : m.hlsUrl,
      contentType: direct ? m.contentType : 'application/x-mpegurl',
      streamType: 'BUFFERED',
      ...(direct ? {} : { hlsSegmentFormat: 'ts', hlsVideoSegmentFormat: 'mpeg2_ts' }),
      metadata: { metadataType: 0, title: m.title, subtitle: m.subtitle || '', images: m.image ? [{ url: m.image }] : [] },
      tracks: (m.subtitles || []).slice(0, 1).map((t, i) => ({ trackId: i + 1, type: 'TEXT', subtype: 'SUBTITLES', trackContentId: t.url, trackContentType: 'text/vtt', name: t.label, language: t.lang || 'en' })),
      textTrackStyle: { backgroundColor: '#00000000', edgeType: 'OUTLINE', edgeColor: '#000000FF', fontScale: 1.1 }
    }, m.at)
  } else {
    // DLNA TVs decode the original file themselves (most handle MKV, HEVC, AC3/DTS)
    await soap(d.control, 'AVTransport', 'Stop', { InstanceID: 0 }).catch(() => {})
    await soap(d.control, 'AVTransport', 'SetAVTransportURI', { InstanceID: 0, CurrentURI: m.url, CurrentURIMetaData: didl({ ...m, subtitles: m.subtitles?.[0]?.srtUrl }) })
    await soap(d.control, 'AVTransport', 'Play', { InstanceID: 0, Speed: 1 })
    if (m.at > 5) {
      // TVs need a moment before they accept a seek
      setTimeout(() => soap(d.control, 'AVTransport', 'Seek', { InstanceID: 0, Unit: 'REL_TIME', Target: hms(m.at) }).catch(() => {}), 2500)
    }
  }
  playing.set(deviceId, s)
  return describeSession(s)
}

export async function control (deviceId, action, value) {
  const s = playing.get(deviceId)
  if (!s) throw new Error('Nothing is playing on that TV')
  if (s.cast) {
    const c = s.cast
    if (c.closed) throw new Error('Lost the connection to the TV')
    if (action === 'pause') await c.media_('PAUSE')
    else if (action === 'play') await c.media_('PLAY')
    else if (action === 'seek') await c.media_('SEEK', { currentTime: Math.max(0, Number(value) || 0) })
    else if (action === 'volume') await c.request('receiver-0', NS.recv, { type: 'SET_VOLUME', volume: { level: Math.min(1, Math.max(0, Number(value))) } })
  } else {
    const u = s.d.control
    if (action === 'pause') await soap(u, 'AVTransport', 'Pause', { InstanceID: 0 })
    else if (action === 'play') await soap(u, 'AVTransport', 'Play', { InstanceID: 0, Speed: 1 })
    else if (action === 'seek') await soap(u, 'AVTransport', 'Seek', { InstanceID: 0, Unit: 'REL_TIME', Target: hms(Number(value) || 0) })
    else if (action === 'volume' && s.d.rendering) await soap(s.d.rendering, 'RenderingControl', 'SetVolume', { InstanceID: 0, Channel: 'Master', DesiredVolume: Math.round(Math.min(1, Math.max(0, Number(value))) * 100) })
  }
  return status(deviceId)
}

export async function stop (deviceId) {
  const s = playing.get(deviceId)
  if (!s) return
  playing.delete(deviceId)
  if (s.cast) {
    try { if (s.cast.transport && !s.cast.closed) await s.cast.request('receiver-0', NS.recv, { type: 'STOP', sessionId: s.cast.status?.applications?.find(a => a.appId === DEFAULT_RECEIVER)?.sessionId }, 5000) } catch {}
    s.cast.close()
  } else {
    await soap(s.d.control, 'AVTransport', 'Stop', { InstanceID: 0 }).catch(() => {})
  }
}

// { state: 'loading'|'playing'|'paused'|'buffering'|'ended'|'stopped', position, duration, volume }
export async function status (deviceId) {
  const s = playing.get(deviceId)
  if (!s) return { state: 'stopped' }
  if (s.cast) {
    const c = s.cast
    if (c.closed || c.appGone) { playing.delete(deviceId); return { ...describeSession(s), state: 'stopped' } }
    try { await c.request(c.transport, NS.media, { type: 'GET_STATUS' }, 5000) } catch {}
    const m = c.media || {}
    const st = { PLAYING: 'playing', PAUSED: 'paused', BUFFERING: 'buffering', IDLE: m.idleReason === 'FINISHED' ? 'ended' : m.idleReason ? 'stopped' : 'loading' }[m.playerState] || 'loading'
    if (m.media?.duration) s.duration = m.media.duration
    return { ...describeSession(s), state: c.loadError ? 'error' : st, error: c.loadError, position: m.currentTime || 0, duration: s.duration, volume: c.status?.volume?.level }
  }
  try {
    const [pos, info] = await Promise.all([
      soap(s.d.control, 'AVTransport', 'GetPositionInfo', { InstanceID: 0 }),
      soap(s.d.control, 'AVTransport', 'GetTransportInfo', { InstanceID: 0 })
    ])
    const t = /<CurrentTransportState>([^<]*)/.exec(info)?.[1] || ''
    const dur = secs(/<TrackDuration>([^<]*)/.exec(pos)?.[1]); if (dur) s.duration = dur
    const position = secs(/<RelTime>([^<]*)/.exec(pos)?.[1])
    let state = { PLAYING: 'playing', PAUSED_PLAYBACK: 'paused', TRANSITIONING: 'buffering', STOPPED: 'stopped', NO_MEDIA_PRESENT: 'stopped' }[t] || 'loading'
    // A TV that stops by itself right at the end has finished the video
    if (state === 'stopped' && s.lastPos && s.duration && s.lastPos > s.duration - 15) state = 'ended'
    if (state === 'stopped' && Date.now() - s.started < 15_000) state = 'loading' // still starting up
    if (position) s.lastPos = position
    return { ...describeSession(s), state, position: position || s.lastPos || 0, duration: s.duration }
  } catch (e) {
    return { ...describeSession(s), state: 'error', error: e.message }
  }
}

const describeSession = s => ({ device: { id: s.d.id, name: s.d.name, kind: s.d.kind }, ref: s.ref, title: s.title, converted: !!s.converted })
export const sessionFor = deviceId => playing.get(deviceId) || null
export const active = () => [...playing.keys()]
