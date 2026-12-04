// Plays files the browser can't (MKV, HEVC/x265, AC3/DTS sound, AVI…) by converting them
// with ffmpeg while you watch, as HLS: a playlist of 6-second pieces made on demand.
// Skipping ahead restarts ffmpeg at that piece, so seeking works like a normal video.
//
// - Picture already H.264 (most MKVs): copied as is, only the sound is converted. Cheap.
//   This needs the file's keyframe positions, so it's for files on this computer.
// - Anything else: re-encoded to H.264, at most 1080p. Uses the graphics card when it can
//   (NVIDIA, Intel, AMD, Apple: found automatically at start), else the processor (libx264).
//   TRANSCODE_ENCODER=libx264 / h264_nvenc / h264_qsv / h264_amf / h264_videotoolbox picks one.
//
// Lower quality (1080p/720p/480p/360p) re-encodes at a capped bitrate, for slow connections
// like mobile data away from home. "orig" is the full-quality version above.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

const FFMPEG = process.env.FFMPEG || 'ffmpeg'
const FFPROBE = process.env.FFPROBE || 'ffprobe'
let ENCODER = process.env.TRANSCODE_ENCODER || 'libx264'
let encoderChecked = !!process.env.TRANSCODE_ENCODER
// Quality levels: picture fits in w x h, video and sound bitrates in kbit/s
export const LEVELS = {
  1080: { w: 1920, h: 1080, v: 8000, a: 192 },
  720: { w: 1280, h: 720, v: 4000, a: 160 },
  480: { w: 854, h: 480, v: 1500, a: 128 },
  360: { w: 640, h: 360, v: 700, a: 96 }
}
export const QUALITIES = ['orig', ...Object.keys(LEVELS).sort((a, b) => b - a)]
const SEG = 6 // seconds per piece
const MAX_JOBS = 2 // ffmpeg processes converting at once (one per person watching)
let DIR = ''

const sessions = new Map() // "id/idx" -> session
const probes = new Map() // input -> Promise<info>

export function init (dataDir) {
  DIR = path.join(dataDir, 'transcode')
  fs.rmSync(DIR, { recursive: true, force: true }) // leftovers from last time
  fs.mkdirSync(DIR, { recursive: true })
  setInterval(sweep, 30_000).unref()
  findEncoder()
}

// Try the graphics card encoders this computer might have with a one-second test clip
async function findEncoder () {
  if (encoderChecked) return
  encoderChecked = true
  const tries = process.platform === 'darwin' ? ['h264_videotoolbox'] : ['h264_nvenc', 'h264_qsv', 'h264_amf']
  for (const enc of tries) {
    try {
      await run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=1',
        ...encoderArgs(enc, null), '-f', 'null', '-'], { timeout: 20_000 })
      ENCODER = enc
      console.log(`  Converting video with the graphics card (${enc})`)
      return
    } catch {}
  }
}
export const encoder = () => ENCODER

// Settings for each encoder; lvl = a LEVELS entry, or null for full quality
function encoderArgs (enc, lvl) {
  const kb = n => `${Math.round(n)}k`
  const cap = lvl ? lvl.v : 10000
  const pix = ['-pix_fmt', enc === 'h264_qsv' ? 'nv12' : 'yuv420p']
  if (enc === 'libx264') return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', lvl ? '23' : '21', '-maxrate', kb(lvl ? cap : 20000), '-bufsize', kb((lvl ? cap : 20000) * 2), ...pix, '-profile:v', 'high']
  const rate = ['-b:v', kb(cap * 0.8), '-maxrate', kb(cap), '-bufsize', kb(cap * 2)]
  if (enc === 'h264_nvenc') return ['-c:v', enc, '-preset', 'p4', '-rc', 'vbr', ...rate, ...pix, '-profile:v', 'high']
  if (enc === 'h264_qsv') return ['-c:v', enc, '-preset', 'faster', ...rate, ...pix, '-profile:v', 'high']
  if (enc === 'h264_amf') return ['-c:v', enc, '-quality', 'speed', '-rc', 'vbr_peak', ...rate, ...pix, '-profile:v', 'high']
  if (enc === 'h264_videotoolbox') return ['-c:v', enc, '-realtime', '1', ...rate, ...pix, '-profile:v', 'high']
  return ['-c:v', enc, ...rate, ...pix]
}

function run (bin, args, { timeout = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { windowsHide: true })
    let out = ''; let err = ''
    const t = setTimeout(() => { p.kill('SIGKILL'); reject(new Error('timed out')) }, timeout)
    p.stdout.on('data', c => { out += c })
    p.stderr.on('data', c => { if (err.length < 4000) err += c })
    p.on('error', e => { clearTimeout(t); reject(e.code === 'ENOENT' ? new Error('ffmpeg isn’t installed') : e) })
    p.on('close', code => { clearTimeout(t); code === 0 ? resolve(out) : reject(new Error(err.trim().split('\n').pop() || `exit ${code}`)) })
  })
}
const inputArgs = src => [...(src.headers ? ['-headers', Object.entries(src.headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')] : []), '-i', src.input]

// What's inside a file: container, codecs, length, which sound track to use
export function probe (src) {
  if (probes.has(src.input)) return probes.get(src.input)
  const p = run(FFPROBE, ['-v', 'error', ...inputArgs(src).slice(0, -2), '-show_entries',
    'format=duration,format_name,bit_rate:stream=index,codec_type,codec_name,profile,pix_fmt,width,height,channels:stream_disposition=default:stream_tags=language',
    '-of', 'json', src.input], { timeout: 20_000 }).then(out => {
    const j = JSON.parse(out)
    const streams = j.streams || []
    const v = streams.find(s => s.codec_type === 'video' && !['mjpeg', 'png', 'bmp'].includes(s.codec_name))
    const audios = streams.filter(s => s.codec_type === 'audio')
    // English if it's there, else the default track, else the first
    const a = audios.find(s => /^(en|eng)$/i.test(s.tags?.language || '')) || audios.find(s => s.disposition?.default) || audios[0]
    return {
      duration: Number(j.format?.duration) || 0,
      bitrate: Number(j.format?.bit_rate) || 0, // bits per second, whole file
      format: j.format?.format_name || '',
      video: v ? { index: v.index, codec: v.codec_name, profile: v.profile || '', pix: v.pix_fmt || '', width: v.width, height: v.height } : null,
      audio: a ? { index: a.index, codec: a.codec_name, channels: a.channels || 2 } : null
    }
  })
  probes.set(src.input, p)
  p.catch(() => probes.delete(src.input))
  if (probes.size > 500) probes.delete(probes.keys().next().value)
  return p
}

const h264ok = v => v?.codec === 'h264' && /^(yuv420p|yuvj420p)$/.test(v.pix) && !/10|4:2:2|4:4:4/.test(v.profile)
const AUDIO_OK = ['aac', 'mp3', 'opus', 'vorbis', 'flac']
const VIDEO_OK = ['h264', 'vp8', 'vp9', 'av1']

// 'yes': plays as is in any browser. 'hevc': plays as is only where the browser has HEVC
// (Safari, most phones); the page checks. 'no': needs converting.
export function compat (info, ext) {
  if (!info.video) return 'no'
  const boxOk = ['mp4', 'm4v', 'mov', 'webm'].includes(ext)
  const soundOk = !info.audio || AUDIO_OK.includes(info.audio.codec)
  if (!boxOk || !soundOk) return 'no'
  if (VIDEO_OK.includes(info.video.codec) && (info.video.codec !== 'h264' || h264ok(info.video))) return 'yes'
  if (info.video.codec === 'hevc' && ext !== 'webm') return 'hevc'
  return 'no'
}

// Piece boundaries when copying the picture: groups of keyframes at least SEG apart
async function keyframeBounds (src, duration) {
  const out = await run(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', src.input], { timeout: 120_000 })
  const keys = []
  for (const line of out.split('\n')) {
    const [t, flags] = line.split(',')
    if (flags && flags.includes('K') && t !== 'N/A') keys.push(Number(t))
  }
  keys.sort((a, b) => a - b)
  if (keys.length < 2) return null
  const bounds = [keys[0]]
  for (const k of keys) if (k - bounds[bounds.length - 1] >= SEG) bounds.push(k)
  // a very long gap between keyframes would make one enormous piece: re-encode instead
  for (let i = 1; i < bounds.length; i++) if (bounds[i] - bounds[i - 1] > 20) return null
  bounds.push(Math.max(duration, bounds[bounds.length - 1] + 0.1))
  return bounds
}

// Set up (or reuse) a conversion for one file at one quality. src: { key, input, headers, local, ext }
export async function session (src, q = 'orig') {
  if (!QUALITIES.includes(String(q))) q = 'orig'
  const key = `${src.key}@${q}`
  let s = sessions.get(key)
  if (s && s.input === src.input) { s.used = Date.now(); return s.ready }
  s = { key, file: src.key, q, lvl: LEVELS[q] || null, input: src.input, src, used: Date.now(), job: null, dir: path.join(DIR, key.replace(/[^a-z0-9]+/gi, '_')) }
  sessions.set(key, s)
  s.ready = (async () => {
    const info = await probe(src)
    if (!info.video) throw new Error('no video in this file')
    const duration = info.duration || 0
    if (!duration) throw new Error('couldn’t read how long this video is')
    let bounds = null
    if (!s.lvl && h264ok(info.video) && src.local) bounds = await keyframeBounds(src, duration).catch(() => null)
    s.copyVideo = !!bounds
    if (!bounds) {
      bounds = []
      for (let t = 0; t < duration; t += SEG) bounds.push(t)
      bounds.push(duration)
    }
    s.bounds = bounds
    s.info = info
    s.copyAudio = !s.lvl && info.audio?.codec === 'aac' && info.audio.channels <= 2
    fs.rmSync(s.dir, { recursive: true, force: true })
    fs.mkdirSync(s.dir, { recursive: true })
    return s
  })()
  s.ready.catch(() => sessions.delete(key))
  return s.ready
}

export function playlist (s, suffix = '') {
  const b = s.bounds
  const n = b.length - 1
  let max = 0
  const lines = []
  for (let i = 0; i < n; i++) {
    const d = b[i + 1] - b[i]
    if (d > max) max = d
    lines.push(`#EXTINF:${d.toFixed(3)},`, `${i}.ts${suffix}`)
  }
  return ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${Math.ceil(max)}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD', ...lines, '#EXT-X-ENDLIST', ''].join('\n')
}

// ffmpeg from piece k onwards; finished pieces are listed in done.csv as they complete
function startJob (s, k) {
  stopJob(s)
  // the same file at another quality isn't needed any more: you switched
  for (const o of sessions.values()) if (o !== s && o.file === s.file) stopJob(o)
  // only MAX_JOBS conversions at once: stop the one used least recently
  const running = [...sessions.values()].filter(x => x.job && x !== s).sort((a, b) => a.used - b.used)
  while (running.length >= MAX_JOBS) stopJob(running.shift())
  const b = s.bounds
  const start = b[k]
  const list = path.join(s.dir, `done-${k}.csv`)
  // cut points, counted from where this run starts
  const times = b.slice(k + 1, -1).map(t => (t - start).toFixed(3)).join(',')
  const v = s.info.video
  const lvl = s.lvl
  s.encoder = ENCODER
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin',
    ...(start > 0 ? ['-ss', start.toFixed(3)] : []), ...inputArgs(s.src),
    '-copyts', '-avoid_negative_ts', 'disabled', '-map', `0:${v.index}`, ...(s.info.audio ? ['-map', `0:${s.info.audio.index}`] : []), '-sn', '-dn',
    ...(s.copyVideo
      ? ['-c:v', 'copy']
      : [...encoderArgs(s.encoder, lvl),
          // fit inside the level's size, never bigger than the original
          '-vf', `scale=w='min(${lvl ? lvl.w : 1920},iw)':h='min(${lvl ? lvl.h : 1080},ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2`,
          '-force_key_frames', `expr:gte(t,n_forced*${SEG})`]),
    ...(s.info.audio ? (s.copyAudio ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-ac', '2', '-b:a', `${lvl ? lvl.a : 192}k`]) : []),
    '-f', 'segment', '-segment_format', 'mpegts', '-segment_format_options', 'mpegts_copyts=1',
    ...(times ? ['-segment_times', times] : ['-segment_time', '100000']),
    '-segment_start_number', String(k), '-segment_list', list, '-segment_list_type', 'csv', '-reset_timestamps', '0',
    path.join(s.dir, '%d.ts.part')]
  const p = spawn(FFMPEG, args, { windowsHide: true })
  const job = { p, from: k, list, error: '', ended: false, seen: 0 }
  p.stderr.on('data', c => { if (job.error.length < 2000) job.error += c })
  p.on('error', e => { job.error = e.code === 'ENOENT' ? 'ffmpeg isn’t installed' : e.message; job.ended = true })
  p.on('close', () => { job.ended = true; collect(s, job) })
  s.job = job
}
function stopJob (s) {
  if (!s.job) return
  if (!s.job.ended) s.job.p.kill('SIGKILL')
  s.job = null
}

// Rename pieces ffmpeg has finished from "12.ts.part" to "12.ts"
function collect (s, job) {
  let text = ''
  try { text = fs.readFileSync(job.list, 'utf8') } catch { return }
  for (const line of text.split('\n')) {
    const name = line.split(',')[0]
    if (!name) continue
    const part = path.join(s.dir, name)
    try { fs.renameSync(part, part.replace(/\.part$/, '')) } catch {}
  }
}

// Wait for piece k: reuse the running conversion when it's about to get there, otherwise restart at k
export async function segment (s, k) {
  s.used = Date.now()
  const file = path.join(s.dir, `${k}.ts`)
  if (fs.existsSync(file)) return file
  const done = () => { if (s.job) collect(s, s.job); return fs.existsSync(file) }
  if (done()) return file
  const near = j => j && !j.ended && k >= j.from && k <= j.from + Math.max(j.seen, countDone(s, j)) + 3
  if (!near(s.job)) startJob(s, k)
  prune(s, k)
  const until = Date.now() + 60_000
  while (Date.now() < until) {
    await new Promise(r => setTimeout(r, 150))
    if (done()) return file
    if (!s.job) startJob(s, k) // another viewer's job pushed ours out
    if (s.job.ended) {
      if (done()) return file
      // The graphics card couldn't do this one (some can't take every file): use the processor
      if (!s.copyVideo && s.encoder !== 'libx264' && !countDone(s, s.job)) {
        console.log(`  ${s.encoder} failed (${s.job.error.trim().split('\n').pop()}); converting with the processor from now on`)
        ENCODER = 'libx264'
        startJob(s, k)
        continue
      }
      throw new Error(s.job.error.trim().split('\n').pop() || 'conversion stopped')
    }
    s.used = Date.now()
  }
  throw new Error('conversion is too slow on this computer')
}
function countDone (s, j) {
  try { j.seen = fs.readFileSync(j.list, 'utf8').split('\n').filter(Boolean).length } catch {}
  return j.seen
}

// Keep disk use down: drop pieces well behind where you're watching
function prune (s, k) {
  let names = []
  try { names = fs.readdirSync(s.dir) } catch { return }
  for (const n of names) {
    const m = /^(\d+)\.ts$/.exec(n)
    if (m && Number(m[1]) < k - 40) fs.rm(path.join(s.dir, n), { force: true }, () => {})
  }
}

// Stop conversions nobody has asked for in a while; forget them after longer
function sweep () {
  const now = Date.now()
  for (const s of sessions.values()) {
    if (s.job && now - s.used > 60_000) stopJob(s)
    if (now - s.used > 15 * 60_000) { stopJob(s); fs.rm(s.dir, { recursive: true, force: true }, () => {}); sessions.delete(s.key) }
  }
}

export const active = () => [...sessions.values()].filter(s => s.job && !s.job.ended).map(s => ({ key: s.key, copyVideo: s.copyVideo, q: s.q }))
export const describe = s => s.lvl ? `Converting to ${s.q}p${ENCODER !== 'libx264' ? ` (${ENCODER})` : ''}` : s.copyVideo ? 'Converting the sound only' : `Converting the picture to H.264${ENCODER !== 'libx264' ? ` (${ENCODER})` : ''}`
