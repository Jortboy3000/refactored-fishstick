// Torrent health: how many people are sharing each torrent, asked from its trackers
// ("scrape"), so the library can always use the version that will download fastest.
//
// - seeds: people with the whole file (what makes a torrent fast)
// - peers: people still downloading (they share the parts they have)
//
// Also: a list of well-known public trackers added to every torrent, so peers are found
// sooner, and helpers that spot several versions of the same release (1080p / 720p / x265…).
import fs from 'node:fs'
import path from 'node:path'
import { Client } from 'bittorrent-tracker'

// Big, long-running open trackers. Added to every torrent's own list.
export const TRACKERS = (process.env.EXTRA_TRACKERS ? process.env.EXTRA_TRACKERS.split(/[\s,]+/).filter(Boolean) : []).concat([
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'udp://explodie.org:6969/announce',
  'udp://tracker.theoks.net:6969/announce',
  'https://tracker.opentrackr.org:443/announce'
])

const FRESH = 3 * 60 * 60_000 // ask again after 3 hours
const FAILED_RETRY = 20 * 60_000 // or 20 minutes when no tracker answered
const TIMEOUT = 8000
let FILE = ''
let health = {} // infoHash -> { seeds, peers, at, ok }
let saveTimer
const save = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => { try { fs.writeFileSync(FILE, JSON.stringify(health)) } catch {} }, 1000) }

export function init (dataDir) {
  FILE = path.join(dataDir, 'swarm.json')
  try { health = JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { health = {} }
}

export const get = hash => (hash && health[hash]) || null

// Trackers a torrent lists (magnet tr=) plus the public ones; only kinds we can scrape
export function trackersOf (source, extra = []) {
  let own = []
  try { if (/^magnet:/i.test(source)) own = new URLSearchParams(source.slice(source.indexOf('?') + 1)).getAll('tr') } catch {}
  return [...new Set([...own, ...extra, ...TRACKERS])].filter(t => /^(udp|https?):\/\//i.test(t))
}

// Ask one tracker about one or more torrents. Resolves with whatever it answered in time.
// UDP trackers answer a batch in order. Web (http) trackers' batch answers come back with
// garbled torrent ids from the tracker library, so those are asked one torrent at a time.
function scrapeBatch (announce, hashes) {
  return new Promise(resolve => {
    const out = {}
    let client
    let n = 0
    const finish = () => { clearTimeout(timer); try { client?.destroy() } catch {} resolve(out) }
    const timer = setTimeout(finish, TIMEOUT)
    try {
      client = Client.scrape({ announce, infoHash: hashes.length === 1 ? hashes[0] : hashes }, () => finish())
      client.on('scrape', d => {
        // one torrent asked: the answer is about it, whatever id it carries
        const hash = hashes.length === 1 ? hashes[0] : d?.infoHash
        if (d && hashes.includes(hash)) out[hash] = { seeds: d.complete || 0, peers: d.incomplete || 0 }
        if (++n >= hashes.length) finish()
      })
    } catch { finish() }
  })
}
async function scrapeOne (announce, hashes) {
  if (/^udp:/i.test(announce)) return scrapeBatch(announce, hashes)
  const out = {}
  const queue = [...hashes]
  await Promise.all(Array.from({ length: Math.min(6, queue.length) }, async () => {
    while (queue.length) Object.assign(out, await scrapeBatch(announce, [queue.shift()]))
  }))
  return out
}

// jobs: [{ hash, trackers }]. Each tracker is asked once for all its torrents; the best answer
// for each torrent wins (trackers mostly see the same people, so they aren't added up).
let busy = false
const waiting = new Map() // hash -> trackers
export function refresh (jobs, { force = false } = {}) {
  const now = Date.now()
  for (const j of jobs) {
    if (!j.hash) continue
    const h = health[j.hash]
    if (!force && h && now - h.at < (h.ok ? FRESH : FAILED_RETRY)) continue
    waiting.set(j.hash, j.trackers)
  }
  return pump()
}
async function pump () {
  if (busy || !waiting.size) return
  busy = true
  try {
    while (waiting.size) {
      const batch = [...waiting.entries()].slice(0, 60)
      for (const [h] of batch) waiting.delete(h)
      const byTracker = new Map()
      for (const [hash, trackers] of batch) {
        for (const t of trackers.slice(0, 8)) {
          if (!byTracker.has(t)) byTracker.set(t, [])
          byTracker.get(t).push(hash)
        }
      }
      const best = {}
      const answers = await Promise.all([...byTracker].map(([t, hs]) => scrapeOne(t, hs.slice(0, 70))))
      for (const a of answers) {
        for (const [hash, r] of Object.entries(a)) {
          const b = best[hash]
          if (!b || r.seeds > b.seeds || (r.seeds === b.seeds && r.peers > b.peers)) best[hash] = r
        }
      }
      const now = Date.now()
      for (const [hash] of batch) {
        const old = health[hash]
        health[hash] = best[hash] ? { ...best[hash], at: now, ok: true } : { seeds: old?.seeds || 0, peers: old?.peers || 0, at: now, ok: false }
      }
      save()
    }
  } finally { busy = false }
}

// ---------------------------------------------------------------- versions of one release
// "Night.of.the.Living.Dead.1968.1080p.BluRay.x264-GRP" and "Night of the Living Dead (1968) 720p"
// are the same film; "Show S01E02 1080p" and "Show S01E03 720p" are not.
const TAGS = /\b(2160p|1440p|1080[pi]|720p|576p|480p|360p|4k|uhd|hdr10?\+?|hdr|dv|dolby ?vision|x26[45]|h ?26[45]|hevc|avc|xvid|divx|av1|10 ?bit|8 ?bit|blu ?ray|bd ?rip|br ?rip|bdremux|remux|web ?dl|web ?rip|web|hd ?rip|dvd ?rip|dvd ?scr|dvd|hdtv|pdtv|sd ?tv|hd ?tv|cam|ts|tc|proper|repack|extended|unrated|remastered|criterion|imax|internal|limited|multi|dual ?audio|aac[0-9. ]*|ac3|eac3|dts(?: ?hd)?|truehd|atmos|ddp?[0-9. ]*|flac|mp3|opus|5 ?1|7 ?1|2 ?0)\b/i
export function versionKey (title) {
  let t = String(title || '').replace(/\.(mkv|mp4|avi|m4v|mov|webm|torrent)$/i, '').replace(/[._]+/g, ' ').replace(/[[\](){}]/g, ' ')
  const m = TAGS.exec(t)
  if (m && m.index > 0) t = t.slice(0, m.index)
  t = t.replace(/\s-\s?[a-z0-9]+$/i, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  return t.length >= 3 ? t : ''
}

// What a release name says about its quality
export function qualityOf (title) {
  const t = String(title || '').replace(/[._]+/g, ' ')
  const r = /\b(2160p|4k|uhd)\b/i.test(t) ? 2160 : /\b1440p\b/i.test(t) ? 1440 : /\b1080[pi]\b/i.test(t) ? 1080 : /\b720p\b/i.test(t) ? 720 : /\b(576p|480p|dvd ?rip|sd ?tv)\b/i.test(t) ? 480 : /\b360p\b/i.test(t) ? 360 : 0
  const codec = /\b(x265|h ?265|hevc)\b/i.test(t) ? 'x265' : /\bav1\b/i.test(t) ? 'AV1' : /\b(x264|h ?264|avc)\b/i.test(t) ? 'x264' : ''
  const label = [r ? (r === 2160 ? '4K' : r + 'p') : '', codec, /\bremux\b/i.test(t) ? 'Remux' : '', /\bhdr/i.test(t) ? 'HDR' : ''].filter(Boolean).join(' ')
  return { res: r, codec, label }
}

// Pick the version to play: the one with the most seeds. When two are close (within 20%), the
// sharper one wins, up to 1080p.
export function pickBest (versions) {
  // versions: [{ id, title, seeds (number|null), res }]
  const known = versions.filter(v => v.seeds != null)
  if (!known.length) return null
  const top = Math.max(...known.map(v => v.seeds))
  if (top <= 0) return null
  const good = known.filter(v => v.seeds >= top * 0.8)
  // 4K files are 3-4x bigger, so they take more seeds to stream as smoothly: they only win outright
  const sharp = v => v.res > 1080 ? 650 : v.res || 720
  return good.sort((a, b) => sharp(b) - sharp(a) || b.seeds - a.seeds)[0]
}

export const fmtCount = n => n >= 10000 ? Math.round(n / 1000) + 'k' : n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : String(n)
