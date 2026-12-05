// The catalog of everything in the library: torrents, your own folders and files, imports from a URL.
// Part of Stream's server (../server.js).
import { XMLParser } from 'fast-xml-parser'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { SOURCE, ADULT_WORDS } from '../sources.js'
import * as subs from '../subtitles.js'
import * as swarm from '../swarm.js'
import * as names from '../names.js'
import * as watchLog from '../stats.js'
import parseTorrent from 'parse-torrent'
import { showKey } from '../episodes.js'
import { seriesOf } from '../shows.js'
import { CACHE, CATALOG, CLOUD, DATA, FOLDERS, readJson } from './config.js'
import { errorPage, ratingFor } from './html.js'
import { askGrownUp, grownUp, internal } from './access.js'
import { memberOf } from './series.js'
import { artworkSoon, autoSubsSoon } from './settings.js'

export let catalog = readJson(CATALOG, [])
export let folders = readJson(FOLDERS, [])
export const save = () => { fs.writeFileSync(CATALOG, JSON.stringify(catalog, null, 2)); autoSubsSoon(); artworkSoon() }
// Profiles: each person gets their own My List and their own "where was I". The library,
// subtitles, ratings and skip-intro times are shared. The first profile ("main") keeps the
// original data/progress.json and data/watchlist.json, so nothing moves when you add people.
const PROFILES = path.join(DATA, 'profiles.json')
export const COLORS = ['#e50914', '#f5a524', '#17c964', '#06b6d4', '#7c3aed', '#ec4899', '#64748b', '#84cc16']
export const MAX_PROFILES = 8
export let profiles = readJson(PROFILES, null)
// Other parts of the server replace these lists through here
export const setCatalog = v => { catalog = v }
export const setFolders = v => { folders = v }
export const setProfiles = v => { profiles = v }
export const saveProfiles = () => fs.writeFileSync(PROFILES, JSON.stringify(profiles, null, 2))
export const profileFile = (id, what) => id === 'main' ? path.join(DATA, `${what}.json`) : path.join(DATA, 'profiles', id, `${what}.json`)
export const writeProfileFile = (id, what, data) => {
  const f = profileFile(id, what)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, JSON.stringify(data))
}
export const stores = new Map() // profile id -> { id, progress, watchlist, dirty }
export function storeOf (id) {
  let st = stores.get(id)
  if (!st) {
    // progress: item id -> { idx, at, files: { [idx]: { pos, dur, cfi, pct } } }
    // watchlist: [{ id, at, title, poster, type, src, year }]
    // follows: [{ key, name, at, known: ["1x5", …] }] series this person follows, and the episodes they've been shown
    st = { id, progress: readJson(profileFile(id, 'progress'), {}), watchlist: readJson(profileFile(id, 'watchlist'), []), follows: readJson(profileFile(id, 'follows'), []), dirty: false }
    stores.set(id, st)
  }
  return st
}
// Who's using Stream for the request being handled (set per request from the "sp" cookie)
export const who = new AsyncLocalStorage()
export const profileById = id => profiles.find(p => p.id === id)
export const meProfile = () => profileById(who.getStore()) || profiles[0]
// Adult titles: only for people who switched them on. Marked by IMDb, by the source, by hand, or by name.
export const adultOk = () => meProfile()?.adult === true
export const isAdult = (i, x) => i.adult === true || x?.adult === true || (i.adult !== false && !!(ratingFor(i)?.adult || ADULT_WORDS.test(i.title || '')))
// Kids mode: a person who only sees things for children. With an age rating (from Wikidata, see
// agerating.js): Family or Animation, rated for ages 8 and under (G, PG, U, FSK 6, 0+…), never Horror or War.
// IMDb knows it but nobody rated it: Family, or animated films and shorts (an animated series needs
// Family too), never Horror, Thriller, Crime, War or adult. IMDb doesn't know it: only if it came
// from the free family films, or a grown-up marked it OK for kids.
export const kidsMode = () => meProfile()?.kids === true
const NOT_FOR_KIDS = new Set(['Horror', 'Thriller', 'Crime', 'War', 'Adult', 'Film-Noir'])
const KID_FILMS = new Set(['Movie', 'TV movie', 'Short', 'Video'])
export const KIDS_AGE = 8
const KID_WORDS = /\b(horror|zombies?|massacre|slasher|gore|gory|murders?|killers?|killing|satan\w*|demons?|exorcis\w*|nazis?|drugs?|sex\w*|nude\w*|xxx|bloody|bloodbath|ytp|poop)\b/i
const KIDS_SEEN = path.join(DATA, 'kids-seen.json') // online family films a child has been shown, so they open later too
const kidsSeen = new Set(readJson(KIDS_SEEN, []))
const KIDS_MARKS = path.join(DATA, 'kids-marks.json') // item id -> true (OK for kids) / false (not for kids), set by a grown-up
export const kidsMarks = readJson(KIDS_MARKS, {})
export const saveKidsMarks = () => fs.writeFileSync(KIDS_MARKS, JSON.stringify(kidsMarks))
let kidsSeenTimer
// Each child has an age (set on their person): what's rated for that age or younger. From 12, it's not
// only family films and cartoons any more; Horror waits until 16 and War until 12.
export const KID_AGES = [4, 6, 8, 10, 12, 14, 16]
const kidsAge = () => meProfile()?.age || KIDS_AGE
export function forKids (i, x) {
  if (kidsMarks[i.id] != null) return kidsMarks[i.id]
  const age = kidsAge()
  if (isAdult(i, x) || (age < 12 && KID_WORDS.test(i.title || ''))) return false
  const r = ratingFor(i)
  if (r) {
    const kidsy = r.genres.includes('Family') || r.genres.includes('Animation')
    const banned = g => g === 'Adult' || (g === 'Horror' && age < 16) || (g === 'War' && age < 12)
    if (r.age != null) return (kidsy || age >= 12) && r.age <= age && !r.genres.some(banned) && !r.adult
    if (age >= 12) return !r.adult && !r.genres.some(g => banned(g) || (g === 'Thriller' && age < 14))
    return !r.genres.some(g => NOT_FOR_KIDS.has(g)) && (r.genres.includes('Family') || (r.genres.includes('Animation') && KID_FILMS.has(r.type)))
  }
  if (kidsSeen.has(i.id)) return true
  if (x?.kids && i.id) {
    kidsSeen.add(i.id)
    clearTimeout(kidsSeenTimer)
    kidsSeenTimer = setTimeout(() => fs.writeFileSync(KIDS_SEEN, JSON.stringify([...kidsSeen].slice(-20000))), 2000)
    return true
  }
  return false
}
// What the person using Stream right now may see
export const allowed = (i, x) => kidsMode() ? forKids(i, x) : (adultOk() || !isAdult(i, x))
export const me = () => storeOf(meProfile().id)
export const allStores = () => profiles.map(p => storeOf(p.id))
export const P = () => me().progress

// My List: things saved to watch later. Online items keep a snapshot so the list shows without fetching.
export const saveWatchlist = (st = me()) => { writeProfileFile(st.id, 'watchlist', st.watchlist); artworkSoon() }
export const onList = id => me().watchlist.some(w => w.id === id)
// Where each show's intro starts and ends, learned when you skip it once
export const INTROS = path.join(DATA, 'intros.json')
export const intros = readJson(INTROS, {})
// One intro per series (all seasons, your copies and online ones); older ones were kept per download
export const introKey = item => { const k = memberOf(item)?.key || seriesOf(item.title)?.key; return k ? 'series:' + k : showKey(item.title) || `item:${item.id}` }
export const introFor = item => intros[introKey(item)] || intros[showKey(item.title)] || intros[`item:${item.id}`]
let progressTimer
export const saveProgress = (st = me()) => {
  st.dirty = true
  clearTimeout(progressTimer)
  progressTimer = setTimeout(() => {
    for (const s of stores.values()) if (s.dirty) { s.dirty = false; writeProfileFile(s.id, 'progress', s.progress) }
    // keep online items that someone has progress in, so "Continue" survives a restart
    const all = allStores()
    fs.writeFileSync(REMOTE, JSON.stringify([...remote.values()].filter(i => all.some(s => s.progress[i.id]) && !inLibrary(i.id))))
  }, 500)
}
export const saveFolders = () => fs.writeFileSync(FOLDERS, JSON.stringify(folders, null, 2))
const REMOTE = path.join(DATA, 'remote.json')
const remote = new Map(readJson(REMOTE, []).map(i => [i.id, i])) // online items you've opened but not saved
export const find = id => catalog.find(i => i.id === id) || remote.get(id)
export const inLibrary = id => catalog.some(i => i.id === id)
export const remoteId = (src, rid) => `r.${src}.${Buffer.from(String(rid)).toString('base64url')}`

// Look up an item, fetching it from its online source the first time
export async function getItem (id) {
  const known = find(id)
  if (known) return known
  const m = /^r\.([a-z-]+)\.([A-Za-z0-9_-]+)$/.exec(id)
  const source = m && SOURCE[m[1]]
  if (!source) return null
  const rid = Buffer.from(m[2], 'base64url').toString()
  const d = await source.details(rid)
  const item = {
    id, origin: 'remote', src: m[1], rid, added: Date.now(),
    title: d.title || 'Untitled', type: d.type || 'other', poster: /^https?:/.test(d.poster || '') ? d.poster : '',
    description: d.description || '', creator: d.creator || '', license: d.license || '', year: String(d.year || ''),
    link: d.link || '', live: !!d.live, files: d.files || []
  }
  remote.set(id, item)
  if (remote.size > 500) remote.delete(remote.keys().next().value)
  return item
}

// Used by routes: sends an error page itself and returns null when the item can't be loaded
export async function loadItem (req, res, html = true) {
  try {
    const item = await getItem(req.params.id)
    if (item && kidsMode() && !forKids(item) && !req.cast && !internal(req) && !grownUp(req)) {
      html ? res.status(403).send(askGrownUp(req, `${item.title} isn’t for kids`, `/item/${item.id}`)) : res.sendStatus(403)
      return null
    }
    if (item) return item
    html ? res.status(404).send(errorPage('That item isn’t available.', '/')) : res.sendStatus(404)
  } catch (err) {
    html ? res.status(502).send(errorPage(`Couldn’t load this from ${SOURCE[req.params.id.split('.')[1]]?.name || 'its source'}: ${err.message}`, 'javascript:history.back()')) : res.sendStatus(502)
  }
  return null
}
export const newId = () => crypto.randomBytes(6).toString('hex')
export const TYPES = ['video', 'audio', 'book', 'other']

// Item shapes:
//   torrent: { origin:'torrent', source }           source = magnet / .torrent URL / local .torrent path
//   folder:  { origin:'folder', dir, files[], key }  files relative to dir; your files are never deleted
//   upload:  { origin:'upload', dir, files[] }       stored in data/uploads/<id>
export function addItem (fields) {
  const item = {
    id: newId(),
    title: 'Untitled',
    type: 'auto',
    poster: '',
    description: '',
    added: Date.now(),
    ...fields
  }
  item.title = String(item.title || 'Untitled').trim().slice(0, 200) || 'Untitled'
  // Release-style names get a clean title; the original is kept for quality and versions
  if (names.looksLikeRelease(item.title)) { item.name = item.title; item.title = names.cleanTitle(item.title).slice(0, 200) || item.title }
  item.description = String(item.description || '').slice(0, 2000)
  if (!/^https?:\/\//.test(item.poster || '')) item.poster = ''
  if (item.type !== 'auto' && !TYPES.includes(item.type)) item.type = 'auto'
  catalog.unshift(item)
  save()
  return item
}

// ------------------------------------------------------------------ torrent health and versions
// See swarm.js. Seeds are checked every few hours; when you have several versions of the same
// release, the one with the most seeds is the one shown and played.
const hashOf = i => i.infoHash || infoHash(i.source)
export const healthOf = i => i.origin === 'torrent' ? swarm.get(hashOf(i)) : null
const keyCache = new Map()
export const rawName = i => i.name || i.title
export const vKey = i => { const n = rawName(i); let k = keyCache.get(n); if (k === undefined) { k = swarm.versionKey(n); keyCache.set(n, k); if (keyCache.size > 20000) keyCache.clear() } return k }
const sameKind = (a, b) => a.type === b.type || a.type === 'auto' || b.type === 'auto'
// torrent items grouped by release: key -> [items]
export function versionGroups () {
  const g = new Map()
  for (const i of catalog) {
    if (i.origin !== 'torrent') continue
    const k = vKey(i); if (!k) continue
    if (!g.has(k)) g.set(k, [])
    g.get(k).push(i)
  }
  return g
}
export const versionsOf = (item, groups = versionGroups()) => {
  if (item.origin !== 'torrent') return []
  const vs = (groups.get(vKey(item)) || []).filter(o => sameKind(o, item))
  return vs.length > 1 ? vs : []
}
export function bestOf (item, groups) {
  const vs = versionsOf(item, groups)
  if (!vs.length) return item
  const b = swarm.pickBest(vs.map(v => { const h = healthOf(v); return { id: v.id, seeds: h && (h.ok || h.seeds) ? h.seeds : null, res: swarm.qualityOf(rawName(v)).res } }))
  return (b && vs.find(v => v.id === b.id)) || item
}
export const started = id => allStores().some(st => st.progress[id])
// The library as shown: slower duplicate versions left out (unless someone has started one)
export function shown () {
  const groups = versionGroups()
  return catalog.filter(i => (i.origin !== 'torrent' || started(i.id) || bestOf(i, groups) === i) && allowed(i))
}
// Go to the faster version instead, when it's clearly faster and this one isn't started
export function fasterVersion (item, req) {
  if (item.origin !== 'torrent' || req.query.keep || started(item.id)) return null
  const b = bestOf(item)
  if (b === item) return null
  const mine = healthOf(item)?.seeds || 0
  return healthOf(b)?.seeds >= Math.max(mine * 1.5, mine + 3) ? b : null
}
export function healthChip (item) {
  const h = healthOf(item)
  if (!h || (!h.ok && !h.seeds)) return item.origin === 'torrent' ? '<span class="chip muted" title="Asking trackers how many people share this">Checking seeds…</span>' : ''
  const lvl = h.seeds >= 20 ? 'good' : h.seeds >= 3 ? 'ok' : 'bad'
  return `<span class="chip seeds ${lvl}" title="${h.seeds} people have the whole thing (seeds), ${h.peers} are still downloading (peers)"><i></i>${swarm.fmtCount(h.seeds)} seed${h.seeds === 1 ? '' : 's'} · ${swarm.fmtCount(h.peers)} peer${h.peers === 1 ? '' : 's'}</span>`
}
// .torrent links don't say their info hash until fetched: read them (small files) in the background
const parsing = new Set()
async function resolveTorrentFiles (items) {
  for (const i of items.filter(i => i.origin === 'torrent' && !hashOf(i) && !parsing.has(i.id)).slice(0, 50)) {
    parsing.add(i.id)
    try {
      let buf
      if (/^https?:/i.test(i.source)) {
        const r = await fetch(i.source, { headers: { 'User-Agent': 'Stream/1.0 (personal media app)' }, signal: AbortSignal.timeout(15000) })
        if (!r.ok || Number(r.headers.get('content-length') || 0) > 5e6) continue
        buf = Buffer.from(await r.arrayBuffer())
      } else if (fs.existsSync(i.source)) buf = fs.readFileSync(i.source)
      if (!buf || buf.length > 5e6) continue
      const t = await parseTorrent(buf)
      if (t?.infoHash) { i.infoHash = t.infoHash; i.trackers = (t.announce || []).slice(0, 20); save() }
    } catch {} finally { parsing.delete(i.id) }
  }
}
export async function checkHealth (items = catalog, force = false) {
  const torrents = items.filter(i => i.origin === 'torrent')
  if (!torrents.length) return
  await resolveTorrentFiles(torrents)
  await swarm.refresh(torrents.map(i => ({ hash: hashOf(i), trackers: swarm.trackersOf(i.source, i.trackers || []) })), { force })
}

// ------------------------------------------------------------------ file kinds
export const MIME = {
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mkv: 'video/webm', ogv: 'video/ogg', mov: 'video/mp4', avi: 'video/x-msvideo', wmv: 'video/x-ms-wmv', flv: 'video/x-flv', mpg: 'video/mpeg', mpeg: 'video/mpeg', m2ts: 'video/mp2t', mts: 'video/mp2t', vob: 'video/mpeg', '3gp': 'video/3gpp', divx: 'video/x-msvideo',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', m4b: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', wav: 'audio/wav',
  pdf: 'application/pdf', epub: 'application/epub+zip', txt: 'text/plain; charset=utf-8',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  srt: 'text/plain; charset=utf-8', vtt: 'text/vtt'
}
export const ext = name => path.extname(name).slice(1).toLowerCase()
export function kind (name) {
  const e = ext(name)
  if (['mp4', 'm4v', 'webm', 'mkv', 'ogv', 'mov', 'avi', 'wmv', 'flv', 'mpg', 'mpeg', 'm2ts', 'mts', 'vob', '3gp', 'divx'].includes(e)) return 'video'
  if (['mp3', 'm4a', 'm4b', 'aac', 'ogg', 'opus', 'flac', 'wav'].includes(e)) return 'audio'
  if (e === 'pdf') return 'pdf'
  if (e === 'epub') return 'epub'
  if (e === 'txt') return 'text'
  if (['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(e)) return 'image'
  if (['srt', 'vtt'].includes(e)) return 'subtitle'
  return 'other'
}
export const isMedia = name => ['video', 'audio', 'pdf', 'epub', 'text'].includes(kind(name))

// Pick an item type from what's inside it (the kind with the most bytes wins)
export function guessType (files) {
  const bytes = { video: 0, audio: 0, book: 0 }
  for (const f of files) {
    const k = kind(f.name)
    if (k === 'video') bytes.video += f.length
    else if (k === 'audio') bytes.audio += f.length
    else if (k === 'pdf' || k === 'epub') bytes.book += f.length + 5e7 // books are small; give them a head start
  }
  // Plain .txt only counts when there's nothing else (video torrents often include a readme)
  if (!bytes.video && !bytes.audio && !bytes.book && files.some(f => kind(f.name) === 'text')) return 'book'
  const best = Object.entries(bytes).sort((a, b) => b[1] - a[1])[0]
  return best[1] > 0 ? best[0] : 'other'
}

// ------------------------------------------------------------------ torrents
// More connections than the default 55, so popular torrents fill your connection
export const client = CLOUD
  ? { on () {}, add () { throw new Error('Torrents don’t work on the web version of Stream') }, destroy (cb) { cb?.() }, downloadSpeed: 0, uploadSpeed: 0, torrents: [] }
  : new (await import('webtorrent')).default({ maxConns: 100 })
export const active = new Map() // item id -> Promise<torrent>
export const loaded = new Map() // item id -> torrent, once metadata is in

export function getTorrent (item, timeoutMs = 90_000) {
  if (active.has(item.id)) return active.get(item.id)
  const p = new Promise((resolve, reject) => {
    // deselect: nothing downloads until something is actually played
    // announce: well-known public trackers on top of the torrent's own, so peers turn up sooner
    const t = client.add(item.source, { path: path.join(CACHE, item.id), deselect: true, announce: swarm.TRACKERS })
    const timer = setTimeout(() => reject(new Error('Timed out finding peers for this torrent')), timeoutMs)
    t.once('ready', () => {
      clearTimeout(timer)
      loaded.set(item.id, t)
      let changed = false
      if (!item.title || item.title === 'Untitled') { item.title = t.name; if (names.looksLikeRelease(t.name)) { item.name = t.name; item.title = names.cleanTitle(t.name) } changed = true }
      if (item.type === 'auto') { item.type = guessType(t.files); changed = true }
      const paths = t.files.map(f => f.path)
      if (JSON.stringify(item.paths) !== JSON.stringify(paths)) { item.paths = paths; changed = true }
      if (!item.infoHash && t.infoHash) { item.infoHash = t.infoHash; item.trackers = (t.announce || []).filter(a => !swarm.TRACKERS.includes(a)).slice(0, 20); changed = true }
      if (changed) save()
      resolve(t)
    })
    t.once('error', err => { clearTimeout(timer); reject(err) })
  })
  p.catch(() => active.delete(item.id))
  active.set(item.id, p)
  return p
}

export async function stopTorrent (id, clearCache) {
  const p = active.get(id)
  active.delete(id)
  loaded.delete(id)
  if (p) {
    try { const t = await p; await new Promise(r => t.destroy({ destroyStore: false }, r)) } catch {}
  }
  if (clearCache) fs.rmSync(path.join(CACHE, id), { recursive: true, force: true })
}

// One interface for torrent files and files on disk
export async function getFiles (item) {
  if (item.origin === 'torrent') {
    const t = await getTorrent(item)
    return t.files.map(f => ({ name: f.name, path: f.path, length: f.length, progress: f.progress, open: o => f.createReadStream(o) }))
  }
  if (item.origin === 'remote') return item.files.map(f => ({ name: f.name, path: f.name, length: f.size || 0, progress: 1, url: f.url }))
  return item.files.map(rel => {
    const full = path.join(item.dir, rel)
    let size = 0; let missing = false
    try { size = fs.statSync(full).size } catch { missing = true }
    return { name: path.basename(rel), path: rel, length: size, progress: 1, missing, open: o => fs.createReadStream(full, o) }
  })
}

// Change an item's file list without losing anyone's place: progress and subtitles follow each
// file by name (renamed: { oldRel: newRel }).
export function setFiles (item, files, renamed = {}) {
  const old = item.files || []
  const at = new Map(files.map((f, i) => [f, i]))
  const map = {}
  let moved = old.length !== files.length
  old.forEach((f, i) => { const j = at.get(renamed[f] || f); map[i] = j; if (j !== i) moved = true })
  item.files = files
  if (!moved) return
  for (const st of allStores()) {
    const p = st.progress[item.id]
    if (!p) continue
    const filesP = {}
    for (const [i, v] of Object.entries(p.files || {})) if (map[i] != null) filesP[map[i]] = v
    if (map[p.idx] == null && !Object.keys(filesP).length) delete st.progress[item.id]
    else st.progress[item.id] = { ...p, idx: map[p.idx] ?? Number(Object.keys(filesP)[0]), files: filesP }
    saveProgress(st)
  }
  subs.remapIdx(item.id, map)
}

// ------------------------------------------------------------------ your own files
export const COVER_RE = /^(cover|folder|front|poster|album)\.(jpe?g|png|webp)$/i
const SKIP_DIR = /^(\.|@eaDir$|\$RECYCLE\.BIN$|System Volume Information$|node_modules$)/

function walk (dir, base = dir, out = [], limit = 5000) {
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
  for (const e of entries) {
    if (out.length >= limit) break
    if (e.name.startsWith('.')) continue
    const full = path.join(dir, e.name)
    if (e.isDirectory()) { if (!SKIP_DIR.test(e.name)) walk(full, base, out, limit) } else if (e.isFile() && kind(e.name) !== 'other') out.push(path.relative(base, full))
  }
  return out
}

// Each top-level subfolder becomes one item (an album, a series, a book);
// each top-level media file becomes its own item.
export function scanFolder (root) {
  let entries = []
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return { added: 0, updated: 0 } }
  let added = 0; let updated = 0
  for (const e of entries) {
    if (e.name.startsWith('.') || SKIP_DIR.test(e.name)) continue
    const full = path.join(root, e.name)
    let dir, files, title
    if (e.isDirectory()) {
      dir = full; files = walk(full); title = e.name
    } else if (e.isFile() && isMedia(e.name)) {
      dir = root; files = [e.name]; title = path.basename(e.name, path.extname(e.name))
    } else continue
    if (!files.some(isMedia)) continue
    const cover = files.find(f => COVER_RE.test(path.basename(f))) || files.find(f => kind(f) === 'image' && !f.includes(path.sep)) || ''
    const sized = files.map(f => { let length = 0; try { length = fs.statSync(path.join(dir, f)).size } catch {} return { name: f, length } })
    const existing = catalog.find(i => i.origin === 'folder' && i.key === full)
    if (existing) {
      setFiles(existing, files); existing.coverFile = cover; updated++
    } else {
      addItem({ origin: 'folder', key: full, dir, files, coverFile: cover, title: names.looksLikeRelease(title) ? title : title.replace(/[._]+/g, ' '), type: guessType(sized), folder: root })
      added++
    }
  }
  save()
  return { added, updated }
}

// ------------------------------------------------------------------ importing from a URL
const isMagnet = s => /^magnet:\?xt=urn:btih:[a-z0-9]{32,40}/i.test(s)
export const validSource = s => isMagnet(s) || /^https?:\/\/\S+$/i.test(s)
export const infoHash = s => (/urn:btih:([a-z0-9]{32,40})/i.exec(s)?.[1] || '').toLowerCase()
export const knownSources = () => new Set(catalog.filter(i => i.origin === 'torrent').map(i => infoHash(i.source) || i.source))
export const magnetName = s => { try { return new URLSearchParams(s.slice(s.indexOf('?') + 1)).get('dn') || '' } catch { return '' } }
const decodeEntities = s => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n))
const stripTags = s => decodeEntities(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()

async function fetchText (url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { 'User-Agent': 'Mozilla/5.0 (personal media app)' } })
  if (!r.ok) throw new Error(`${r.status} ${r.statusText}`)
  const len = Number(r.headers.get('content-length') || 0)
  if (len > 10e6) throw new Error('page is too large')
  return { text: (await r.text()).slice(0, 10e6), type: r.headers.get('content-type') || '', url: r.url }
}

// Returns [{ source, title, description }]
function torrentsFromFeed (xml) {
  const doc = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@' }).parse(xml)
  let entries = doc?.rss?.channel?.item ?? doc?.feed?.entry ?? []
  if (!Array.isArray(entries)) entries = [entries]
  const out = []
  for (const e of entries) {
    const enc = [].concat(e.enclosure ?? []).find(x => /bittorrent|\.torrent/i.test((x['@type'] || '') + (x['@url'] || '')))
    const links = [].concat(e.link ?? []).map(l => (typeof l === 'string' ? l : l['@href'] || ''))
    const source = enc?.['@url'] || links.find(isMagnet) || e['torrent']?.magnetURI || links.find(l => /\.torrent(\?|$)/i.test(l)) || ''
    if (!validSource(source)) continue
    const title = typeof e.title === 'string' ? e.title : e.title?.['#text']
    out.push({ source, title: stripTags(title), description: stripTags(typeof e.description === 'string' ? e.description : '') })
  }
  return out
}

function linksFromHtml (html, baseUrl) {
  const out = []
  const re = /<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
  let m
  while ((m = re.exec(html))) {
    let href = decodeEntities(m[1].trim())
    if (!href.startsWith('magnet:')) { try { href = new URL(href, baseUrl).href } catch { continue } }
    out.push({ href, text: stripTags(m[2]) })
  }
  // Bare magnet links that aren't inside an <a>
  for (const mm of html.matchAll(/magnet:\?xt=urn:btih:[^"'\s<>]+/gi)) out.push({ href: decodeEntities(mm[0]), text: '' })
  return out
}

function torrentsFromHtml (html, baseUrl) {
  const pageTitle = stripTags(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || '')
  return linksFromHtml(html, baseUrl)
    .filter(l => isMagnet(l.href) || /\.torrent$/i.test(new URL(l.href).pathname))
    .map(l => ({ source: l.href, title: magnetName(l.href) || (l.text.length > 2 ? l.text : '') || pageTitle }))
}

// Import every torrent from a feed or web page. Optionally also visits up to
// `follow` pages it links to on the same site and imports from those too.
export async function importFromUrl (url, { type = 'auto', follow = 0 } = {}) {
  const seen = knownSources()
  const found = []
  const first = await fetchText(url)
  const looksLikeFeed = /xml|rss|atom/i.test(first.type) || /^\s*(<\?xml|<rss|<feed)/i.test(first.text)
  if (looksLikeFeed) {
    found.push(...torrentsFromFeed(first.text))
  } else {
    found.push(...torrentsFromHtml(first.text, first.url))
    if (follow > 0) {
      const origin = new URL(first.url).origin
      const pages = [...new Set(linksFromHtml(first.text, first.url)
        .map(l => l.href.split('#')[0])
        .filter(h => h.startsWith(origin) && h !== first.url && !/\.(torrent|jpe?g|png|gif|css|js|zip|pdf|mp4|mp3)(\?|$)/i.test(h)))].slice(0, follow)
      // Visit linked pages a few at a time
      for (let i = 0; i < pages.length; i += 3) {
        const batch = await Promise.allSettled(pages.slice(i, i + 3).map(fetchText))
        for (const r of batch) if (r.status === 'fulfilled') found.push(...torrentsFromHtml(r.value.text, r.value.url))
      }
    }
  }
  // The same link often appears more than once on a page; count each torrent once
  const unique = [...new Map(found.map(f => [infoHash(f.source) || f.source, f])).values()]
  let added = 0; let skipped = 0
  for (const f of unique.slice(0, 2000)) {
    const key = infoHash(f.source) || f.source
    if (seen.has(key)) { skipped++; continue }
    seen.add(key)
    addItem({ origin: 'torrent', source: f.source, title: f.title || magnetName(f.source), description: f.description, type })
    added++
  }
  if (added) setTimeout(() => checkHealth().catch(() => {}), 500)
  return { added, skipped, found: unique.length }
}

// Routes and everything else that runs when Stream starts (server.js calls these in order)
export function setup () {
  if (!Array.isArray(profiles) || !profiles.length) profiles = [{ id: 'main', name: 'Me', color: 0 }]
  watchLog.init(id => profileFile(id, 'history'))
  setTimeout(() => checkHealth().catch(() => {}), 15_000).unref()
  setInterval(() => checkHealth().catch(() => {}), 30 * 60_000).unref()
  client.on('error', err => console.error('torrent client:', err.message))
}
