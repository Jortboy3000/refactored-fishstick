// Posters, backdrops, plots and credits for your library, saved locally in data/art.
//  Movies & shows: TMDB if you add a free API key, otherwise Wikipedia + Wikidata (no key needed);
//                  TV shows' posters from TVmaze (no key needed).
//                  Both use the IMDb match, so fixing a wrong match fixes the artwork too.
//  Albums:         MusicBrainz + Cover Art Archive, using the files' artist/album tags.
//  Books:          Open Library covers.
//  Your own videos with no match: a frame grabbed from the video.
// Lookups run one at a time in the background, politely spaced.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'

const UA = 'Stream/1.0 (personal media app)'
const FFMPEG = process.env.FFMPEG || 'ffmpeg'
const FFPROBE = process.env.FFPROBE || 'ffprobe'
const RETRY_AFTER = 14 * 24 * 3600_000 // look again for things not found, every two weeks
const GAP = 1100 // ms between lookups (MusicBrainz asks for at most one request a second)

let DIR = ''
let ART = ''
const CLOUD = !!process.env.VERCEL
let META_FILE = ''
let SETTINGS_FILE = ''
let meta = {} // id -> { poster, backdrop, description, director, cast, source, found, at }
let settings = { tmdbKey: '' }
let describe = null // id -> description of what to look up, or null
const queue = []
const queued = new Set()
let working = false
let saveTimer

const sha = s => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 24)
const saveMeta = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => fs.writeFileSync(META_FILE, JSON.stringify(meta)), 500) }
const sleep = ms => new Promise(r => setTimeout(r, ms))

export function init (dataDir, describer) {
  DIR = dataDir
  ART = path.join(dataDir, 'art')
  META_FILE = path.join(dataDir, 'meta.json')
  SETTINGS_FILE = path.join(dataDir, 'artwork-settings.json')
  fs.mkdirSync(ART, { recursive: true })
  try { meta = JSON.parse(fs.readFileSync(META_FILE, 'utf8')) } catch {}
  // Web version: copies saved under data/art are gone after a restart, so look those up again
  if (CLOUD) {
    let n = 0
    for (const [id, m] of Object.entries(meta)) if (/^\/art\//.test(m?.poster || '') || /^\/art\//.test(m?.backdrop || '')) { delete meta[id]; n++ }
    if (n) saveMeta()
  }
  try { settings = { ...settings, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) } } catch {}
  describe = describer
}

export const get = id => meta[id]
export const artPath = name => (/^[a-f0-9]{24}\.(jpg|png|webp)$/.test(name) ? path.join(ART, name) : null)
export const status = () => {
  const all = Object.values(meta)
  return { checked: all.length, found: all.filter(m => m.found).length, pending: queue.length + (working ? 1 : 0), tmdb: !!settings.tmdbKey }
}

// Ask for artwork for these items; anything already known (or recently not found) is skipped
export function request (ids) {
  for (const id of ids) {
    const m = meta[id]
    if (m && (m.found || Date.now() - m.at < RETRY_AFTER)) continue
    if (queued.has(id)) continue
    queued.add(id)
    queue.push(id)
  }
  if (!working) work()
}
export function forget (id) {
  const m = meta[id]
  delete meta[id]
  saveMeta()
  if (m) removeImages(m)
  request([id])
}
// Look again for everything that wasn't found (e.g. after adding a TMDB key)
export function retryMissing (all = false) {
  for (const [id, m] of Object.entries(meta)) if (all || !m.found) { delete meta[id]; if (all) removeImages(m) }
  saveMeta()
}
function removeImages (m) {
  for (const u of [m.poster, m.backdrop]) {
    const p = u && artPath(u.replace(/^\/art\//, ''))
    if (p) fs.rmSync(p, { force: true })
  }
}

export async function setTmdbKey (key) {
  key = String(key || '').trim()
  if (key) {
    const r = await tmdb('/configuration', key).catch(e => ({ error: e.message }))
    if (r.error) throw new Error('TMDB didn’t accept that key (' + r.error + ')')
  }
  settings.tmdbKey = key
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings))
}

async function work () {
  working = true
  while (queue.length) {
    const id = queue.shift()
    queued.delete(id)
    if (id.startsWith('c:')) {
      const real = id.slice(2)
      let d; try { d = await describe(real) } catch { d = null }
      if (!d?.imdb || !meta[real]) continue
      try {
        const b = await wikidata(d.imdb)
        meta[real].cast = (b?.cast?.value || '').split('|').filter(Boolean)
        if (!meta[real].director?.length) meta[real].director = (b?.dirs?.value || '').split('|').filter(Boolean).slice(0, 2)
        saveMeta()
      } catch {}
      await sleep(GAP)
      continue
    }
    let d
    try { d = await describe(id) } catch { d = null }
    if (!d) continue
    if (d.wait) { setTimeout(() => request([id]), 60_000); continue } // IMDb data still loading
    let found = {}
    try { found = (await lookup(d)) || {} } catch (e) { found = { error: e.message } }
    // Errors (site busy, network down) are retried in half an hour; real misses in two weeks
    meta[id] = { ...found, found: !!(found.poster || found.description), at: found.error ? Date.now() - RETRY_AFTER + 30 * 60_000 : Date.now() }
    saveMeta()
    // a site saying "slow down" (429) pauses the queue for a minute
    await sleep(found.error === '429' ? 60_000 : GAP)
  }
  working = false
}

async function lookup (d) {
  if (d.kind === 'film') {
    let r = settings.tmdbKey ? await fromTmdb(d).catch(() => null) : null
    // TV shows: TVmaze has proper show posters (Wikipedia often has only a logo, or nothing)
    if (!r?.poster && d.tv) { const u = await tvmazePoster({ imdb: d.imdb }).catch(() => ''); if (u) r = { ...r, poster: await saveImage(u).catch(() => ''), source: r?.source || 'TVmaze' } }
    let wikiError = null
    if (!r?.poster || !r?.description) {
      const w = await fromWikipedia(d).catch(e => { wikiError = e; return null })
      r = { ...w, ...r, poster: r?.poster || w?.poster, description: r?.description || w?.description, director: r?.director?.length ? r.director : w?.director, cast: r?.cast?.length ? r.cast : w?.cast }
    }
    // A network problem isn't "not found": throw so it's tried again soon
    if (!r?.poster && !r?.description && wikiError) throw wikiError
    if (!r?.poster && d.frameInput) r = { ...r, poster: await grabFrame(d.frameInput).catch(() => '') }
    return r
  }
  if (d.kind === 'frame') return { poster: await grabFrame(d.input).catch(() => ''), source: 'frame' } // unreadable video: just no picture
  if (d.kind === 'album') return fromMusicBrainz(d)
  if (d.kind === 'book') return fromOpenLibrary(d)
  return null
}

// ------------------------------------------------------------------ fetching
async function getJson (url, opts = {}, tries = 3) {
  const res = await fetch(url, { ...opts, headers: { 'user-agent': UA, accept: 'application/json', ...(opts.headers || {}) }, signal: AbortSignal.timeout(20_000) })
  // "Slow down": wait as long as the site asks (up to 10 s) and try again
  if (res.status === 429 && tries > 1) {
    await sleep(Math.min(Number(res.headers.get('retry-after')) || 2, 10) * 1000 + 500)
    return getJson(url, opts, tries - 1)
  }
  if (!res.ok) throw new Error(String(res.status))
  return res.json()
}

// Download an image into data/art and return its local URL
// Network trouble throws (so the lookup is retried later); a missing or odd image just gives ''.
async function saveImage (url, tries = 3) {
  if (!url) return ''
  const res = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(30_000) })
  if (res.status === 429 && tries > 1) {
    await sleep(Math.min(Number(res.headers.get('retry-after')) || 2, 10) * 1000 + 500)
    return saveImage(url, tries - 1)
  }
  if (res.status === 429 || res.status >= 500) throw new Error(String(res.status))
  const type = res.headers.get('content-type') || ''
  if (!res.ok || !/^image\/(jpeg|png|webp)/.test(type)) return ''
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length < 500 || buf.length > 8e6) return ''
  // The web version can't keep files (each Vercel instance has its own short-lived disk),
  // so it links to the image where it is instead of a copy that would vanish
  if (CLOUD) return url
  const name = sha(url) + (type.includes('png') ? '.png' : type.includes('webp') ? '.webp' : '.jpg')
  fs.writeFileSync(path.join(ART, name), buf)
  return '/art/' + name
}

// ------------------------------------------------------------------ TMDB (optional key)
function tmdb (p, key = settings.tmdbKey) {
  const bearer = key.length > 60 // v4 "read access token" vs. v3 "API key"
  const url = `https://api.themoviedb.org/3${p}${p.includes('?') ? '&' : '?'}${bearer ? '' : 'api_key=' + encodeURIComponent(key)}`
  return getJson(url, bearer ? { headers: { authorization: 'Bearer ' + key } } : {})
}
async function fromTmdb (d) {
  const f = await tmdb(`/find/${d.imdb}?external_source=imdb_id`)
  const kind = f.movie_results?.[0] ? 'movie' : f.tv_results?.[0] ? 'tv' : null
  if (!kind) return null
  const hit = (kind === 'movie' ? f.movie_results : f.tv_results)[0]
  const credits = await tmdb(`/${kind}/${hit.id}/credits`).catch(() => ({}))
  return {
    poster: await saveImage(hit.poster_path ? 'https://image.tmdb.org/t/p/w500' + hit.poster_path : ''),
    backdrop: await saveImage(hit.backdrop_path ? 'https://image.tmdb.org/t/p/w1280' + hit.backdrop_path : ''),
    description: hit.overview || '',
    cast: (credits.cast || []).slice(0, 6).map(c => c.name),
    director: (credits.crew || []).filter(c => c.job === 'Director').map(c => c.name).slice(0, 2),
    source: 'TMDB'
  }
}

// ------------------------------------------------------------------ Wikipedia + Wikidata (no key)
// The Wikipedia article, directors and cast for an IMDb id
async function wikidata (imdbId) {
  const id = String(imdbId).replace(/[^a-z0-9]/g, '')
  const sparql = async q => (await getJson('https://query.wikidata.org/sparql?format=json&query=' + encodeURIComponent(q), { headers: { accept: 'application/sparql-results+json' } })).results?.bindings || []
  const [b] = await sparql(`SELECT ?article (GROUP_CONCAT(DISTINCT ?dl; separator="|") AS ?dirs) WHERE {
    ?item wdt:P345 "${id}".
    OPTIONAL { ?article schema:about ?item; schema:isPartOf <https://en.wikipedia.org/>. }
    OPTIONAL { ?item wdt:P57 ?dir. ?dir rdfs:label ?dl FILTER(lang(?dl) = "en") } } GROUP BY ?article LIMIT 1`)
  if (!b) return null
  // Cast, best known first (by how many Wikipedias have an article on them)
  await sleep(300)
  const cast = await sparql(`SELECT ?cl WHERE { ?item wdt:P345 "${id}"; wdt:P161 ?c. ?c wikibase:sitelinks ?sl; rdfs:label ?cl FILTER(lang(?cl) = "en") } ORDER BY DESC(?sl) LIMIT 12`).catch(() => [])
  return { ...b, cast: { value: cast.map(c => c.cl.value).join('|') } }
}

// Older lookups saved the director but not the cast: fill that in (one small query each), for search
export function fillCredits (ids) {
  for (const id of ids) {
    const m = meta[id]
    if (!m || m.cast || m.source !== 'Wikipedia' || queued.has('c:' + id)) continue
    queued.add('c:' + id)
    queue.push('c:' + id)
  }
  if (!working) work()
}
async function fromWikipedia (d) {
  const b = await wikidata(d.imdb)
  const article = b?.article?.value
  if (!article) return null
  const title = decodeURIComponent(article.split('/wiki/')[1] || '')
  await sleep(300)
  // One request for the opening paragraph and the infobox image at poster size
  const r2 = await getJson('https://en.wikipedia.org/w/api.php?action=query&format=json&redirects=1&prop=extracts|pageimages&exintro=1&explaintext=1&exsentences=5&piprop=thumbnail&pithumbsize=500&pilicense=any&titles=' + encodeURIComponent(title))
  const p = Object.values(r2.query?.pages || {})[0] || {}
  return {
    poster: await saveImage(p.thumbnail?.source || ''),
    description: (p.extract || '').replace(/\s+/g, ' ').trim().slice(0, 900),
    director: (b.dirs?.value || '').split('|').filter(Boolean).slice(0, 2),
    cast: (b.cast?.value || '').split('|').filter(Boolean),
    source: 'Wikipedia',
    link: article
  }
}

// ------------------------------------------------------------------ albums
function readTags (input) {
  return new Promise(resolve => {
    const p = spawn(FFPROBE, ['-v', 'error', '-show_entries', 'format_tags=artist,album_artist,album', '-of', 'json', input])
    let out = ''
    p.stdout.on('data', c => { out += c })
    p.on('error', () => resolve({}))
    p.on('close', () => { try { const t = JSON.parse(out).format?.tags || {}; const low = Object.fromEntries(Object.entries(t).map(([k, v]) => [k.toLowerCase(), v])); resolve({ artist: low.album_artist || low.artist, album: low.album }) } catch { resolve({}) } })
  })
}
async function fromMusicBrainz (d) {
  let { artist, album } = d.input ? await readTags(d.input) : {}
  if (!album || !artist) { // fall back to a folder named "Artist - Album"
    const m = /^(.+?)\s+[-–]\s+(.+)$/.exec(d.title || '')
    if (m) { artist = artist || m[1]; album = album || m[2] }
  }
  if (!album || !artist) return null
  const qs = `releasegroup:"${album.replace(/"/g, '')}" AND artist:"${artist.replace(/"/g, '')}"`
  const r = await getJson('https://musicbrainz.org/ws/2/release-group/?fmt=json&limit=3&query=' + encodeURIComponent(qs))
  const hit = (r['release-groups'] || []).find(g => g.score >= 90)
  if (!hit) return null
  await sleep(GAP)
  return { poster: await saveImage(`https://coverartarchive.org/release-group/${hit.id}/front-500`), source: 'Cover Art Archive', description: '', director: [], cast: [artist] }
}

// ------------------------------------------------------------------ books
async function fromOpenLibrary (d) {
  const q = `title=${encodeURIComponent(d.title)}${d.author ? '&author=' + encodeURIComponent(d.author) : ''}`
  const r = await getJson(`https://openlibrary.org/search.json?${q}&limit=3&fields=cover_i,title,author_name,first_sentence`)
  const hit = (r.docs || []).find(b => b.cover_i)
  if (!hit) return null
  return { poster: await saveImage(`https://covers.openlibrary.org/b/id/${hit.cover_i}-L.jpg`), source: 'Open Library', description: '', director: [], cast: (hit.author_name || []).slice(0, 3) }
}

// ------------------------------------------------------------------ a frame from your own video
function run (bin, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args)
    let out = ''
    p.stdout?.on('data', c => { out += c })
    p.on('error', reject)
    p.on('close', code => (code === 0 ? resolve(out) : reject(new Error(bin + ' failed'))))
  })
}
// How "busy" a frame is: a tiny greyscale copy's spread of brightness. Black or one-colour frames score ~0.
function frameDetail (input, at) {
  return new Promise(resolve => {
    const p = spawn(FFMPEG, ['-v', 'error', '-ss', String(at), '-i', input, '-frames:v', '1', '-vf', 'scale=32:18,format=gray', '-f', 'rawvideo', 'pipe:1'])
    const parts = []
    p.stdout.on('data', c => parts.push(c))
    p.on('error', () => resolve(0))
    p.on('close', () => {
      const px = Buffer.concat(parts)
      if (px.length < 100) return resolve(0)
      const mean = px.reduce((a, v) => a + v, 0) / px.length
      resolve(Math.sqrt(px.reduce((a, v) => a + (v - mean) ** 2, 0) / px.length))
    })
  })
}
// A still from the video, skipping black or blank frames. No good frame: no picture (the title card shows).
async function grabFrame (input) {
  const dur = Number(await run(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', input])) || 0
  const name = sha('frame:' + input) + '.jpg'
  let best = { at: 0, score: -1 }
  for (const f of dur ? [0.2, 0.35, 0.5, 0.65] : [0]) {
    const at = dur * f
    const score = await frameDetail(input, at)
    if (score > best.score) best = { at, score }
    if (score > 30) break // clearly a real picture
  }
  if (best.score < 8) return ''
  await run(FFMPEG, ['-v', 'error', '-y', '-ss', String(best.at), '-i', input, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '4', path.join(ART, name)])
  return fs.existsSync(path.join(ART, name)) ? '/art/' + name : ''
}

// ------------------------------------------------------------------ posters on demand
// Posters for anything on screen that has none (or only a random frame): free films and TV
// online, whole series, and library titles still waiting for their turn in the queue above.
// Looked up when a poster is first shown (GET /poster/…), then remembered, so it works on the
// web version too, where nothing runs in the background. TV shows: TVmaze (free, no key).
// Films: TMDB with your key, else the Wikipedia article's picture via Wikidata.
const busy = new Map() // cache key -> promise
let running = 0
const waiting = []
let pausedUntil = 0 // a site said "slow down": skip lookups for a minute (not remembered as a miss)
async function slot (fn) {
  while (running >= 3) await new Promise(resolve => waiting.push(resolve))
  running++
  try { return await fn() } finally { running--; waiting.shift()?.() }
}
const pkey = (kind, ref) => (kind === 'series' ? 's:' : 'p:') + ref
// undefined: not looked up yet; '': looked, nothing found; else the image URL
export function cachedPoster (kind, ref) {
  const m = meta[pkey(kind, ref)]
  if (!m) return undefined
  if (!m.poster && Date.now() - m.at > RETRY_AFTER) return undefined
  return m.poster || ''
}
// kind 'title': ref is an IMDb id (tv = it's a series); kind 'series': ref is a key, name the show
export function posterFor (kind, ref, { name = '', tv = false } = {}) {
  const k = pkey(kind, ref)
  const known = cachedPoster(kind, ref)
  if (known !== undefined) return Promise.resolve(known)
  if (Date.now() < pausedUntil) return Promise.resolve('')
  if (busy.has(k)) return busy.get(k)
  const p = slot(async () => {
    try {
      let url = ''
      let unsure = false // a site couldn't be reached: a miss isn't remembered
      const soft = e => { if (e.message === '429') throw e; unsure = true; return '' }
      if (settings.tmdbKey && kind === 'title') url = await tmdbPoster(ref).catch(soft)
      if (!url && (tv || kind === 'series')) url = await tvmazePoster(kind === 'title' ? { imdb: ref } : { name }).catch(soft)
      if (!url && kind === 'title') url = await wikiPoster(ref).catch(soft)
      const poster = url ? await saveImage(url).catch(soft) : ''
      if (!poster && unsure) return ''
      meta[k] = { poster, at: Date.now() }
      saveMeta()
      return poster
    } catch (e) {
      if (e.message === '429') pausedUntil = Date.now() + 60_000
      return '' // network trouble: not remembered, tried again next time
    }
  }).finally(() => busy.delete(k))
  busy.set(k, p)
  return p
}
async function tmdbPoster (tt) {
  const f = await tmdb(`/find/${tt}?external_source=imdb_id`)
  const hit = f.movie_results?.[0] || f.tv_results?.[0]
  return hit?.poster_path ? 'https://image.tmdb.org/t/p/w500' + hit.poster_path : ''
}
const nameKey = s => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().replace(/^the /, '')
async function tvmazePoster ({ imdb, name }) {
  const url = imdb ? `https://api.tvmaze.com/lookup/shows?imdb=${encodeURIComponent(imdb)}` : `https://api.tvmaze.com/singlesearch/shows?q=${encodeURIComponent(name)}`
  const res = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(10_000) })
  if (res.status === 404) return ''
  if (!res.ok) throw new Error(String(res.status))
  const show = await res.json()
  if (name && nameKey(show.name) !== nameKey(name)) return '' // a different show with a similar name
  return show.image?.original || show.image?.medium || ''
}
async function wikiPoster (tt) {
  const id = String(tt).replace(/[^a-z0-9]/g, '')
  const s = await getJson(`https://www.wikidata.org/w/api.php?action=query&format=json&list=search&srlimit=1&srsearch=${encodeURIComponent('haswbstatement:P345=' + id)}`)
  const q = s.query?.search?.[0]?.title
  if (!q) return ''
  const e = await getJson(`https://www.wikidata.org/w/api.php?action=wbgetentities&format=json&props=sitelinks&sitefilter=enwiki&ids=${q}`)
  const title = e.entities?.[q]?.sitelinks?.enwiki?.title
  if (!title) return ''
  const r = await getJson('https://en.wikipedia.org/w/api.php?action=query&format=json&redirects=1&prop=pageimages&piprop=thumbnail&pithumbsize=500&pilicense=any&titles=' + encodeURIComponent(title))
  return Object.values(r.query?.pages || {})[0]?.thumbnail?.source || ''
}

// ------------------------------------------------------------------ episode guides
// Every episode of a TV show, with its name, from TVmaze (free, no key): names the episodes on
// series pages and says how many each season really has. Kept for a few days (ended shows: a month).
const gkey = k => 'g:' + k
export function cachedGuide (key) {
  const m = meta[gkey(key)]
  if (!m) return undefined
  const age = Date.now() - m.at
  if (age > (m.guide ? (m.guide.ended ? 30 : 3) : 14) * 24 * 3600_000) return undefined
  return m.guide || null
}
// -> { name, ended, seasons: { "1": { "1": "Pilot", … }, … } } or null when TVmaze doesn't know it
export function episodeGuide (key, name) {
  const known = cachedGuide(key)
  if (known !== undefined) return Promise.resolve(known)
  if (Date.now() < pausedUntil) return Promise.resolve(null)
  const k = gkey(key)
  if (busy.has(k)) return busy.get(k)
  const p = slot(async () => {
    try {
      const res = await fetch(`https://api.tvmaze.com/singlesearch/shows?q=${encodeURIComponent(name)}&embed=episodes`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(10_000) })
      let guide = null
      if (res.status === 429) { pausedUntil = Date.now() + 60_000; return null }
      if (res.ok) {
        const show = await res.json()
        if (nameKey(show.name) === nameKey(name)) {
          const seasons = {}
          for (const e of show._embedded?.episodes || []) {
            if (!(e.season > 0 && e.number > 0)) continue
            ;(seasons[e.season] ||= {})[e.number] = String(e.name || '').slice(0, 200)
          }
          guide = { name: show.name, ended: show.status === 'Ended', seasons }
        }
      } else if (res.status !== 404) return null // not remembered: tried again next time
      meta[k] = { guide, at: Date.now() }
      saveMeta()
      return guide
    } catch { return null }
  }).finally(() => busy.delete(k))
  busy.set(k, p)
  return p
}
