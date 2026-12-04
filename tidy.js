// Library check: finds files that won't play well and copies of the same thing.
//
// Runs in the background (a few files at a time) and remembers results per file (path + size +
// modified time), so a second check only looks at what changed.
//
//   unreadable  ffprobe can't read it, or there's no picture/sound in it
//   damaged     reading the last few seconds fails: usually a download that was cut off
//   empty       0 bytes
//   sample      a short preview clip next to the real film ("sample" in the name, or tiny)
//   partial     unfinished downloads in your folders (.part, .crdownload, .!qB …)
//   same file   byte-for-byte copies (checked by size, then a fingerprint of 3 parts of the file)
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'

const FFMPEG = process.env.FFMPEG || 'ffmpeg'
let FILE = ''
let cache = {} // "full|size|mtime" -> { ok, why, dur, height, hash }
let state = { running: false, done: 0, total: 0, at: 0, results: null }
let saveTimer
const VERSION = 2
const saveCache = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => { try { fs.writeFileSync(FILE, JSON.stringify(cache)) } catch {} }, 1000) }

export function init (dataDir) {
  FILE = path.join(dataDir, 'checks.json')
  try { cache = JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { cache = {} }
  if (cache.v !== VERSION) cache = { v: VERSION } // checks got better: look again
}
export const status = () => state

const PARTIAL = /\.(part|crdownload|download|partial|!qb|!ut|bc!|tmp|aria2)$/i
const SAMPLE = /(^|[\s._\-[(])sample([\s._\-\])]|$)/i

// Last seconds of a video decode without errors? A cut-off download fails here.
function tailCheck (full, dur) {
  return new Promise(resolve => {
    const at = Math.max(0, dur - 6)
    const p = spawn(FFMPEG, ['-hide_banner', '-v', 'error', '-xerror', '-ss', at.toFixed(2), '-i', full, '-t', '3', '-map', '0:v:0?', '-map', '0:a:0?', '-f', 'null', '-'], { windowsHide: true })
    let err = ''
    const t = setTimeout(() => { p.kill('SIGKILL'); resolve(null) }, 30_000)
    p.stderr.on('data', c => { if (err.length < 2000) err += c })
    p.on('error', () => { clearTimeout(t); resolve(null) })
    p.on('close', code => {
      clearTimeout(t)
      const lines = err.split('\n').map(l => l.trim().replace(/^\[[^\]]*\]\s*/, '')).filter(l => l && !/repeated \d+ times/i.test(l))
      resolve(code === 0 && !lines.length ? '' : (lines[0] || `stopped with code ${code}`))
    })
  })
}

// Fingerprint: size plus 64 KB from the start, middle and end
function fingerprint (full, size) {
  const h = crypto.createHash('sha1')
  h.update(String(size))
  let fd
  try {
    fd = fs.openSync(full, 'r')
    const buf = Buffer.alloc(65536)
    for (const pos of [0, Math.floor(size / 2), Math.max(0, size - 65536)]) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos)
      h.update(buf.subarray(0, n))
    }
    return h.digest('hex')
  } catch { return null } finally { if (fd != null) try { fs.closeSync(fd) } catch {} }
}

async function checkFile (f, probe) {
  let st
  try { st = fs.statSync(f.full) } catch { return { missing: true } }
  const key = `${f.full}|${st.size}|${Math.round(st.mtimeMs)}`
  if (cache[key]) return { ...cache[key], size: st.size }
  const r = { ok: true, why: '', dur: 0, height: 0 }
  if (st.size === 0) Object.assign(r, { ok: false, why: 'empty' })
  else if (f.kind === 'video' || f.kind === 'audio') {
    try {
      const info = await probe({ key: 'check:' + f.full, input: f.full, local: true, ext: path.extname(f.full).slice(1).toLowerCase() })
      r.dur = info.duration || 0
      r.height = info.video?.height || 0
      if ((f.kind === 'video' && !info.video) || (f.kind === 'audio' && !info.audio)) Object.assign(r, { ok: false, why: 'unreadable', detail: f.kind === 'video' ? 'no picture in it' : 'no sound in it' })
      else if (!r.dur) Object.assign(r, { ok: false, why: 'unreadable', detail: 'its length can’t be read' })
      else if (f.kind === 'video' && r.dur > 20) {
        const tail = await tailCheck(f.full, r.dur)
        if (tail) Object.assign(r, { ok: false, why: 'damaged', detail: tail.split(f.full).join('').replace(/^[\s:]+/, '').slice(0, 160) })
      }
    } catch (e) { Object.assign(r, { ok: false, why: 'unreadable', detail: String(e.message || e).split(f.full).join('').replace(/^[\s:]+/, '').slice(0, 160) }) }
  }
  delete cache[Object.keys(cache).find(k => k.startsWith(f.full + '|')) || '']
  cache[key] = r
  saveCache()
  return { ...r, size: st.size }
}

// entries: [{ itemId, title, files: [{ idx, rel, full, kind }] }] for your own files
// folders: your library folders (looked through for unfinished downloads)
export async function run (entries, folders, { probe }) {
  if (state.running) return
  const all = entries.flatMap(e => e.files.map(f => ({ ...f, itemId: e.itemId, title: e.title })))
  state = { running: true, done: 0, total: all.length, at: Date.now(), results: state.results }
  try {
    const checked = new Array(all.length)
    let next = 0
    await Promise.all([0, 1].map(async () => {
      while (next < all.length) {
        const i = next++
        checked[i] = { ...all[i], ...(await checkFile(all[i], probe)) }
        state.done++
      }
    }))
    const bad = []
    for (const c of checked) {
      if (c.missing) bad.push({ why: 'missing', ...pick(c) })
      else if (!c.ok) bad.push({ why: c.why, detail: c.detail, ...pick(c) })
    }
    // samples: named "sample", or a short clip beside a much longer video in the same item
    const byItem = new Map()
    for (const c of checked) if (c.kind === 'video' && c.ok && !c.missing) { if (!byItem.has(c.itemId)) byItem.set(c.itemId, []); byItem.get(c.itemId).push(c) }
    for (const list of byItem.values()) {
      const longest = Math.max(...list.map(c => c.dur))
      for (const c of list) if (list.length > 1 && (SAMPLE.test(path.basename(c.rel)) || (c.dur < 180 && longest > 1200 && c.size < 300e6))) bad.push({ why: 'sample', ...pick(c) })
    }
    // exact copies: same size first (cheap), then fingerprints
    const bySize = new Map()
    for (const c of checked) if (!c.missing && c.size > 1e6 && c.kind !== 'subtitle' && c.kind !== 'image') { const k = c.size; if (!bySize.has(k)) bySize.set(k, []); bySize.get(k).push(c) }
    const same = []
    for (const list of bySize.values()) {
      if (list.length < 2) continue
      const byHash = new Map()
      for (const c of list) {
        const key = Object.keys(cache).find(k => k.startsWith(c.full + '|'))
        let h = key && cache[key].hash
        if (!h) { h = fingerprint(c.full, c.size); if (key && h) { cache[key].hash = h; saveCache() } }
        if (!h) continue
        if (!byHash.has(h)) byHash.set(h, [])
        byHash.get(h).push(c)
      }
      for (const g of byHash.values()) if (g.length > 1) same.push(g.map(pick))
    }
    // unfinished downloads in your folders
    const partial = []
    const walk = (dir, depth = 0) => {
      if (depth > 6 || partial.length > 200) return
      let list = []
      try { list = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of list) {
        if (e.name.startsWith('.') || e.name === '$RECYCLE.BIN') continue
        const full = path.join(dir, e.name)
        if (e.isDirectory()) walk(full, depth + 1)
        else if (PARTIAL.test(e.name)) { let size = 0; try { size = fs.statSync(full).size } catch {} partial.push({ full, size }) }
      }
    }
    for (const f of folders) walk(f)
    const heights = {}
    for (const c of checked) if (c.height > (heights[c.itemId] || 0)) heights[c.itemId] = c.height
    state.results = { at: Date.now(), checked: checked.length, bad, same, partial, heights }
  } finally { state.running = false }
}
const pick = c => ({ itemId: c.itemId, title: c.title, idx: c.idx, rel: c.rel, full: c.full, size: c.size || 0, kind: c.kind, dur: c.dur || 0, height: c.height || 0 })
