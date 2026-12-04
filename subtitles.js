// Subtitles for videos that don't have any.
//  1. Text subtitle tracks already inside the file (MKV/MP4) are pulled out with ffmpeg.
//  2. Otherwise the speech is transcribed with Whisper, which runs on this computer
//     (the model is downloaded once, about 300 MB; nothing is sent anywhere).
// Jobs run one at a time in the background and survive restarts.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'

const FFMPEG = process.env.FFMPEG || 'ffmpeg'
const FFPROBE = process.env.FFPROBE || 'ffprobe'
const MODEL = ({ tiny: 'onnx-community/whisper-tiny', base: 'onnx-community/whisper-base', small: 'onnx-community/whisper-small', medium: 'onnx-community/whisper-medium-ONNX' })[process.env.WHISPER_MODEL || 'base'] || process.env.WHISPER_MODEL
const RATE = 16000
const BLOCK = RATE * 300 // transcribe 5 minutes of audio at a time
const TEXT_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text'])

export const LANGS = { en: 'English', es: 'Spanish', fr: 'French', de: 'German', it: 'Italian', pt: 'Portuguese', nl: 'Dutch', sv: 'Swedish', pl: 'Polish', ru: 'Russian', uk: 'Ukrainian', tr: 'Turkish', ar: 'Arabic', hi: 'Hindi', ja: 'Japanese', ko: 'Korean', zh: 'Chinese', id: 'Indonesian', vi: 'Vietnamese', th: 'Thai', el: 'Greek', he: 'Hebrew', da: 'Danish', no: 'Norwegian', fi: 'Finnish', cs: 'Czech', hu: 'Hungarian', ro: 'Romanian' }
// ISO 639-2 tags used inside video files -> our codes
const LANG3 = { eng: 'en', spa: 'es', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', ita: 'it', por: 'pt', dut: 'nl', nld: 'nl', swe: 'sv', pol: 'pl', rus: 'ru', ukr: 'uk', tur: 'tr', ara: 'ar', hin: 'hi', jpn: 'ja', kor: 'ko', chi: 'zh', zho: 'zh', ind: 'id', vie: 'vi', tha: 'th', gre: 'el', ell: 'el', heb: 'he', dan: 'da', nor: 'no', fin: 'fi', cze: 'cs', ces: 'cs', hun: 'hu', rum: 'ro', ron: 'ro' }

let DIR = ''
let JOBS_FILE = ''
let ctx = null // { resolve(id) -> { title, files:[{ idx, name, input, headers? }] } }
let jobs = [] // { id, itemId, title, lang, translate, redo, state, file, files, pct, error, at }
let running = null
const asrCache = new Map()

const hash = s => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 20)
const itemDir = id => path.join(DIR, hash(id))
const saveJobs = () => fs.writeFileSync(JOBS_FILE, JSON.stringify(jobs.slice(-200), (k, v) => (k.startsWith('_') || k === 'cancel' ? undefined : v)))

export function init (dataDir, resolver) {
  DIR = path.join(dataDir, 'subs')
  JOBS_FILE = path.join(DIR, 'jobs.json')
  fs.mkdirSync(DIR, { recursive: true })
  ctx = resolver
  try { jobs = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf8')) } catch {}
  for (const j of jobs) if (j.state === 'running') j.state = 'queued' // interrupted by a restart: start again
  setTimeout(next, 2000)
}

export function tools () {
  const has = bin => { try { return spawnSync(bin, ['-version']).status === 0 } catch { return false } }
  return { ffmpeg: has(FFMPEG) && has(FFPROBE), model: process.env.WHISPER_MODEL || 'base' }
}

// ------------------------------------------------------------------ stored tracks
// data/subs/<hash>/<idx>.<kind>.<lang>.vtt   kind = file | auto
export function tracks (itemId, idx) {
  let names = []
  try { names = fs.readdirSync(itemDir(itemId)) } catch { return [] }
  return names.filter(n => n.startsWith(idx + '.') && n.endsWith('.vtt')).sort().map(n => {
    const [, kind, lang, extra] = n.slice(0, -4).split('.')
    const name = LANGS[lang] || (lang === 'und' ? 'Unknown language' : lang)
    return { name: n, lang, label: kind === 'auto' ? `${name} (auto-generated${extra === 'tr' ? ', translated' : ''})` : `${name}${extra ? ' ' + extra : ''}` }
  })
}
export function trackPath (itemId, name) {
  if (!/^\d+\.[a-z]+\.[a-z]{2,3}(\.[\w-]+)?\.vtt$/.test(name)) return null
  const p = path.join(itemDir(itemId), name)
  return fs.existsSync(p) ? p : null
}
// A file's position in its item changed (files added, removed or renamed): move its subtitles along.
// map: old index -> new index (missing = the file is gone)
export function remapIdx (itemId, map) {
  const dir = itemDir(itemId)
  let names = []
  try { names = fs.readdirSync(dir) } catch { return }
  const moves = []
  for (const n of names) {
    const m = /^(\d+)\.(.+\.vtt)$/.exec(n)
    if (!m) continue
    const to = map[m[1]]
    if (to === Number(m[1])) continue
    moves.push({ from: n, to: to == null ? null : `${to}.${m[2]}` })
  }
  // two steps, so 1->2 and 2->1 don't overwrite each other
  for (const mv of moves) { try { fs.renameSync(path.join(dir, mv.from), path.join(dir, mv.from + '.moving')) } catch {} }
  for (const mv of moves) {
    const tmp = path.join(dir, mv.from + '.moving')
    try { mv.to ? fs.renameSync(tmp, path.join(dir, mv.to)) : fs.rmSync(tmp, { force: true }) } catch {}
  }
}
export function removeItem (itemId) {
  fs.rmSync(itemDir(itemId), { recursive: true, force: true })
  jobs = jobs.filter(j => j.itemId !== itemId || j.state === 'running')
  saveJobs()
}

// ------------------------------------------------------------------ queue
export const list = () => jobs
export const jobFor = itemId => [...jobs].reverse().find(j => j.itemId === itemId && j.state !== 'cleared')

export function enqueue (itemId, title, { lang = 'en', translate = false, redo = false } = {}) {
  if (!LANGS[lang]) lang = 'en'
  const existing = jobs.find(j => j.itemId === itemId && (j.state === 'queued' || j.state === 'running'))
  if (existing) return existing
  const job = { id: crypto.randomBytes(6).toString('hex'), itemId, title, lang, translate: !!translate, redo: !!redo, state: 'queued', file: 0, files: 0, pct: 0, done: 0, error: '', at: Date.now() }
  jobs.push(job)
  saveJobs()
  setTimeout(next, 0)
  return job
}

export function cancel (jobId) {
  const j = jobs.find(x => x.id === jobId)
  if (!j) return
  if (j.state === 'running') j.cancel = true
  else jobs = jobs.filter(x => x !== j)
  saveJobs()
}
export function clearFinished () { jobs = jobs.filter(j => j.state === 'queued' || j.state === 'running'); saveJobs() }

async function next () {
  if (running || !ctx) return
  const job = jobs.find(j => j.state === 'queued')
  if (!job) return
  running = job
  job.state = 'running'
  job.error = ''
  saveJobs()
  try {
    await runJob(job)
    job.state = job.cancel ? 'cancelled' : 'done'
  } catch (e) {
    job.state = job.cancel ? 'cancelled' : 'failed'
    job.error = e.message
    console.log('Subtitles:', job.title, '-', e.message)
  }
  delete job.cancel
  job.at = Date.now()
  running = null
  saveJobs()
  setTimeout(next, 500)
}

async function runJob (job) {
  if (!tools().ffmpeg) throw new Error('ffmpeg isn’t installed (see the README)')
  const item = await ctx.resolve(job.itemId)
  if (!item) throw new Error('This item is no longer in the library')
  const todo = item.files.filter(f => job.redo || !f.hasSubs)
  job.files = todo.length
  job.done = 0
  if (!todo.length) return
  fs.mkdirSync(itemDir(job.itemId), { recursive: true })
  for (const [n, f] of todo.entries()) {
    if (job.cancel) return
    job.file = n + 1
    job.pct = 0
    job.current = f.name
    const made = await subtitleFile(job, f)
    if (made) job.done++
  }
  if (!job.done && todo.length) throw new Error(job.lastError || 'No speech found')
}

// ------------------------------------------------------------------ one video file
function probe (f) {
  return new Promise((resolve, reject) => {
    const args = ['-v', 'error', ...hdr(f), '-show_entries', 'format=duration:stream=index,codec_type,codec_name:stream_tags=language,title', '-of', 'json', f.input]
    const p = spawn(FFPROBE, args)
    let out = ''; let err = ''
    p.stdout.on('data', d => { out += d })
    p.stderr.on('data', d => { err += d })
    p.on('error', reject)
    p.on('close', code => {
      if (code !== 0) return reject(new Error('Couldn’t read the video: ' + err.trim().split('\n').pop().split(f.input + ': ').pop()))
      try { resolve(JSON.parse(out)) } catch { reject(new Error('Couldn’t read the video')) }
    })
  })
}
const hdr = f => (f.headers && /^https?:/.test(f.input) ? ['-headers', Object.entries(f.headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')] : [])

function run (args, onStdout) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, args)
    let err = ''
    if (onStdout) onStdout(p)
    p.stderr.on('data', d => { err = (err + d).slice(-2000) })
    p.on('error', reject)
    p.on('close', code => (code === 0 ? resolve() : reject(new Error(err.trim().split('\n').pop() || 'ffmpeg failed'))))
  })
}

async function subtitleFile (job, f) {
  let info
  try { info = await probe(f) } catch (e) { job.lastError = e.message; return false }
  const duration = Number(info.format?.duration) || 0
  const streams = info.streams || []

  // 1. Subtitles already inside the file
  if (!job.redo) {
    const text = streams.filter(s => s.codec_type === 'subtitle' && TEXT_CODECS.has(s.codec_name))
    let got = 0
    for (const [n, s] of text.slice(0, 8).entries()) {
      const lang = LANG3[s.tags?.language] || s.tags?.language?.slice(0, 3) || 'und'
      const tag = s.tags?.title ? '.' + s.tags.title.replace(/[^\w-]+/g, '-').slice(0, 30) : n ? '.' + (n + 1) : ''
      const out = path.join(itemDir(job.itemId), `${f.idx}.file.${/^[a-z]{2,3}$/.test(lang) ? lang : 'und'}${tag}.vtt`)
      try {
        await run(['-v', 'error', '-y', ...hdr(f), '-i', f.input, '-map', `0:${s.index}`, '-f', 'webvtt', out])
        got++
      } catch (e) { job.lastError = 'Couldn’t extract the built-in subtitles: ' + e.message }
    }
    if (got) { job.pct = 1; return true }
  }

  // 2. Transcribe the speech
  if (!streams.some(s => s.codec_type === 'audio')) { job.lastError = 'This video has no sound'; return false }
  const segs = await transcribe(job, f, duration)
  if (job.cancel) return false
  if (!segs.length) { job.lastError = 'No speech found'; return false }
  const name = `${f.idx}.auto.${job.translate ? 'en' : job.lang}${job.translate ? '.tr' : ''}.vtt`
  // a redo replaces earlier auto-generated tracks for this file
  for (const old of tracks(job.itemId, f.idx)) if (old.name.includes('.auto.')) fs.rmSync(path.join(itemDir(job.itemId), old.name), { force: true })
  fs.writeFileSync(path.join(itemDir(job.itemId), name), toVtt(segs))
  job.pct = 1
  return true
}

async function getAsr () {
  if (asrCache.has(MODEL)) return asrCache.get(MODEL)
  let tf
  try { tf = await import('@huggingface/transformers') } catch { throw new Error('Whisper isn’t installed. Run “npm install” in the app folder.') }
  tf.env.cacheDir = path.join(path.dirname(DIR), 'models')
  // Full precision: the compressed (quantized) Whisper models often hear only "[Music]"
  const p = tf.pipeline('automatic-speech-recognition', MODEL, { dtype: 'fp32' })
  asrCache.set(MODEL, p)
  p.catch(() => asrCache.delete(MODEL))
  return p
}

async function transcribe (job, f, duration) {
  const asr = await getAsr()
  const segs = []
  let pending = new Float32Array(0)
  let offset = 0 // seconds at the start of `pending`
  let rest = Buffer.alloc(0)

  const flush = async final => {
    const audio = pending
    if (audio.length < RATE / 2) { offset += audio.length / RATE; pending = new Float32Array(0); return }
    const out = await asr(audio, { chunk_length_s: 30, stride_length_s: 5, return_timestamps: true, language: job.lang, task: job.translate ? 'translate' : 'transcribe' })
    const chunks = (out.chunks || []).filter(c => c.text && c.text.trim())
    // Keep the last segment for the next block unless this is the end: it may be cut off mid-sentence
    let keep = chunks
    let cut = audio.length / RATE
    if (!final && chunks.length > 1) {
      keep = chunks.slice(0, -1)
      cut = Math.min(cut, keep.at(-1).timestamp[1] ?? cut)
    }
    keep.forEach((c, n) => {
      const start = c.timestamp[0] ?? 0
      const end = c.timestamp[1] ?? keep[n + 1]?.timestamp[0] ?? start + 4
      segs.push({ start: offset + start, end: offset + Math.max(end, start + 0.5), text: c.text.trim() })
    })
    pending = audio.slice(Math.floor(cut * RATE))
    offset += cut
    if (duration) job.pct = Math.min(offset / duration, 0.99)
  }

  await run(['-v', 'error', ...hdr(f), '-i', f.input, '-vn', '-ac', '1', '-ar', String(RATE), '-f', 'f32le', 'pipe:1'], p => {
    // Read decoded audio in order, transcribing each 5-minute block as it fills up
    const reader = (async () => {
      for await (const chunk of p.stdout) {
        if (job.cancel) { p.kill(); return }
        const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk
        const usable = buf.length - (buf.length % 4)
        rest = buf.subarray(usable)
        const floats = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + usable))
        const merged = new Float32Array(pending.length + floats.length)
        merged.set(pending); merged.set(floats, pending.length)
        pending = merged
        if (pending.length >= BLOCK) {
          p.stdout.pause()
          await flush(false)
          p.stdout.resume()
        }
      }
    })()
    job._reader = reader
  })
  await job._reader
  delete job._reader
  if (!job.cancel) await flush(true)
  return clean(segs)
}

// Drop things Whisper says over music or silence
const NOISE = /^[\s\-–♪♫.,!?]*$|^\s*[[(][^\])]*[\])]\s*$|thanks? (you )?for watching|please subscribe|amara\.org|subtitles by|transcribed by/i
function clean (segs) {
  const out = []
  for (const s of segs) {
    if (NOISE.test(s.text)) continue
    // the same line over and over is a hallucination loop
    const prev = out.slice(-2)
    if (prev.length === 2 && prev.every(p => p.text === s.text)) continue
    out.push({ ...s, end: Math.min(s.end, s.start + 12) })
  }
  return out.flatMap(splitLong)
}

// A long sentence becomes several two-line cues, timed by length
function splitLong (s) {
  if (s.text.length <= 84) return [s]
  const pieces = []
  let cur = ''
  for (const w of s.text.split(/\s+/)) {
    if (cur && (cur + ' ' + w).length > 80) { pieces.push(cur); cur = w } else cur = cur ? cur + ' ' + w : w
  }
  if (cur) pieces.push(cur)
  const total = pieces.reduce((n, p) => n + p.length, 0)
  let t = s.start
  return pieces.map(p => { const d = (s.end - s.start) * p.length / total; const cue = { start: t, end: t + d, text: p }; t += d; return cue })
}

const ts = t => {
  const ms = Math.round(t * 1000)
  const h = Math.floor(ms / 3600000); const m = Math.floor(ms / 60000) % 60; const s = Math.floor(ms / 1000) % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`
}
// Break long lines in two, like normal subtitles
function wrap (text) {
  if (text.length <= 42) return text
  const mid = text.length / 2
  let best = -1
  for (let i = 0; i < text.length; i++) if (text[i] === ' ' && (best < 0 || Math.abs(i - mid) < Math.abs(best - mid))) best = i
  return best < 0 ? text : text.slice(0, best) + '\n' + text.slice(best + 1)
}
const toVtt = segs => 'WEBVTT\n\n' + segs.map((s, n) => `${n + 1}\n${ts(s.start)} --> ${ts(s.end)}\n${wrap(s.text.replace(/-->/g, '→'))}\n`).join('\n')
