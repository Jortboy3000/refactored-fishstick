// IMDb ratings from IMDb's own data files (https://developer.imdb.com/non-commercial-datasets/),
// which IMDb allows for personal, non-commercial use. They're downloaded about once a week and
// boiled down to a small index in data/imdb.json, so nothing is looked up online while browsing.
// Matching is by title + year, so a few items will be wrong or missing; those can be fixed by hand.
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import readline from 'node:readline'
import { Readable } from 'node:stream'
import { fetchAges } from './agerating.js'

const BASE = 'https://datasets.imdbws.com'
const MIN_VOTES = 100 // skips the long tail of tiny titles: keeps the index small and matches cleaner
const MAX_AGE = 7 * 24 * 3600_000
const VERSION = 3 // 2: adult titles kept (marked), so they can be shown to people who want them. 3: age ratings
const TYPES = { movie: 'Movie', tvMovie: 'TV movie', tvSeries: 'TV series', tvMiniSeries: 'Mini-series', short: 'Short', tvSpecial: 'TV special', video: 'Video', tvShort: 'Short' }

let index = null // normalised title -> [record]
let byId = null // tt id -> record
let builtAt = 0
let state = 'off' // off | loading | building | ready | error
let lastError = ''
let file = ''
let overrideFile = ''
let overrides = {}

// "The Night of the Living Dead!" -> "night of the living dead"
export const norm = s => String(s || '')
  .normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .toLowerCase().replace(/&/g, ' and ').replace(/['’`]/g, '')
  .replace(/[^a-z0-9]+/g, ' ').trim()
  .replace(/^(the|a|an) /, '')

// Turn a release or file name into a title and year:
// "Night.of.the.Living.Dead.1968.720p.BluRay" -> { title: 'Night of the Living Dead', year: 1968 }
const JUNK = /\b(720p|1080p|2160p|480p|4k|uhd|bluray|blu ray|brrip|bdrip|dvdrip|webrip|web dl|webdl|web|hdtv|hdrip|x264|x265|h264|h 264|hevc|xvid|aac|ac3|dts|remastered|extended|unrated|directors cut|proper|repack|colori[sz]ed|complete|season \d+|s\d\de\d\d|s\d\d)\b.*$/i
export function parseRelease (name) {
  let s = String(name || '').replace(/\.[a-z0-9]{2,4}$/i, '').replace(/[._]+/g, ' ').replace(/\[[^\]]*\]/g, ' ')
  let year = null
  const m = s.match(/^(.+?)[\s([-]+((?:18|19|20)\d\d)(?:[\s)\]-]|$)/)
  if (m && m[1].trim().length > 1) { s = m[1]; year = Number(m[2]) }
  s = s.replace(JUNK, '').replace(/\(.*?\)/g, ' ').replace(/[\s-]+$/, '').replace(/\s+/g, ' ').trim()
  return { title: s, year }
}

const rec = a => {
  const genres = a[6] ? a[6].split(',') : []
  if (a[9] && !genres.includes('Adult')) genres.push('Adult')
  return { id: a[0], year: a[1], rating: a[2], votes: a[3], type: TYPES[a[4]] || a[4], runtime: a[5], genres, title: a[7], adult: !!a[9], age: a[10] ?? null }
}

function setIndex (data) {
  index = new Map()
  byId = new Map()
  for (const a of data.titles) {
    byId.set(a[0], a)
    for (const key of new Set([norm(a[7]), a[8] ? norm(a[8]) : null].filter(Boolean))) {
      const list = index.get(key)
      if (list) list.push(a); else index.set(key, [a])
    }
  }
  builtAt = data.v === VERSION ? data.builtAt : 0 // older index: rebuild it soon
  state = 'ready'
}

async function tsv (name, onRow) {
  const res = await fetch(`${BASE}/${name}.tsv.gz`, { headers: { 'user-agent': 'Stream/1.0 (personal media app)' } })
  if (!res.ok) throw new Error(`IMDb download failed (${res.status})`)
  const lines = readline.createInterface({ input: Readable.fromWeb(res.body).pipe(zlib.createGunzip()), crlfDelay: Infinity })
  let header = true
  for await (const line of lines) {
    if (header) { header = false; continue }
    onRow(line.split('\t'))
  }
}

// Download IMDb's files and boil them down: { v, builtAt, titles }
export async function buildData () {
  console.log('IMDb: downloading ratings…')
  const agesP = fetchAges().catch(e => { console.log('Age ratings:', e.message); return null }) // alongside, from Wikidata
  const ratings = new Map()
  await tsv('title.ratings', ([id, rating, votes]) => { if (Number(votes) >= MIN_VOTES) ratings.set(id, [Number(rating), Number(votes)]) })
  console.log(`IMDb: ${ratings.size} rated titles; downloading titles (about 230 MB, once a week)…`)
  const titles = []
  await tsv('title.basics', ([id, type, primary, original, adult, start, , runtime, genres]) => {
    const r = ratings.get(id)
    if (!r || !TYPES[type]) return
    const n = v => (v === '\\N' ? null : v)
    titles.push([id, Number(n(start)) || null, r[0], r[1], type, Number(n(runtime)) || null, n(genres) || '', primary, original !== primary ? original : '', adult === '1' ? 1 : 0])
  })
  const ages = await agesP
  if (ages) {
    let n = 0
    for (const a of titles) { const age = ages.get(a[0]); if (age != null) { a[10] = age; n++ } }
    console.log(`Age ratings: ${n} titles rated`)
  }
  console.log(`IMDb: ${titles.length} titles indexed`)
  return { v: VERSION, builtAt: Date.now(), titles }
}

async function build () {
  state = 'building'
  const data = await buildData()
  fs.writeFileSync(file + '.tmp', JSON.stringify(data))
  fs.renameSync(file + '.tmp', file)
  setIndex(data)
  console.log(`IMDb: ready, ${data.titles.length} titles indexed`)
}

let building = null
export function refresh () {
  if (building) return building
  building = build().catch(e => { lastError = e.message; state = index ? 'ready' : 'error'; console.log('IMDb:', e.message) }).finally(() => { building = null })
  return building
}

// build: false on the web version, where the index is built on a schedule and handed over with load()
export function init (dataDir, { build = true } = {}) {
  file = path.join(dataDir, 'imdb.json')
  overrideFile = path.join(dataDir, 'imdb-overrides.json')
  try { overrides = JSON.parse(fs.readFileSync(overrideFile, 'utf8')) } catch {}
  if (process.env.IMDB === 'off' || !build) return
  state = 'loading'
  // Load the saved index off the main path, then refresh it if it's a week old
  setTimeout(() => {
    try { setIndex(JSON.parse(fs.readFileSync(file, 'utf8'))) } catch { state = 'off' }
    if (Date.now() - builtAt > MAX_AGE) setTimeout(refresh, 3000)
    setInterval(() => { if (Date.now() - builtAt > MAX_AGE) refresh() }, 6 * 3600_000).unref()
  }, 100)
}

// An index built elsewhere (the web version gets it from its Blob store)
export function load (data) { if (data?.titles?.length) setIndex(data) }

export const status = () => ({ state, builtAt, count: byId?.size || 0, error: lastError })

// Best match for a title. With a year: the most-voted title within a year of it.
// Without one: only a clear winner (popular, and far more votes than anything else with that name).
function match (title, year) {
  let list = index?.get(norm(title))
  if (!list) return null
  if (list.some(a => !a[9])) list = list.filter(a => !a[9]) // a same-named adult title never wins over an ordinary one
  if (year) {
    const near = list.filter(a => a[1] && Math.abs(a[1] - year) <= 1)
    return near.sort((a, b) => b[3] - a[3])[0] || null
  }
  const [top, next] = [...list].sort((a, b) => b[3] - a[3])
  return top[3] >= 5000 && (!next || top[3] >= next[3] * 5) ? top : null
}

// item: { id, title, year } — returns a rating record or null
export function lookup (item) {
  if (!index) return null
  const o = overrides[item.id]
  if (o === 'none') return null
  if (o) return byId.has(o) ? rec(byId.get(o)) : null
  const given = Number(String(item.year || '').slice(0, 4)) || null
  const p = parseRelease(item.title)
  // 'Charlie Chaplin's "The Pawnshop"' -> try the quoted part too
  const quoted = String(item.title || '').match(/["“]\s*([^"”]{2,})\s*["”]/)?.[1]
  const hit = match(p.title, given || p.year) || (quoted ? match(quoted, given || p.year) : null)
  return hit ? rec(hit) : null
}

// Set the right title by hand: a tt id or IMDb link, or 'none' to hide the rating. '' resets to automatic.
export function setOverride (id, value) {
  const v = String(value || '').trim()
  const tt = v.match(/tt\d{5,10}/)?.[0]
  if (!v) delete overrides[id]
  else if (/^none$/i.test(v)) overrides[id] = 'none'
  else if (tt) overrides[id] = tt
  else throw new Error('Paste an IMDb link or an ID like tt0063350')
  fs.writeFileSync(overrideFile, JSON.stringify(overrides, null, 1))
}
export const hasOverride = id => id in overrides
