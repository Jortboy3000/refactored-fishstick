// Watch history for stats: how long each person spends on what, day by day.
//
// Time is counted from the progress the player saves every ~10 seconds: only the part of the
// video you actually played counts (skipping ahead or leaving it paused doesn't). For books,
// the time between page turns counts, up to a few minutes a page.
//
// One file per person (history.json next to their progress):
//   days:  { "2026-12-04": { itemId: seconds } }
//   items: { itemId: { secs, first, last, title, type, files: { idx: seconds }, done: n } }
//   done:  [{ id, idx, at }]   finished films/episodes/tracks/books, newest last
import fs from 'node:fs'
import path from 'node:path'

let fileOf = id => id // set by init: profile id -> history.json path
const cache = new Map() // profile id -> data
const timers = new Map()
const last = new Map() // "profile|item|idx" -> { pos, pct, t }

export function init (pathFor) { fileOf = pathFor }

export const dayKey = (t = Date.now()) => new Date(t).toLocaleDateString('en-CA') // 2026-12-04, this computer's time zone

export function load (pid) {
  if (cache.has(pid)) return cache.get(pid)
  let d
  try { d = JSON.parse(fs.readFileSync(fileOf(pid), 'utf8')) } catch {}
  d = { days: {}, items: {}, done: [], ...(d || {}) }
  cache.set(pid, d)
  return d
}
function save (pid) {
  clearTimeout(timers.get(pid))
  timers.set(pid, setTimeout(() => {
    const f = fileOf(pid)
    try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(cache.get(pid))) } catch (e) { console.error('stats:', e.message) }
  }, 2000))
}
export function forget (pid) { cache.delete(pid); clearTimeout(timers.get(pid)) }

function add (pid, item, idx, secs, at = Date.now()) {
  if (!(secs > 0)) return
  const d = load(pid)
  const day = dayKey(at)
  const s = Math.round(secs)
  d.days[day] = d.days[day] || {}
  d.days[day][item.id] = (d.days[day][item.id] || 0) + s
  const e = d.items[item.id] || (d.items[item.id] = { secs: 0, first: at, files: {}, done: 0 })
  e.secs += s
  e.last = Math.max(e.last || 0, at)
  e.files[idx] = (e.files[idx] || 0) + s
  e.title = item.title
  e.type = item.type
  save(pid)
}

// Called with every progress save. f: { pos, dur } for video/audio, { pct } for books.
export function heard (pid, item, idx, f, prevPct) {
  const now = Date.now()
  const key = `${pid}|${item.id}|${idx}`
  const was = last.get(key)
  last.set(key, { pos: f.pos, pct: f.pct, t: now })
  if (was) {
    const wall = (now - was.t) / 1000
    if (f.pos != null && was.pos != null) {
      const played = f.pos - was.pos
      // played forward no faster than 2x speed: real watching, not a skip
      if (played > 0 && played <= wall * 2.1 + 3) add(pid, item, idx, played, now)
    } else if (f.pct != null && f.pct !== was.pct && wall < 15 * 60) add(pid, item, idx, Math.min(wall, 180), now)
  }
  const pct = f.pos != null && f.dur ? f.pos / f.dur : f.pct
  if (pct >= 0.95 && !(prevPct >= 0.95)) {
    const d = load(pid)
    d.done.push({ id: item.id, idx, at: now })
    d.done = d.done.slice(-5000)
    const e = d.items[item.id] || (d.items[item.id] = { secs: 0, first: now, last: now, files: {}, done: 0, title: item.title, type: item.type })
    e.done = (e.done || 0) + 1
    save(pid)
  }
}

// Before stats were kept: count what progress already shows (finished files fully, others up to
// where you got), on the day you last watched. Runs once per person.
export function backfill (pid, progress, findItem) {
  const d = load(pid)
  if (d.backfilled) return
  d.backfilled = Date.now()
  for (const [id, p] of Object.entries(progress || {})) {
    const item = findItem(id)
    if (!item) continue
    for (const [idx, f] of Object.entries(p.files || {})) {
      const secs = f.dur ? (f.pos / f.dur >= 0.95 ? f.dur : f.pos) : 0
      if (secs > 30) add(pid, item, Number(idx), secs, p.at || Date.now())
      if ((f.dur && f.pos / f.dur >= 0.95) || f.pct >= 0.95) {
        d.done.push({ id, idx: Number(idx), at: p.at || Date.now() })
        const e = d.items[id] || (d.items[id] = { secs: 0, first: p.at, last: p.at, files: {}, done: 0, title: item.title, type: item.type })
        e.done = (e.done || 0) + 1
      }
    }
  }
  d.done.sort((a, b) => a.at - b.at)
  save(pid)
}

// Everything the stats page needs for one person and a range of days ('week' | 'month' | 'year' | 'all')
export function summary (pid, range) {
  const d = load(pid)
  const today = dayKey()
  const span = { week: 7, month: 30, year: 365 }[range]
  const from = span ? dayKey(Date.now() - (span - 1) * 86400_000) : '0000'
  const inRange = k => k >= from && k <= today
  const perItem = {}
  const perDay = {}
  for (const [day, items] of Object.entries(d.days)) {
    if (!inRange(day)) continue
    for (const [id, s] of Object.entries(items)) { perItem[id] = (perItem[id] || 0) + s; perDay[day] = (perDay[day] || 0) + s }
  }
  const fromT = span ? new Date(from + 'T00:00:00').getTime() : 0
  const done = d.done.filter(x => x.at >= fromT)
  // days in a row with something watched, up to today (or yesterday, if nothing yet today)
  let streak = 0
  for (let t = Date.now(), first = true; ; t -= 86400_000, first = false) {
    const k = dayKey(t)
    if (d.days[k] && Object.keys(d.days[k]).length) streak++
    else if (!first) break
  }
  return { perItem, perDay, done, streak, items: d.items, from, today, total: Object.values(perItem).reduce((a, b) => a + b, 0) }
}
