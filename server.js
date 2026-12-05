// Torrent Stream: a personal media app. Streams video, audio and books from
// torrents and from your own files. By default it only listens on this
// computer, unless you turn on phone access (Phone page) or set HOST=0.0.0.0.
import express from 'express'
import multer from 'multer'
import compression from 'compression'
import { XMLParser } from 'fast-xml-parser'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { AsyncLocalStorage } from 'node:async_hooks'
import { SOURCE, VISIBLE, GENRES, GENRE, genreSource, ADULT_WORDS } from './sources.js'
import * as imdb from './imdb.js'
import * as subs from './subtitles.js'
import * as art from './artwork.js'
import * as swarm from './swarm.js'
import * as names from './names.js'
import * as tidy from './tidy.js'
import * as collections from './collections.js'
import * as watchLog from './stats.js'
import parseTorrent from 'parse-torrent'
import QRCode from 'qrcode'
import * as localname from './localname.js'
import * as tailscale from './tailscale.js'
import { parseEp, epLabel, epCompare, showKey } from './episodes.js'
import { groupShows, seriesOf, seriesKey, inShow, looseEp } from './shows.js'
import * as finder from './search.js'
import * as transcode from './transcode.js'
import * as cast from './cast.js'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
// The web version (Vercel): online sources only. No torrents, no files from your computer, no TV
// casting, no IMDb ratings (too big to download there), and what it remembers starts over now and then.
export const CLOUD = !!process.env.VERCEL
const DATA = process.env.DATA_DIR || (CLOUD ? '/tmp/stream-data' : path.join(ROOT, 'data'))
const CACHE = path.join(DATA, 'cache')
const TORRENTS = path.join(DATA, 'torrents')
const UPLOADS = path.join(DATA, 'uploads')
const CATALOG = path.join(DATA, 'catalog.json')
const FOLDERS = path.join(DATA, 'folders.json')
const PORT = Number(process.env.PORT) || 8090
const ENV_HOST = process.env.HOST || ''
const ENV_PASSWORD = process.env.PASSWORD || ''
for (const d of [DATA, CACHE, TORRENTS, UPLOADS]) fs.mkdirSync(d, { recursive: true })
// Phone access: set on the Phone page and kept in data/network.json (HOST / PASSWORD settings win if given)
const NETWORK = path.join(DATA, 'network.json')
let network = (() => { try { return JSON.parse(fs.readFileSync(NETWORK, 'utf8')) } catch { return {} } })() // { lan, hash }
const lanOn = () => (ENV_HOST ? !['127.0.0.1', 'localhost', '::1'].includes(ENV_HOST) : network.lan !== false) // on unless switched off
const listenHost = () => ENV_HOST || (lanOn() ? '0.0.0.0' : '127.0.0.1')
const hasPassword = () => !!(ENV_PASSWORD || network.hash)
function hashPassword (pw) {
  const salt = crypto.randomBytes(16)
  return 'scrypt$' + salt.toString('hex') + '$' + crypto.scryptSync(pw, salt, 32).toString('hex')
}
function checkPassword (pw) {
  if (ENV_PASSWORD) return crypto.timingSafeEqual(crypto.createHash('sha256').update(pw).digest(), crypto.createHash('sha256').update(ENV_PASSWORD).digest())
  const [, salt, hex] = String(network.hash || '').split('$')
  if (!salt || !hex) return false
  return crypto.timingSafeEqual(crypto.scryptSync(pw, Buffer.from(salt, 'hex'), 32), Buffer.from(hex, 'hex'))
}
const saveNetwork = () => fs.writeFileSync(NETWORK, JSON.stringify(network))
imdb.init(DATA, { build: !CLOUD }) // the web version's index comes from its Blob store (api/index.js)
// Secrets that have to be the same on every copy of the web version (it runs several at once)
// On the web every copy of Stream must agree on its secret: made from the password, or (with no
// password) from a secret Vercel already keeps for the project
const WEB_SECRET = process.env.PASSWORD || process.env.CRON_SECRET || process.env.BLOB_READ_WRITE_TOKEN || ''
const STABLE = CLOUD ? crypto.createHash('sha256').update('stream-web:' + WEB_SECRET).digest() : crypto.randomBytes(32)
const sign = v => crypto.createHmac('sha256', STABLE).update(String(v)).digest('hex').slice(0, 32)
swarm.init(DATA)
collections.init(DATA)

// ------------------------------------------------------------------ storage
const readJson = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return fallback } }
let catalog = readJson(CATALOG, [])
let folders = readJson(FOLDERS, [])
const save = () => { fs.writeFileSync(CATALOG, JSON.stringify(catalog, null, 2)); autoSubsSoon(); artworkSoon() }
// Profiles: each person gets their own My List and their own "where was I". The library,
// subtitles, ratings and skip-intro times are shared. The first profile ("main") keeps the
// original data/progress.json and data/watchlist.json, so nothing moves when you add people.
const PROFILES = path.join(DATA, 'profiles.json')
const COLORS = ['#e50914', '#f5a524', '#17c964', '#06b6d4', '#7c3aed', '#ec4899', '#64748b', '#84cc16']
const MAX_PROFILES = 8
let profiles = readJson(PROFILES, null)
if (!Array.isArray(profiles) || !profiles.length) profiles = [{ id: 'main', name: 'Me', color: 0 }]
const saveProfiles = () => fs.writeFileSync(PROFILES, JSON.stringify(profiles, null, 2))
const profileFile = (id, what) => id === 'main' ? path.join(DATA, `${what}.json`) : path.join(DATA, 'profiles', id, `${what}.json`)
const writeProfileFile = (id, what, data) => {
  const f = profileFile(id, what)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, JSON.stringify(data))
}
const stores = new Map() // profile id -> { id, progress, watchlist, dirty }
watchLog.init(id => profileFile(id, 'history'))
function storeOf (id) {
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
const who = new AsyncLocalStorage()
const profileById = id => profiles.find(p => p.id === id)
const meProfile = () => profileById(who.getStore()) || profiles[0]
// Adult titles: only for people who switched them on. Marked by IMDb, by the source, by hand, or by name.
const adultOk = () => meProfile()?.adult === true
const isAdult = (i, x) => i.adult === true || x?.adult === true || (i.adult !== false && !!(ratingFor(i)?.adult || ADULT_WORDS.test(i.title || '')))
// Kids mode: a person who only sees things for children. With an age rating (from Wikidata, see
// agerating.js): Family or Animation, rated for ages 8 and under (G, PG, U, FSK 6, 0+…), never Horror or War.
// IMDb knows it but nobody rated it: Family, or animated films and shorts (an animated series needs
// Family too), never Horror, Thriller, Crime, War or adult. IMDb doesn't know it: only if it came
// from the free family films, or a grown-up marked it OK for kids.
const kidsMode = () => meProfile()?.kids === true
const NOT_FOR_KIDS = new Set(['Horror', 'Thriller', 'Crime', 'War', 'Adult', 'Film-Noir'])
const KID_FILMS = new Set(['Movie', 'TV movie', 'Short', 'Video'])
const KIDS_AGE = 8
const KID_WORDS = /\b(horror|zombies?|massacre|slasher|gore|gory|murders?|killers?|killing|satan\w*|demons?|exorcis\w*|nazis?|drugs?|sex\w*|nude\w*|xxx|bloody|bloodbath|ytp|poop)\b/i
const KIDS_SEEN = path.join(DATA, 'kids-seen.json') // online family films a child has been shown, so they open later too
const kidsSeen = new Set(readJson(KIDS_SEEN, []))
const KIDS_MARKS = path.join(DATA, 'kids-marks.json') // item id -> true (OK for kids) / false (not for kids), set by a grown-up
const kidsMarks = readJson(KIDS_MARKS, {})
const saveKidsMarks = () => fs.writeFileSync(KIDS_MARKS, JSON.stringify(kidsMarks))
let kidsSeenTimer
// Each child has an age (set on their person): what's rated for that age or younger. From 12, it's not
// only family films and cartoons any more; Horror waits until 16 and War until 12.
const KID_AGES = [4, 6, 8, 10, 12, 14, 16]
const kidsAge = () => meProfile()?.age || KIDS_AGE
function forKids (i, x) {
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
const allowed = (i, x) => kidsMode() ? forKids(i, x) : (adultOk() || !isAdult(i, x))
const me = () => storeOf(meProfile().id)
const allStores = () => profiles.map(p => storeOf(p.id))
const P = () => me().progress

// My List: things saved to watch later. Online items keep a snapshot so the list shows without fetching.
const saveWatchlist = (st = me()) => { writeProfileFile(st.id, 'watchlist', st.watchlist); artworkSoon() }
const onList = id => me().watchlist.some(w => w.id === id)
// Where each show's intro starts and ends, learned when you skip it once
const INTROS = path.join(DATA, 'intros.json')
const intros = readJson(INTROS, {})
// One intro per series (all seasons, your copies and online ones); older ones were kept per download
const introKey = item => { const k = memberOf(item)?.key || seriesOf(item.title)?.key; return k ? 'series:' + k : showKey(item.title) || `item:${item.id}` }
const introFor = item => intros[introKey(item)] || intros[showKey(item.title)] || intros[`item:${item.id}`]
let progressTimer
const saveProgress = (st = me()) => {
  st.dirty = true
  clearTimeout(progressTimer)
  progressTimer = setTimeout(() => {
    for (const s of stores.values()) if (s.dirty) { s.dirty = false; writeProfileFile(s.id, 'progress', s.progress) }
    // keep online items that someone has progress in, so "Continue" survives a restart
    const all = allStores()
    fs.writeFileSync(REMOTE, JSON.stringify([...remote.values()].filter(i => all.some(s => s.progress[i.id]) && !inLibrary(i.id))))
  }, 500)
}
const saveFolders = () => fs.writeFileSync(FOLDERS, JSON.stringify(folders, null, 2))
const REMOTE = path.join(DATA, 'remote.json')
const remote = new Map(readJson(REMOTE, []).map(i => [i.id, i])) // online items you've opened but not saved
const find = id => catalog.find(i => i.id === id) || remote.get(id)
const inLibrary = id => catalog.some(i => i.id === id)
const remoteId = (src, rid) => `r.${src}.${Buffer.from(String(rid)).toString('base64url')}`

// Look up an item, fetching it from its online source the first time
async function getItem (id) {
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
async function loadItem (req, res, html = true) {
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
const newId = () => crypto.randomBytes(6).toString('hex')
const TYPES = ['video', 'audio', 'book', 'other']

// Item shapes:
//   torrent: { origin:'torrent', source }           source = magnet / .torrent URL / local .torrent path
//   folder:  { origin:'folder', dir, files[], key }  files relative to dir; your files are never deleted
//   upload:  { origin:'upload', dir, files[] }       stored in data/uploads/<id>
function addItem (fields) {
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
const healthOf = i => i.origin === 'torrent' ? swarm.get(hashOf(i)) : null
const keyCache = new Map()
const rawName = i => i.name || i.title
const vKey = i => { const n = rawName(i); let k = keyCache.get(n); if (k === undefined) { k = swarm.versionKey(n); keyCache.set(n, k); if (keyCache.size > 20000) keyCache.clear() } return k }
const sameKind = (a, b) => a.type === b.type || a.type === 'auto' || b.type === 'auto'
// torrent items grouped by release: key -> [items]
function versionGroups () {
  const g = new Map()
  for (const i of catalog) {
    if (i.origin !== 'torrent') continue
    const k = vKey(i); if (!k) continue
    if (!g.has(k)) g.set(k, [])
    g.get(k).push(i)
  }
  return g
}
const versionsOf = (item, groups = versionGroups()) => {
  if (item.origin !== 'torrent') return []
  const vs = (groups.get(vKey(item)) || []).filter(o => sameKind(o, item))
  return vs.length > 1 ? vs : []
}
function bestOf (item, groups) {
  const vs = versionsOf(item, groups)
  if (!vs.length) return item
  const b = swarm.pickBest(vs.map(v => { const h = healthOf(v); return { id: v.id, seeds: h && (h.ok || h.seeds) ? h.seeds : null, res: swarm.qualityOf(rawName(v)).res } }))
  return (b && vs.find(v => v.id === b.id)) || item
}
const started = id => allStores().some(st => st.progress[id])
// The library as shown: slower duplicate versions left out (unless someone has started one)
function shown () {
  const groups = versionGroups()
  return catalog.filter(i => (i.origin !== 'torrent' || started(i.id) || bestOf(i, groups) === i) && allowed(i))
}
// Go to the faster version instead, when it's clearly faster and this one isn't started
function fasterVersion (item, req) {
  if (item.origin !== 'torrent' || req.query.keep || started(item.id)) return null
  const b = bestOf(item)
  if (b === item) return null
  const mine = healthOf(item)?.seeds || 0
  return healthOf(b)?.seeds >= Math.max(mine * 1.5, mine + 3) ? b : null
}
function healthChip (item) {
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
async function checkHealth (items = catalog, force = false) {
  const torrents = items.filter(i => i.origin === 'torrent')
  if (!torrents.length) return
  await resolveTorrentFiles(torrents)
  await swarm.refresh(torrents.map(i => ({ hash: hashOf(i), trackers: swarm.trackersOf(i.source, i.trackers || []) })), { force })
}
setTimeout(() => checkHealth().catch(() => {}), 15_000).unref()
setInterval(() => checkHealth().catch(() => {}), 30 * 60_000).unref()

// ------------------------------------------------------------------ file kinds
const MIME = {
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mkv: 'video/webm', ogv: 'video/ogg', mov: 'video/mp4', avi: 'video/x-msvideo', wmv: 'video/x-ms-wmv', flv: 'video/x-flv', mpg: 'video/mpeg', mpeg: 'video/mpeg', m2ts: 'video/mp2t', mts: 'video/mp2t', vob: 'video/mpeg', '3gp': 'video/3gpp', divx: 'video/x-msvideo',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', m4b: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', wav: 'audio/wav',
  pdf: 'application/pdf', epub: 'application/epub+zip', txt: 'text/plain; charset=utf-8',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  srt: 'text/plain; charset=utf-8', vtt: 'text/vtt'
}
const ext = name => path.extname(name).slice(1).toLowerCase()
function kind (name) {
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
const isMedia = name => ['video', 'audio', 'pdf', 'epub', 'text'].includes(kind(name))

// Pick an item type from what's inside it (the kind with the most bytes wins)
function guessType (files) {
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
const client = CLOUD
  ? { on () {}, add () { throw new Error('Torrents don’t work on the web version of Stream') }, destroy (cb) { cb?.() }, downloadSpeed: 0, uploadSpeed: 0, torrents: [] }
  : new (await import('webtorrent')).default({ maxConns: 100 })
client.on('error', err => console.error('torrent client:', err.message))
const active = new Map() // item id -> Promise<torrent>
const loaded = new Map() // item id -> torrent, once metadata is in

function getTorrent (item, timeoutMs = 90_000) {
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

async function stopTorrent (id, clearCache) {
  const p = active.get(id)
  active.delete(id)
  loaded.delete(id)
  if (p) {
    try { const t = await p; await new Promise(r => t.destroy({ destroyStore: false }, r)) } catch {}
  }
  if (clearCache) fs.rmSync(path.join(CACHE, id), { recursive: true, force: true })
}

// One interface for torrent files and files on disk
async function getFiles (item) {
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
function setFiles (item, files, renamed = {}) {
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
const COVER_RE = /^(cover|folder|front|poster|album)\.(jpe?g|png|webp)$/i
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
function scanFolder (root) {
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
const validSource = s => isMagnet(s) || /^https?:\/\/\S+$/i.test(s)
const infoHash = s => (/urn:btih:([a-z0-9]{32,40})/i.exec(s)?.[1] || '').toLowerCase()
const knownSources = () => new Set(catalog.filter(i => i.origin === 'torrent').map(i => infoHash(i.source) || i.source))
const magnetName = s => { try { return new URLSearchParams(s.slice(s.indexOf('?') + 1)).get('dn') || '' } catch { return '' } }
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
async function importFromUrl (url, { type = 'auto', follow = 0 } = {}) {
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

// ------------------------------------------------------------------ html
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const fmtBytes = n => { const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (n >= 1024 && i < 4) { n /= 1024; i++ } return `${n.toFixed(i ? 1 : 0)} ${u[i]}` }
const fmtTime = s => { s = Math.floor(s || 0); const h = Math.floor(s / 3600); const m = Math.floor(s / 60) % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0') }
const cap = s => s[0].toUpperCase() + s.slice(1)
// Which picture to show: your own cover.jpg first, then a found poster (which also replaces the
// Archive's title-card frames), then whatever the source gave us.
const coverUrl = i => {
  if (i.coverFile) return `/cover/${i.id}`
  // A whole series: its show poster (TVmaze), else one of its parts' covers
  if (i.series) {
    const known = art.cachedPoster('series', i.series.key)
    if (known) return known
    return known === '' ? i.poster || '' : `/poster/series/${encodeURIComponent(i.series.key)}?name=${encodeURIComponent(i.series.name)}${i.poster ? '&fb=' + encodeURIComponent(i.poster) : ''}`
  }
  const found = art.get(i.id)?.poster
  const frameOnly = i.type === 'video' && /^ia-/.test(i.src || '') // the Archive's picture is a frame from the film
  if (found && (!i.poster || frameOnly)) return found
  // No poster yet, or only a frame: the real poster for the IMDb match, looked up when first shown
  if (!found && (!i.poster || frameOnly)) {
    const r = ratingFor(i)
    if (r) {
      const known = art.cachedPoster('title', r.id)
      if (known) return known
      if (known === undefined) return `/poster/title/${r.id}?${/series|mini/i.test(r.type) ? 'tv=1&' : ''}${i.poster ? 'fb=' + encodeURIComponent(i.poster) : ''}`
    }
  }
  return i.poster || found || ''
}
const backdropUrl = i => art.get(i.id)?.backdrop || coverUrl(i)
const originLabel = { torrent: 'Torrent', folder: 'Your files', upload: 'Uploaded', remote: 'Online' }
const originName = i => (i.origin === 'remote' ? SOURCE[i.src]?.name || 'Online' : originLabel[i.origin])
const TYPE_LABEL = { video: 'Movies & TV', audio: 'Music', book: 'Books', other: 'Other', auto: 'Not opened yet' }
const SOURCE_TYPE = { librivox: 'Audiobook', podcasts: 'Podcast', radio: 'Radio' }
const typeLabel = i => SOURCE_TYPE[i.src] || TYPE_LABEL[i.type]
const hue = s => [...String(s)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % 360

const ICON = {
  people: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M2.5 20c.6-3.6 3.2-5.5 6.5-5.5s5.9 1.9 6.5 5.5M16 4.8a3.5 3.5 0 0 1 0 6.4M18 14.8c2 .7 3.2 2.4 3.5 5.2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  cast: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 17.5a3.5 3.5 0 0 1 3.5 3.5M3 13.5a7.5 7.5 0 0 1 7.5 7.5M3 9.5A11.5 11.5 0 0 1 14.5 21" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M3 7V5.5A1.5 1.5 0 0 1 4.5 4h15A1.5 1.5 0 0 1 21 5.5v13a1.5 1.5 0 0 1-1.5 1.5H17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  phone: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="2.5" width="10" height="19" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M11 18h2" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/></svg>',
  info: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 11v6M12 7.5v.5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>',
  plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>',
  search: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="m16 16 4 4" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5 8 12l7 7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  prev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 5.5v13L9 12zM5 5.5h2v13H5z" fill="currentColor"/></svg>',
  next: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5.5v13L15 12zM17 5.5h2v13h-2z" fill="currentColor"/></svg>',
  bookmark: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4h10a1 1 0 0 1 1 1v15l-6-4-6 4V5a1 1 0 0 1 1-1z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>',
  bookmarked: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4h10a1 1 0 0 1 1 1v15l-6-4-6 4V5a1 1 0 0 1 1-1z" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>',
  pulse: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h4l2-5 4 10 2-5h6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
}

// IMDb rating for films and shows. Sources full of clips, footage and home video are left out,
// since their titles mostly match unrelated films.
const NO_IMDB = new Set(['nasa', 'commons-video', 'loc-films', 'peertube'])
const ratingFor = i => (i.type === 'video' || i.type === 'auto') && !NO_IMDB.has(i.src || String(i.id).split('.')[1]) ? imdb.lookup(i) : null
const fmtVotes = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? Math.round(n / 1000) + 'k' : String(n)

// ------------------------------------------------------------------ ranking & filters
// IMDb-style weighted score: pulls ratings with few votes towards an average,
// so a 9.0 with 40 votes doesn't outrank an 8.3 with 500k.
const PRIOR = 6.4
const PRIOR_VOTES = 3000
const score = r => r ? (r.votes * r.rating + PRIOR_VOTES * PRIOR) / (r.votes + PRIOR_VOTES) : null
const yearOf = (i, r) => Number(String(i.year || '').slice(0, 4)) || imdb.parseRelease(i.title).year || r?.year || null
// How far into an item you are, for the bar on its poster (nothing once finished)
const progressPct = i => { const p = P()[i.id]; const v = p ? filePct(p.files?.[p.idx]) : 0; return v > 0 && v < 0.95 ? v : undefined }
const watched = i => Object.values(P()[i.id]?.files || {}).some(f => filePct(f) >= 0.95)
// comparators that always put missing values last
const desc = f => (a, b) => { const x = f(a); const y = f(b); return x == null ? (y == null ? 0 : 1) : y == null ? -1 : y - x }
const asc = f => (a, b) => { const x = f(a); const y = f(b); return x == null ? (y == null ? 0 : 1) : y == null ? -1 : x - y }
const SORTS = {
  saved: ['Recently saved', desc(x => x.i.savedAt)],
  best: ['Best first', desc(x => x.s)],
  rating: ['Highest rated', desc(x => x.r?.rating)],
  popular: ['Most popular', desc(x => x.r?.votes)],
  added: ['Recently added', desc(x => x.i.added)],
  source: ['Source order', () => 0],
  newest: ['Newest', desc(x => x.y)],
  oldest: ['Oldest', asc(x => x.y)],
  title: ['A–Z', (a, b) => a.i.title.localeCompare(b.i.title)]
}

// Rank and filter a list. Options come from the query string; `rated` says whether IMDb filters apply.
function rankItems (raw, query, { sorts, defaultSort, toItem = x => x, rated = true, dedupe = false, library = false, ratedOnly = false }) {
  let list = raw.map((x, n) => { const i = toItem(x); const r = rated ? ratingFor(i) : null; return { x, i, r, s: score(r), y: yearOf(i, r), n } })
  list = list.filter(e => allowed(e.i, e.x))
  const anyRated = list.some(e => e.r)
  const genres = [...new Set(list.flatMap(e => e.r?.genres || []))].sort()
  const decades = [...new Set(list.map(e => e.y && Math.floor(e.y / 10) * 10).filter(Boolean))].sort((a, b) => b - a)
  const f = {
    sort: sorts.includes(query.sort) ? query.sort : defaultSort,
    min: [5, 6, 7, 8].includes(Number(query.min)) ? Number(query.min) : 0,
    genre: genres.includes(query.genre) ? query.genre : '',
    decade: decades.includes(Number(query.decade)) ? Number(query.decade) : 0,
    rated: ratedOnly || query.rated === '1',
    unwatched: query.unwatched === '1'
  }
  if (f.min) list = list.filter(e => e.r && e.r.rating >= f.min)
  if (f.genre) list = list.filter(e => e.r?.genres.includes(f.genre))
  if (f.decade) list = list.filter(e => e.y >= f.decade && e.y < f.decade + 10)
  if (f.rated) list = list.filter(e => e.r)
  if (f.unwatched) list = list.filter(e => !watched(e.i))
  list.sort((a, b) => SORTS[f.sort][1](a, b) || a.n - b.n)
  // The Archive often has several uploads of one film: keep the first of each
  if (dedupe) { const seen = new Set(); list = list.filter(e => !e.r || (seen.has(e.r.id) ? false : seen.add(e.r.id))) }
  const total = ratedOnly ? list.length : raw.length
  return { list, f, genres, decades, total, rated: anyRated, library, sorts, ratedOnly }
}

// The filter bar above a grid. Plain GET form; app.js submits it on change.
function filterBar (action, hidden, rk) {
  const { f, genres, decades, sorts, library } = rk
  const opt = (v, label, cur) => `<option value="${esc(v)}"${String(cur) === String(v) ? ' selected' : ''}>${esc(label)}</option>`
  const sel = (name, label, options) => `<label class="sel"><span>${label}</span><select name="${name}">${options}</select></label>`
  const check = (name, label, on) => `<label class="check"><input type="checkbox" name="${name}" value="1"${on ? ' checked' : ''}> ${label}</label>`
  const active = f.min || f.genre || f.decade || (f.rated && !rk.ratedOnly) || f.unwatched
  const resetUrl = action + (Object.keys(hidden).length ? '?' + new URLSearchParams(hidden) : '')
  return `<form class="filters" method="get" action="${action}">
    ${Object.entries(hidden).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('')}
    ${sel('sort', 'Sort', sorts.map(k => opt(k, SORTS[k][0], f.sort)).join(''))}
    ${rk.rated ? sel('min', 'Rating', opt(0, 'Any', f.min) + [8, 7, 6, 5].map(n => opt(n, `${n}+ ★`, f.min)).join('')) : ''}
    ${genres.length ? sel('genre', 'Genre', opt('', 'All', f.genre) + genres.map(g => opt(g, g, f.genre)).join('')) : ''}
    ${decades.length > 1 ? sel('decade', 'Decade', opt(0, 'All', f.decade) + decades.map(d => opt(d, d + 's', f.decade)).join('')) : ''}
    ${rk.rated && !rk.ratedOnly ? check('rated', 'Rated only', f.rated) : ''}
    ${library ? check('unwatched', 'Hide finished', f.unwatched) : ''}
    <button class="small apply">Apply</button>
    ${active ? `<a class="link small" href="${esc(resetUrl)}">Clear filters</a>` : ''}
    <span class="muted small count">${rk.list.length === rk.total ? `${rk.total}` : `${rk.list.length} of ${rk.total}`}</span></form>`
}
const VIDEO_SORTS_LIB = ['best', 'rating', 'popular', 'added', 'newest', 'oldest', 'title']
const OTHER_SORTS_LIB = ['added', 'newest', 'oldest', 'title']
const VIDEO_SORTS_DISC = ['best', 'rating', 'popular', 'source', 'newest', 'oldest', 'title']
const OTHER_SORTS_DISC = ['source', 'newest', 'oldest', 'title']

// Poster card. A coloured placeholder with the title is drawn when there's no cover.
function card (i, { pct, sub, square, href, drop, nope } = {}) {
  const cover = coverUrl(i)
  const art = cover
    ? `<img src="${esc(cover)}" alt="" loading="lazy">`
    : `<div class="ph" style="--h:${hue(i.title)}"><span>${esc(i.title)}</span></div>`
  const saved = onList(i.series ? 'series:' + i.series.key : i.id)
  const wl = i.live || (!i.series && String(href || '').startsWith('/series/')) ? '' : `<button type="button" class="wl-btn${saved ? ' on' : ''}" data-wl="${esc(i.series ? 'series:' + i.series.key : i.id)}" data-snap="${esc(JSON.stringify({ title: i.title, poster: i.poster || '', type: i.type, src: i.src || '', year: i.year || '' }))}" aria-pressed="${saved}" aria-label="${saved ? 'Remove from My List' : 'Save to My List'}: ${esc(i.title)}" title="${saved ? 'On My List' : 'Save to My List'}">${saved ? ICON.bookmarked : ICON.bookmark}</button>`
  const dropBtn = drop ? `<button type="button" class="drop-btn" data-drop="${esc(i.id)}" aria-label="Remove ${esc(i.title)} from Continue" title="Remove from Continue">×</button>`
    : nope ? `<button type="button" class="drop-btn" data-nope="${esc(i.id)}" aria-label="Not for me: ${esc(i.title)}" title="Not for me">×</button>` : ''
  return `<div class="card-box">${wl}${dropBtn}<a class="card${square ? ' square' : ''}" href="${href || (i.series ? seriesHref(i.series.name, i.series.key) : `/item/${i.id}`)}">
    <div class="art">${art}<span class="play-hover">${ICON.play}</span>${active.has(i.id) ? '<span class="live">LIVE</span>' : ''}${(r => r ? `<span class="rating" title="IMDb ${r.rating} · ${fmtVotes(r.votes)} votes">★ ${r.rating.toFixed(1)}</span>` : '')(ratingFor(i))}
    ${pct != null ? `<div class="bar"><i style="width:${Math.round(pct * 100)}%"></i></div>` : ''}</div>
    <div class="card-title">${esc(i.title)}</div>${sub ? `<div class="card-sub">${esc(sub)}</div>` : ''}</a></div>`
}

// Square covers only when the whole row is music/books, so rows stay even
const allSquare = items => items.every(i => i.type === 'audio' || i.type === 'book')
const row = (title, items, more, opts = () => ({})) => items.length
  ? `<section class="shelf"><div class="shelf-head"><h2>${esc(title)}</h2>${more ? `<a href="${more}">See all</a>` : ''}</div>
     <div class="rail">${items.map(i => card(i, { square: allSquare(items), ...opts(i) })).join('')}</div></section>`
  : ''

const page = (title, body, { refresh, scripts = [], bare = false, nav = '', cls = '' } = {}) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="dark"><meta name="csrf" content="${csrf}">
<meta name="theme-color" content="#0b0b0f"><link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/static/icons/favicon-32.png" sizes="32x32"><link rel="icon" href="/static/icons/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/static/icons/apple-touch-icon.png">
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"><meta name="apple-mobile-web-app-title" content="Stream">
<title>${esc(title)} · Stream</title>${refresh ? `<meta http-equiv="refresh" content="${refresh}">` : ''}
<link rel="stylesheet" href="/static/style.css"></head><body class="${cls}${kidsMode() ? ' kids' : ''}">
${bare ? '' : kidsMode() ? kidsTopbar(nav) : `<header class="topbar"><button type="button" class="app-back" aria-label="Back" hidden>${ICON.back}</button><a class="brand" href="/"><b>▶</b> Stream</a>
<nav class="links">${[['', 'Home'], ['video', 'Movies & TV'], ['audio', 'Music'], ['book', 'Books']].map(([t, l]) =>
    `<a href="/${t ? '?type=' + t : ''}"${nav === (t || 'home') ? ' class="on"' : ''}>${l}</a>`).join('')}<a href="/list"${nav === 'list' ? ' class="on"' : ''}>My List</a><a href="/collections"${nav === 'collections' ? ' class="on"' : ''}>Collections</a><a href="/discover"${nav === 'discover' ? ' class="on"' : ''}>Discover</a></nav>
<form class="find" action="/search" method="get" role="search">${ICON.search}<input name="q" placeholder="Search" aria-label="Search" autocomplete="off" spellcheck="false" aria-autocomplete="list" aria-controls="suggest" aria-expanded="false"><div id="suggest" class="suggest" role="listbox" hidden></div></form>
${CLOUD ? '' : `<a class="icon-btn${nav === 'add' ? ' on' : ''}" href="/add" title="Add">${ICON.plus}<span>Add</span></a>
<a class="icon-btn${nav === 'phone' ? ' on' : ''}" href="/phone" title="Use on your phone">${ICON.phone}<span>Phone</span></a>`}
<a class="icon-btn${nav === 'status' ? ' on' : ''}" href="/status" title="Status">${ICON.pulse}<span>Status</span></a>
${(p => `<a class="who-btn" href="/profiles" title="${profiles.length > 1 ? `Watching as ${esc(p.name)}. Switch person` : 'People'}" aria-label="${profiles.length > 1 ? `Watching as ${esc(p.name)}. Switch person` : 'People'}">${avatar(p)}</a>`)(meProfile())}
</header>`}
<main>${body}</main>${bare || kidsMode() ? '' : tabbar(nav)}<script src="/static/tv.js"></script><script src="/static/app.js"></script>${scripts.map(s => `<script src="${s}"></script>`).join('')}</body></html>`

// A child's bar: just their things, search, and their face (switching person asks a grown-up)
// Phones: the main places along the bottom, like an app; everything else under More
const TABS = [['home', '/', 'Home', 'home'], ['video', '/?type=video', 'Films & TV', 'film'], ['discover', '/discover', 'Discover', 'search'], ['list', '/list', 'My List', 'bookmark'], ['more', '/more', 'More', 'more']]
const TAB_ICON = {
  home: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 11 12 4l8 7v8.5a.5.5 0 0 1-.5.5H15v-6H9v6H4.5a.5.5 0 0 1-.5-.5z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>',
  film: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="14" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="m10 9.5 5 2.5-5 2.5z" fill="currentColor"/></svg>',
  more: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>'
}
const MORE_NAV = new Set(['audio', 'book', 'collections', 'add', 'phone', 'status', 'more', 'settings'])
const tabbar = nav => `<nav class="tabbar" aria-label="Main">${TABS.map(([k, h, l, ic]) => {
  const on = nav === k || (k === 'more' && MORE_NAV.has(nav))
  return `<a href="${h}"${on ? ' class="on" aria-current="page"' : ''}>${TAB_ICON[ic] || ICON[ic]}<span>${l}</span></a>`
}).join('')}</nav>`
const kidsTopbar = nav => `<header class="topbar"><button type="button" class="app-back" aria-label="Back" hidden>${ICON.back}</button><a class="brand" href="/"><b>▶</b> Stream <span class="kids-tag">Kids</span></a>
<nav class="links">${[['home', '/', 'Home'], ['list', '/list', 'My List'], ['discover', '/discover', 'Find more']].map(([k, h, l]) => `<a href="${h}"${nav === k ? ' class="on"' : ''}>${l}</a>`).join('')}</nav>
<form class="find" action="/search" method="get" role="search">${ICON.search}<input name="q" placeholder="Search" aria-label="Search" autocomplete="off" spellcheck="false" aria-autocomplete="list" aria-controls="suggest" aria-expanded="false"><div id="suggest" class="suggest" role="listbox" hidden></div></form>
${(p => `<a class="who-btn" href="/profiles" title="${esc(p.name)}" aria-label="Watching as ${esc(p.name)}">${avatar(p)}</a>`)(meProfile())}
</header>`

const csrf = CLOUD ? sign('csrf') : crypto.randomBytes(16).toString('hex') // one token per server run; blocks cross-site form posts
const csrfField = `<input type="hidden" name="csrf" value="${csrf}">`
const typeOptions = sel => ['auto', ...TYPES].map(t => `<option value="${t}"${t === sel ? ' selected' : ''}>${t === 'auto' ? 'Detect automatically' : cap(t)}</option>`).join('')
const errorPage = (msg, back = '/add') => page('Error', `<div class="narrow-page"><p class="error">${esc(msg)}</p><p><a href="${back}">← Back</a></p></div>`)

// ------------------------------------------------------------------ app + access control
const app = express()
app.disable('x-powered-by')
app.set('trust proxy', false)

// Only devices on this computer or your home network may connect.
const isLoopback = (ip = '') => /^(::ffff:)?127\./.test(ip) || ip === '::1'
function isPrivate (ip = '') {
  ip = ip.replace(/^::ffff:/, '')
  return ip === '::1' || /^127\./.test(ip) || /^10\./.test(ip) || /^192\.168\./.test(ip) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip) || /^169\.254\./.test(ip) || tailscale.isTailscaleIp(ip) || /^f[cd][0-9a-f]{2}:/i.test(ip) || /^fe80:/i.test(ip)
}
app.use((req, res, next) => {
  if (!CLOUD) return isPrivate(req.socket.remoteAddress) ? next() : res.status(403).end('Forbidden')
  // On the web a password is optional: set PASSWORD in the Vercel project to ask for one
  next()
})

// TVs fetch videos, subtitles and pictures through /c/<secret>/…: no login needed for those
// (a TV can't type a password), and other sites' players (the Chromecast's) are allowed to read them
const CAST_TOKEN = crypto.randomBytes(12).toString('hex')
app.use(`/c/${CAST_TOKEN}`, (req, res, next) => {
  if (!/^\/(stream|hls|subs|gensubs|art)\//.test(req.path)) return res.sendStatus(404)
  req.cast = true
  res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Range, Content-Type', 'Access-Control-Expose-Headers': 'Content-Length, Content-Range',
    'transferMode.dlna.org': 'Streaming', 'contentFeatures.dlna.org': 'DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000' })
  if (req.method === 'OPTIONS') return res.sendStatus(204)
  req.originalUrl = req.url // without the /c/<secret> part
  app.handle(req, res, next)
})

app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': `default-src 'self'; img-src 'self' https: http: data: blob:; media-src 'self' blob:${CLOUD ? ' https:' : ''}; style-src 'self' 'unsafe-inline'; frame-src 'self' blob:; object-src 'none'; frame-ancestors 'self'; form-action 'self'`,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  })
  next()
})
// Pages, scripts and data are sent compressed (much faster on a phone); video and pictures aren't affected
app.use(compression())
app.use('/static', express.static(path.join(ROOT, 'public')))

// Installing Stream as an app on a phone or computer ("Add to Home Screen")
app.get('/manifest.webmanifest', (req, res) => {
  res.type('application/manifest+json').send(JSON.stringify({
    name: 'Stream',
    short_name: 'Stream',
    description: 'Your movies, shows, music and books',
    id: '/',
    start_url: '/?from=app',
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    background_color: '#0b0b0f',
    theme_color: '#0b0b0f',
    icons: [
      { src: '/static/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/static/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/static/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
    ],
    shortcuts: [
      { name: 'Continue watching', url: '/?from=app', icons: [{ src: '/static/icons/icon-192.png', sizes: '192x192' }] },
      { name: 'My List', url: '/list', icons: [{ src: '/static/icons/icon-192.png', sizes: '192x192' }] },
      { name: 'Search', url: '/search', icons: [{ src: '/static/icons/icon-192.png', sizes: '192x192' }] },
      { name: 'Discover', url: '/discover', icons: [{ src: '/static/icons/icon-192.png', sizes: '192x192' }] }
    ]
  }))
})
// Only used over https (Tailscale) or on this computer: lets the app install fully and shows
// a friendly page when the computer running Stream is off
app.get('/sw.js', (req, res) => res.set({ 'Content-Type': 'text/javascript', 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' }).sendFile(path.join(ROOT, 'public/sw.js')))
app.get('/offline', (req, res) => res.send(page('Offline', `<div class="empty-hero"><h1>Can’t reach Stream</h1>
  <p>The computer Stream runs on seems to be off, asleep, or on another network.</p>
  <div class="btns" style="justify-content:center"><a class="btn primary" href="/">Try again</a></div></div>`, { nav: '' })))
app.use(express.urlencoded({ extended: false, limit: '512kb' }))

// Password for other devices (set on the Phone page, or PASSWORD=...). This computer itself never needs it.
// Logins are remembered (as hashes in data/sessions.json) until you log out or change the password.
const SESSIONS = path.join(DATA, 'sessions.json')
const tokenHash = t => crypto.createHash('sha256').update(String(t)).digest('hex')
const sessions = new Set((() => { try { return JSON.parse(fs.readFileSync(SESSIONS, 'utf8')) } catch { return [] } })())
const saveSessions = () => fs.writeFileSync(SESSIONS, JSON.stringify([...sessions]))
const INTERNAL = crypto.randomBytes(24).toString('hex') // lets the subtitle maker (ffmpeg) read streams
// "On this computer": a direct connection from this machine. Requests passed on by a proxy
// running here (like Tailscale's HTTPS) come from other devices, so they don't count.
const fromHere = req => !CLOUD && isLoopback(req.socket.remoteAddress) && !req.headers['x-forwarded-for'] && !req.headers['tailscale-user-login'] && !req.headers['x-forwarded-proto']
const internal = req => fromHere(req) && typeof req.headers['x-internal'] === 'string' && sameSecret(req.headers['x-internal'], INTERNAL)
const loginFails = new Map()
const cookie = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(p => p.length === 2))
const sameSecret = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(), crypto.createHash('sha256').update(b).digest())

app.get('/login', (req, res) => !hasPassword() ? res.redirect('/') : res.send(page('Log in', `<div class="login"><div class="brand big"><b>▶</b> Stream</div>
  <form method="post" action="/login" class="panel"><label>Password<input type="password" name="password" autofocus></label><button class="primary wide">Log in</button></form></div>`, { bare: true, cls: 'center' })))
const signedLogin = t => { if (!CLOUD || !t) return false; const [tok, sig] = String(t).split('.'); return !!sig && sig === sign('login:' + tok) }
app.post('/login', (req, res) => {
  const ip = req.socket.remoteAddress
  const fails = (loginFails.get(ip) || []).filter(t => Date.now() - t < 5 * 60_000)
  if (fails.length >= 5) return res.status(429).send(errorPage('Too many tries. Wait 5 minutes.', '/login'))
  if (!hasPassword() || !checkPassword(String(req.body.password || ''))) {
    loginFails.set(ip, [...fails, Date.now()])
    return res.status(401).send(errorPage('Wrong password.', '/login'))
  }
  let token = crypto.randomBytes(24).toString('hex')
  if (CLOUD) token = `${token}.${sign('login:' + token)}` // every copy of the web version can check it
  else { sessions.add(tokenHash(token)); saveSessions() }
  res.set('Set-Cookie', `ts_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000${CLOUD ? '; Secure' : ''}`).redirect('/')
})
app.use((req, res, next) => {
  if (!hasPassword() || fromHere(req) || sessions.has(tokenHash(cookie(req).ts_session)) || signedLogin(cookie(req).ts_session) || internal(req) || req.cast) return next()
  if (req.method === 'GET' && req.accepts('html')) return res.redirect('/login')
  res.status(401).end()
})
app.use('/vendor/hls.min.js', (req, res) => res.sendFile(path.join(ROOT, 'node_modules/hls.js/dist/hls.light.min.js')))
app.use('/vendor/epub.min.js', (req, res) => res.sendFile(path.join(ROOT, 'node_modules/epubjs/dist/epub.min.js')))
app.use('/vendor/jszip.min.js', (req, res) => res.sendFile(path.join(ROOT, 'node_modules/jszip/dist/jszip.min.js')))

const checkCsrf = (req, res, next) => (req.body?.csrf === csrf ? next() : res.status(403).send(page('Error', '<p>Form expired. Go back and reload the page.</p>')))

app.post('/logout', checkCsrf, (req, res) => {
  sessions.delete(tokenHash(cookie(req).ts_session))
  saveSessions()
  res.set('Set-Cookie', 'ts_session=; Max-Age=0; Path=/').redirect('/login')
})

// ------------------------------------------------------------------ profiles
// Each device remembers who's using it (cookie "sp"). With more than one person and no choice
// yet, pages ask "Who's watching?" first.
const profileCookie = req => profileById(cookie(req).sp)
const setProfileCookie = (res, id) => res.append('Set-Cookie', `sp=${id}; SameSite=Lax; Path=/; Max-Age=31536000`)
app.use((req, res, next) => {
  req.profile = (profileCookie(req) || profiles[0]).id
  who.run(req.profile, next)
})
// Body parsers finish outside the request's profile; this puts it back
function inProfile (req, res, next) { who.run(req.profile, next) }
const wantsPage = req => req.method === 'GET' && /text\/html/.test(req.headers.accept || '')
app.use((req, res, next) => {
  if (profiles.length < 2 || profileCookie(req) || !wantsPage(req) || /^\/(profiles|login|offline)\b/.test(req.path)) return next()
  res.redirect(`/profiles?next=${encodeURIComponent(req.originalUrl)}`)
})
const safeNext = n => (typeof n === 'string' && /^\/(?![\/\\])/.test(n) && !/^\/profiles\b/.test(n) ? n : '/')

// ------------------------------------------------------------------ kids mode
// A child's profile can watch, save to My List and carry on where they were. Everything else
// (adding or removing things, settings, switching person) asks for a grown-up first: a sum most
// small children can't do. Not a lock, just a speed bump. A right answer counts for 15 minutes.
const grownUp = req => { const [until, sig] = String(cookie(req).gu || '').split('.'); return !!sig && sig === sign('gu:' + until) && Number(until) > Date.now() }
const sumSig = (a, b, t) => sign(`sum:${a}x${b}@${t}`).slice(0, 16)
function askGrownUp (req, why, next = req.originalUrl) {
  const a = 6 + crypto.randomInt(14); const b = 3 + crypto.randomInt(7); const t = Date.now()
  return page('Ask a grown-up', `<div class="grownup"><div class="grownup-face" aria-hidden="true">🙋</div>
    <h1>Ask a grown-up</h1><p class="muted">${esc(why)}. A grown-up can answer this to carry on.</p>
    <form method="post" action="/grownup" class="panel grownup-form">${csrfField}<input type="hidden" name="next" value="${esc(next.startsWith('/') && !next.startsWith('//') ? next : '/')}">
      <input type="hidden" name="q" value="${a}.${b}.${t}.${sumSig(a, b, t)}">
      <label>What is ${a} × ${b}?<input name="answer" inputmode="numeric" autocomplete="off" autofocus required></label>
      <button class="primary wide">Carry on</button></form>
    <p><a class="btn ghost" href="/">Back to ${esc(meProfile().name)}’s Home</a></p></div>`, { cls: 'kids-gate' })
}
const gateTries = new Map()
app.post('/grownup', checkCsrf, (req, res) => {
  const ip = req.socket.remoteAddress
  const tries = (gateTries.get(ip) || []).filter(t => Date.now() - t < 60_000)
  const [a, b, t, sig] = String(req.body.q || '').split('.')
  const next = String(req.body.next || '/')
  const ok = tries.length < 5 && sig && sumSig(a, b, t) === sig && Date.now() - Number(t) < 10 * 60_000 && Number(req.body.answer) === Number(a) * Number(b)
  if (!ok) { gateTries.set(ip, [...tries, Date.now()]); return res.status(403).send(askGrownUp(req, tries.length >= 4 ? 'Too many tries. Wait a minute' : 'That’s not right', next)) }
  const until = Date.now() + 15 * 60_000
  const tok = `${until}.${sign('gu:' + until)}`
  res.append('Set-Cookie', `gu=${tok}; HttpOnly; SameSite=Lax; Path=/; Max-Age=900`)
  res.redirect(/^\/(?![\/\\])/.test(next) ? next : '/')
})
// Daily limit (any person can have one, it's on the person form): time watched today, from stats.
// A grown-up can add half an hour at a time.
const extraTime = new Map() // profile id -> { day, secs }
const todaySecs = pid => Object.values(watchLog.load(pid).days[watchLog.dayKey()] || {}).reduce((a, b) => a + b, 0)
const allowance = p => { const e = extraTime.get(p.id); return p.limit * 60 + (e?.day === watchLog.dayKey() ? e.secs : 0) }
const timeUp = (p = meProfile()) => !!p.limit && todaySecs(p.id) >= allowance(p)
const timeUpPage = req => page('That’s all for today', `<div class="grownup timeup-page"><div class="grownup-face" aria-hidden="true">🌙</div>
  <h1>That’s all for today</h1><p class="muted">${esc(meProfile().name)} has watched ${fmtDur(todaySecs(meProfile().id))} today. See you tomorrow!</p>
  <div class="btns" style="justify-content:center"><a class="btn primary" href="/">Home</a><a class="btn ghost" href="/kids/more?next=${encodeURIComponent(req.originalUrl)}">A grown-up can allow 30 more minutes</a></div></div>`, { cls: 'kids-gate' })
// Things only the version on your computer can do
app.use((req, res, next) => {
  if (!CLOUD || !/^\/(add|bulk|import|folders|upload|phone|api\/cast)\b/.test(req.path)) return next()
  res.status(404).send(page('Not on the web', `<div class="grownup"><div class="grownup-face" aria-hidden="true">💻</div><h1>Only on your computer</h1>
    <p class="muted">The web version of Stream plays the free online libraries. Adding torrents and your own files, and casting to the TV, work in Stream on your computer.</p>
    <p><a class="btn primary" href="/discover">Discover free films</a></p></div>`))
})
// What a child can do on their own
const KIDS_GET_BLOCK = /^\/(add|status|settings|tidy|phone|profiles|kids\/more)\b/
const KIDS_POST_OK = /^\/(api\/(progress|continue|watchlist|foryou\/nope|cast\/|intro|party\/)|item\/[^/]+\/continue$|series\/[^/]+\/follow$|grownup$|logout$)/
app.use((req, res, next) => {
  if (!kidsMode() || grownUp(req) || req.cast || internal(req)) return next()
  if (req.method === 'GET' && !KIDS_GET_BLOCK.test(req.path)) return next()
  if (req.method === 'POST' && KIDS_POST_OK.test(req.path)) return next()
  const why = /^\/profiles/.test(req.path) ? 'Switching person needs a grown-up' : 'Only grown-ups can do that'
  if (req.method === 'GET' && wantsPage(req)) return res.status(403).send(askGrownUp(req, why, req.originalUrl))
  if (req.method === 'POST' && /^\/profiles/.test(req.path)) return res.status(403).send(askGrownUp(req, why, '/profiles'))
  if (req.method === 'POST' && /^\/item\/([^/]+)\//.test(req.path)) return res.status(403).send(askGrownUp(req, why, req.path.split('/').slice(0, 3).join('/')))
  res.status(403).send(req.accepts('html') ? askGrownUp(req, why, '/') : '')
})
app.use((req, res, next) => {
  if (!/^\/item\/[^/]+\/(view|play|start)\b/.test(req.path) || !timeUp()) return next()
  res.send(timeUpPage(req))
})
app.get('/kids/more', (req, res) => {
  const p = meProfile()
  if (!p.limit || (kidsMode() && !grownUp(req))) return res.redirect('/')
  const day = watchLog.dayKey()
  // 30 minutes more from now (or from the limit, if they're not over it yet)
  const base = Math.max(todaySecs(p.id), allowance(p))
  extraTime.set(p.id, { day, secs: base + 30 * 60 - p.limit * 60 })
  res.redirect(safeNext(String(req.query.next || '/')).replace(/^\/kids\/more.*/, '/'))
})
const avatar = (p, big) => `<span class="avatar${big ? ' big' : ''}" style="--c:${COLORS[p.color % COLORS.length]}" aria-hidden="true">${esc([...p.name.trim()][0] || '?').toUpperCase()}</span>`
function cleanName (v, except) {
  const name = String(v || '').replace(/\s+/g, ' ').trim().slice(0, 24)
  if (!name) return { error: 'Type a name.' }
  if (profiles.some(p => p.id !== except && p.name.toLowerCase() === name.toLowerCase())) return { error: `There's already someone called ${name}.` }
  return { name }
}
const colorField = sel => `<fieldset class="colors"><legend>Colour</legend>${COLORS.map((c, i) =>
  `<label class="swatch" style="--c:${c}"><input type="radio" name="color" value="${i}"${i === sel ? ' checked' : ''}><span class="sr">Colour ${i + 1}</span></label>`).join('')}</fieldset>`

app.get('/profiles', (req, res) => {
  const next = safeNext(req.query.next)
  const edit = req.query.edit === '1'
  const cur = profileCookie(req)
  const tiles = profiles.map(p => edit
    ? `<a class="who" href="/profiles/${p.id}/edit">${avatar(p, true)}<span class="who-name">${esc(p.name)}</span><span class="muted small">Edit</span></a>`
    : `<form method="post" action="/profiles/pick">${csrfField}<input type="hidden" name="id" value="${p.id}"><input type="hidden" name="next" value="${esc(next)}">
       <button class="who${cur?.id === p.id ? ' on' : ''}">${avatar(p, true)}<span class="who-name">${esc(p.name)}</span>${p.kids ? `<span class="kids-tag">Kids · ${(p.age || 8) >= 16 ? '16+' : 'up to ' + (p.age || 8)}</span>` : ''}</button></form>`).join('')
  const add = profiles.length < MAX_PROFILES ? `<a class="who add" href="/profiles/new?next=${encodeURIComponent(next)}"><span class="avatar big add" aria-hidden="true">${ICON.plus}</span><span class="who-name">Add person</span></a>` : ''
  res.send(page('Who’s watching?', `<div class="profiles-page">
    <h1>${edit ? 'Edit people' : 'Who’s watching?'}</h1>
    <div class="who-grid">${tiles}${add}</div>
    <p class="muted small">${profiles.length < 2 && !edit ? 'Add a person to give them their own My List and Continue watching. The library is shared.' : 'Everyone has their own My List and Continue watching. The library is shared.'}</p>
    <div class="btns" style="justify-content:center">${edit ? `<a class="btn primary" href="/profiles?next=${encodeURIComponent(next)}">Done</a>` : `<a class="btn ghost" href="/profiles?edit=1&next=${encodeURIComponent(next)}">Edit people</a><a class="btn ghost" href="/stats">Stats</a>`}
    ${cur && !edit ? `<a class="btn ghost" href="${esc(next)}">Cancel</a>` : ''}</div></div>`, { bare: true, cls: 'center' }))
})
app.post('/profiles/pick', checkCsrf, (req, res) => {
  const p = profileById(String(req.body.id || ''))
  if (!p) return res.redirect('/profiles')
  setProfileCookie(res, p.id)
  res.redirect(safeNext(req.body.next))
})

const LIMITS = [0, 30, 45, 60, 90, 120, 180]
// The checkboxes and limit on the person form: kids never see adult titles
const profileFlags = body => {
  const kids = body.kids === '1'
  const limit = LIMITS.includes(Number(body.limit)) ? Number(body.limit) : 0
  const age = KID_AGES.includes(Number(body.age)) ? Number(body.age) : KIDS_AGE
  return { ...(kids ? { kids: true, age } : {}), ...(body.adult === '1' && !kids ? { adult: true } : {}), ...(limit ? { limit } : {}) }
}
const profileForm = ({ title, action, p = { name: '', color: profiles.length % COLORS.length }, error, next, del }) => page(title, `<div class="profiles-page narrow">
  <h1>${title}</h1>${error ? `<p class="error">${esc(error)}</p>` : ''}
  <form method="post" action="${action}" class="panel profile-form">${csrfField}<input type="hidden" name="next" value="${esc(next || '/')}">
    <label>Name<input name="name" value="${esc(p.name)}" maxlength="24" autocomplete="off" autofocus required></label>
    ${colorField(p.color)}
    <label class="check kids-check"><input type="checkbox" name="kids" value="1"${p.kids ? ' checked' : ''}> Kids <span class="muted small">Only films and cartoons for children, a simpler Stream, and a grown-up’s sum to add or remove things or switch person.</span></label>
    <label class="sel kids-limit"><span>Age</span><select name="age">${KID_AGES.map(a => `<option value="${a}"${(p.age || KIDS_AGE) === a ? ' selected' : ''}>${a === 16 ? '16 and over' : `Up to ${a}`}</option>`).join('')}</select>
      <span class="muted small">For Kids: only what’s rated for this age or younger. From 12, more than family films and cartoons.</span></label>
        <label class="sel kids-limit"><span>Daily limit</span><select name="limit">${LIMITS.map(m => `<option value="${m}"${(p.limit || 0) === m ? ' selected' : ''}>${m ? fmtDur(m * 60) + ' a day' : 'No limit'}</option>`).join('')}</select>
      <span class="muted small">When it’s used up, playing stops until tomorrow (a grown-up can allow more).</span></label>
    <label class="check adult-check"><input type="checkbox" name="adult" value="1"${p.adult ? ' checked' : ''}> Show adult titles <span class="muted small">Off by default. When it’s off, adult films and the Adult genre are hidden for this person. Never for Kids.</span></label>
    <div class="btns"><button class="primary">Save</button><a class="btn ghost" href="/profiles${next && next !== '/' ? `?next=${encodeURIComponent(next)}` : ''}">Cancel</a></div>
  </form>${del || ''}</div>`, { bare: true, cls: 'center' })

app.get('/profiles/new', (req, res) => {
  if (profiles.length >= MAX_PROFILES) return res.redirect('/profiles')
  res.send(profileForm({ title: 'Add a person', action: '/profiles/new', next: safeNext(req.query.next) }))
})
app.post('/profiles/new', checkCsrf, (req, res) => {
  if (profiles.length >= MAX_PROFILES) return res.redirect('/profiles')
  const color = Math.abs(parseInt(req.body.color, 10) || 0) % COLORS.length
  const { name, error } = cleanName(req.body.name)
  if (error) return res.status(400).send(profileForm({ title: 'Add a person', action: '/profiles/new', p: { name: String(req.body.name || ''), color, ...profileFlags(req.body) }, error, next: safeNext(req.body.next) }))
  let id; do id = crypto.randomBytes(4).toString('hex'); while (profileById(id) || id === 'main')
  profiles.push({ id, name, color, ...profileFlags(req.body) })
  saveProfiles()
  // the person who added them carries on as themselves; the new person picks their tile
  if (!profileCookie(req)) setProfileCookie(res, profiles[0].id)
  res.redirect(`/profiles?next=${encodeURIComponent(safeNext(req.body.next))}`)
})
app.get('/profiles/:id/edit', (req, res) => {
  const p = profileById(req.params.id)
  if (!p) return res.redirect('/profiles?edit=1')
  const del = profiles.length > 1 ? `<details class="danger-zone"><summary>Remove ${esc(p.name)}</summary>
    <form method="post" action="/profiles/${p.id}/delete" onsubmit="return confirm('Remove ${esc(p.name).replace(/'/g, '&#39;')}? Their My List and Continue watching are deleted. The library stays.')">${csrfField}
    <p class="muted small">Deletes their My List and what they've watched. Nothing in the library is touched.</p><button class="ghost danger">Remove</button></form></details>` : ''
  res.send(profileForm({ title: 'Edit person', action: `/profiles/${p.id}/edit`, p, next: '/profiles?edit=1', del }))
})
app.post('/profiles/:id/edit', checkCsrf, (req, res) => {
  const p = profileById(req.params.id)
  if (!p) return res.redirect('/profiles?edit=1')
  const color = Math.abs(parseInt(req.body.color, 10) || 0) % COLORS.length
  const { name, error } = cleanName(req.body.name, p.id)
  if (error) return res.status(400).send(profileForm({ title: 'Edit person', action: `/profiles/${p.id}/edit`, p: { name: String(req.body.name || ''), color, ...profileFlags(req.body) }, error, next: '/profiles?edit=1' }))
  for (const k of ['kids', 'adult', 'limit', 'age']) delete p[k]
  Object.assign(p, { name, color }, profileFlags(req.body))
  recCache.delete(p.id)
  saveProfiles()
  res.redirect('/profiles?edit=1')
})
app.post('/profiles/:id/delete', checkCsrf, (req, res) => {
  const p = profileById(req.params.id)
  if (!p || profiles.length < 2) return res.redirect('/profiles?edit=1')
  profiles = profiles.filter(x => x !== p)
  saveProfiles()
  stores.delete(p.id)
  watchLog.forget(p.id)
  if (p.id === 'main') { writeProfileFile('main', 'progress', {}); writeProfileFile('main', 'watchlist', []); fs.rmSync(profileFile('main', 'history'), { force: true }) } else fs.rmSync(path.join(DATA, 'profiles', p.id), { recursive: true, force: true })
  res.redirect('/profiles?edit=1')
})

// ------------------------------------------------------------------ library
const filePct = p => (p && p.dur ? Math.min(p.pos / p.dur, 1) : p?.pct ?? 0)
// File paths without waiting on a torrent (its list is remembered from the last time it loaded)
function knownPaths (item) {
  if (item.origin === 'torrent') return loaded.get(item.id)?.files.map(f => f.path) || item.paths || null
  if (item.origin === 'remote') return item.files.map(f => f.name)
  return item.files
}

// The videos of an item in watching order: season, episode, then name
// Files inside one download: their numbers can only be episodes, so looser names count ("Show - 005", "Part 3")
const epOf = p => parseEp(p, { loose: true })
const videoRows = paths => paths.map((p, idx) => ({ path: p, idx, ep: epOf(p) })).filter(r => kind(r.path) === 'video').sort(epCompare)

// Another download of the same show with the following episode ("Show S01E03" after "Show S01E02")
function nextItemEp (item) {
  const key = showKey(item.title)
  const cur = parseEp(item.title.replace(/ /g, '.'))
  if (!key || !cur) return null
  let best = null
  for (const o of catalog) {
    if (o === item || showKey(o.title) !== key) continue
    const e = parseEp(o.title.replace(/ /g, '.'))
    if (!e || epCompare({ ep: e, path: '' }, { ep: cur, path: '' }) <= 0) continue
    if (Object.values(P()[o.id]?.files || {}).some(f => filePct(f) >= 0.95)) continue
    if (!best || epCompare({ ep: e, path: '' }, { ep: best.ep, path: '' }) < 0) best = { item: o, ep: e }
  }
  if (!best) return null
  const rows = videoRows(knownPaths(best.item) || [])
  return { item: best.item, idx: rows[0]?.idx ?? null, ep: best.ep, name: rows[0] ? niceName(rows[0].path) : best.item.title }
}

// After the file at idx: the next video in this item, else the next episode in another download
function episodeAfter (item, idx, paths = knownPaths(item)) {
  const rows = paths ? videoRows(paths) : []
  const at = rows.findIndex(r => r.idx === idx)
  if (at >= 0 && rows[at + 1]) { const r = rows[at + 1]; return { item, idx: r.idx, ep: r.ep, name: niceName(r.path) } }
  if (at >= 0 && at === rows.length - 1) return nextItemEp(item)
  return null
}

// What "Continue" shows: things half-watched, and the next episode of shows you finished an episode of
function continueItems () {
  const out = []
  for (const [id, p] of Object.entries(P())) {
    if (p.hidden) continue // taken off Continue; comes back when you watch it again
    const item = find(id); const f = p.files?.[p.idx]
    if (!item || !f || !allowed(item)) continue
    const paths = knownPaths(item)
    if (filePct(f) < 0.95) {
      const ep = paths && kind(paths[p.idx] || '') === 'video' && videoRows(paths).length > 1 ? epOf(paths[p.idx]) : null
      out.push({ item, p, f, idx: p.idx, ep })
      continue
    }
    const next = episodeAfter(item, p.idx, paths)
    if (!next || next.idx == null) continue
    const nf = P()[next.item.id]?.files?.[next.idx]
    if (filePct(nf) >= 0.95) continue
    out.push({ item: next.item, p, f: nf || {}, idx: next.idx, ep: next.ep, name: next.name, next: true })
  }
  // One entry per item, and one per series (the episode you watched last), most recent first
  const seen = new Set()
  const once = k => !seen.has(k) && seen.add(k)
  return out.sort((a, b) => b.p.at - a.p.at).filter(c => { const sk = memberOf(c.item)?.key || seriesOf(c.item.title)?.key; return once(c.item.id) && (!sk || once('s:' + sk)) })
}
const contLabel = c => c.ep ? epLabel(c.ep) : c.next ? 'Next episode' : ''

// "IMDb ★ 7.8 · 1968 · Horror · Thriller" (or "Music · Your files" when there's no rating), plus time left when resuming
function heroFacts (item, cont) {
  const r = ratingFor(item)
  const left = [cont ? contLabel(cont) : '', cont?.next ? '' : cont?.f?.dur ? `${fmtTime(Math.max(0, cont.f.dur - cont.f.pos))} left` : ''].filter(Boolean).join(' · ')
  const bits = r ? [(item.year || '').slice(0, 4) || r.year, ...r.genres.slice(0, 2)] : [typeLabel(item), originName(item)]
  return `<div class="facts">${r ? `<span class="chip imdb"><b>IMDb</b> ★ ${r.rating.toFixed(1)}</span>` : ''}<span>${[left, ...bits].filter(Boolean).map(b => esc(String(b))).join(' · ')}</span></div>`
}

// Home rows, leaving out a row whose posters are all in a row above it (a small library would
// otherwise show the same few things under "Recently added" and "Movies & TV")
function rowsOnce (list) {
  const shownIds = new Set()
  return list.map(([title, items, more, opts]) => {
    if (!items.length || items.every(i => shownIds.has(i.id))) return ''
    items.forEach(i => shownIds.add(i.id))
    return row(title, items, more, opts)
  }).join('')
}
app.get('/', (req, res) => {
  const q = (req.query.q || '').toString().trim()
  const type = TYPES.includes(req.query.type) ? req.query.type : ''
  if (q) return res.redirect(`/search?q=${encodeURIComponent(q)}${type ? '&type=' + type : ''}`)

  if (!catalog.length && me().watchlist.length && !q && !type) {
    return res.send(page('Home', `<div class="rows" style="padding-top:24px">${row('My List', listItems(), '/list')}</div>
      <div class="empty-hero small"><p class="muted">Your library is empty. Saved online titles stream straight from their source.</p><div class="btns" style="justify-content:center">${CLOUD ? '' : `<a class="btn" href="/add">${ICON.plus} Add your own</a>`}</div></div>`, { nav: 'home' }))
  }
  if (!catalog.length) {
    return res.send(page('Home', `<div class="empty-hero"><h1>${CLOUD ? 'Welcome to Stream' : 'Your library is empty'}</h1>
      <p>${CLOUD ? 'Free films, TV, music and books from open online libraries. Find something in Discover and press “Add to library” to keep it here.' : 'Add a folder of your own music, videos or books, or import torrents from a page or feed.'}</p>
      <div class="btns" style="justify-content:center"><a class="btn primary" href="/discover">${ICON.search} Discover free movies, music &amp; books</a>${CLOUD ? '' : `<a class="btn" href="/add">${ICON.plus} Add your own</a>`}</div></div>`, { nav: 'home' }))
  }

  // Search results or one category: a grid
  if (q || type) {
    const needle = q.toLowerCase()
    const matches = shown().filter(i => (!type || i.type === type) && (!needle || (i.title + ' ' + i.description).toLowerCase().includes(needle)))
    const videoish = type === 'video' || (!type && matches.some(i => i.type === 'video' || i.type === 'auto'))
    const rk = rankItems(matches, req.query, { sorts: videoish ? VIDEO_SORTS_LIB : OTHER_SORTS_LIB, defaultSort: videoish ? 'best' : 'added', rated: videoish, library: true })
    // Seasons and episodes of one series are one card (unless sorting by when they were added)
    const items = rk.f.sort === 'added' ? rk.list.map(e => e.i) : foldSeries(rk.list.map(e => e.i))
    const hidden = Object.fromEntries([['type', type], ['q', q]].filter(([, v]) => v))
    const heading = q ? `Results for “${esc(q)}”` : esc(TYPE_LABEL[type])
    return res.send(page(q ? 'Search' : TYPE_LABEL[type], `<div class="browse"><h1>${heading}</h1>${type === 'video' && !q ? genreChips(null) : ''}<p class="muted">${matches.length} item${matches.length === 1 ? '' : 's'} in your library${q ? ` · <a class="link" href="/discover?q=${encodeURIComponent(q)}">Search online sources too →</a>` : ''}</p>
      ${matches.length > 1 ? filterBar('/', hidden, rk) : ''}
      ${items.length ? `<div class="grid">${items.slice(0, 1000).map(i => card(i, { square: allSquare(items), ...seriesCardOpts(i) })).join('')}</div>` : `<p class="empty">${matches.length ? 'Nothing matches these filters.' : 'Nothing here yet.'}</p>`}
      ${items.length > 1000 ? '<p class="muted">Showing the first 1000. Search or filter to narrow it down.</p>' : ''}</div>`, { nav: type || '' }))
  }

  // Home: hero + rows
  const cont = continueItems()
  const lib = shown()
  const recent = [...lib].sort((a, b) => b.added - a.added)
  const best = rankItems(lib.filter(i => i.type === 'video' || i.type === 'auto'), {}, { sorts: ['best'], defaultSort: 'best' }).list.filter(e => e.r && !watched(e.i))
  const heroPick = cont.find(c => coverUrl(c.item))?.item || best.find(e => coverUrl(e.i) && e.r.rating >= 7)?.i || recent.find(coverUrl) || cont[0]?.item || recent[0]
  const heroCont = cont.find(c => c.item === heroPick)
  const cover = coverUrl(heroPick)
  const heroBg = backdropUrl(heroPick)
  const heroPlot = heroPick.description || art.get(heroPick.id)?.description || ''
  const hero = `<section class="hero" style="--h:${hue(heroPick.title)}">
    ${heroBg ? `<div class="hero-bg${heroBg !== cover ? ' wide' : ''}" style="background-image:url('${esc(heroBg)}')"></div>` : '<div class="hero-bg ph-bg"></div>'}
    <div class="hero-body">${cover ? `<img class="hero-poster" src="${esc(cover)}" alt="">` : ''}
      <div><p class="kicker">${heroCont?.next ? 'Up next' : heroCont ? 'Continue' : ratingFor(heroPick)?.rating >= 7 ? 'Top rated in your library' : 'Recently added'}</p><h1>${esc(heroPick.title)}</h1>
      ${heroFacts(heroPick, heroCont)}
      ${heroPlot ? `<p class="desc">${esc(heroPlot)}</p>` : ''}
      <div class="btns"><a class="btn primary" href="${heroCont ? `/item/${heroPick.id}/view/${heroCont.idx}` : `/item/${heroPick.id}/start`}">${ICON.play} ${heroCont?.next ? `Play ${contLabel(heroCont) || 'next'}` : heroCont ? 'Resume' : 'Play'}</a>
      <a class="btn" href="/item/${heroPick.id}">${ICON.info} More info</a>${heroCont ? `<button type="button" class="btn hero-drop" data-drop="${esc(heroPick.id)}" data-reload title="Remove from Continue" aria-label="Remove ${esc(heroPick.title)} from Continue">×</button>` : ''}</div></div></div></section>`

  const byType = t => recent.filter(i => i.type === t).slice(0, 30)
  const contSub = c => {
    const f = c.f
    const left = c.next ? 'up next' : f.dur ? `${fmtTime(f.dur - f.pos)} left` : f.pct ? `${Math.round(f.pct * 100)}% read` : ''
    return [contLabel(c), left].filter(Boolean).join(' · ')
  }
  const pending = recent.filter(i => i.type === 'auto').slice(0, 30)
  const topRated = best.filter(e => e.r.rating >= 7 && e.r.votes >= 1000).slice(0, 20).map(e => e.i)
  res.send(page('Home', hero + `<div class="rows">
    ${cont.length === 1 && heroCont ? '' : row('Continue', cont.map(c => c.item), null, i => { const c = cont.find(x => x.item === i); return { pct: c.next ? undefined : filePct(c.f), sub: contSub(c), href: `/item/${i.id}/view/${c.idx}`, drop: true } })}
    ${row('My List', listItems().filter(i => !watched(i)).slice(0, 20), '/list')}
    ${me().follows.length ? `<div data-following aria-live="polite"><section class="shelf foryou-wait"><div class="shelf-head"><h2>Following</h2><span class="muted small">checking for new episodes…</span></div><div class="rail">${'<div class="card-box"><div class="art skeleton"></div></div>'.repeat(Math.min(6, me().follows.length))}</div></section></div>` : ''}
    <div data-foryou aria-live="polite"><section class="shelf foryou-wait"><div class="shelf-head"><h2>For you</h2><span class="muted small">finding picks…</span></div><div class="rail">${'<div class="card-box"><div class="art skeleton"></div></div>'.repeat(6)}</div></section></div>
    ${collections.all().filter(c => c.home).map(c => row(c.name, collItems(c).map(x => x.i).slice(0, 30), collLink(c), i => ({ sub: watched(i) ? 'Watched' : '', pct: progressPct(i) }))).join('')}
    ${rowsOnce([
      ['Recently added', foldSeries(recent).slice(0, 20), null, seriesCardOpts],
      ['Top rated', topRated.length >= 4 ? topRated : [], '/?type=video&sort=best'],
      ['Movies & TV', foldSeries(rankItems(recent.filter(i => i.type === 'video'), {}, { sorts: ['best'], defaultSort: 'best' }).list.map(e => e.i)).slice(0, 30), '/?type=video', seriesCardOpts],
      ['Music', byType('audio'), '/?type=audio'],
      ['Books', byType('book'), '/?type=book']])}
    ${row('Not opened yet', pending, null, () => ({ sub: 'Type is detected when opened' }))}
    ${row('Other', byType('other'), '/?type=other')}
    ${(t => t ? `<p class="home-stats"><a href="/stats">${avatar(meProfile())}<span>${fmtDur(t)} watched this month</span><b>Your stats →</b></a></p>` : `<p class="home-stats"><a href="/stats">See your stats →</a></p>`)(watchLog.summary(meProfile().id, 'month').total)}</div>`, { nav: 'home', cls: 'has-hero' }))
})

app.get('/more', (req, res) => {
  const link = (h, l, sub, ic) => `<a class="more-row" href="${h}"><span class="more-ic">${ic}</span><span><b>${l}</b>${sub ? `<span class="muted small">${sub}</span>` : ''}</span><span class="muted">›</span></a>`
  res.send(page('More', `<div class="narrow-page more-page"><h1>More</h1>
    <div class="more-list">${link('/?type=audio', 'Music', 'Albums and songs in your library', '♪')}${link('/?type=book', 'Books', 'Books and audiobooks', '📖')}${link('/collections', 'Collections', 'Your own groups of titles', '▦')}</div>
    <div class="more-list">${link('/profiles', 'People', `Watching as ${esc(meProfile().name)}`, avatar(meProfile()))}${link('/stats', 'Stats', 'What everyone watches', '▤')}${link('/settings', 'Settings', 'TV mode, posters, subtitles, IMDb', '⚙')}</div>
    <div class="more-list">${CLOUD ? '' : link('/add', 'Add', 'Folders, uploads and torrents', '+') + link('/phone', 'Phone', 'Use Stream on your phone or away from home', '▯')}${link('/status', 'Status', 'What’s running right now', '∿')}</div></div>`, { nav: 'more' }))
})
// ------------------------------------------------------------------ adding
app.get('/add', (req, res) => {
  // One task at a time. On this computer, folders come first; on a phone, uploading does.
  const TABS = [['upload', 'Upload'], ['folders', 'Folders'], ['torrent', 'Torrent'], ['import', 'From a site']]
  const tab = TABS.some(([k]) => k === req.query.tab) ? req.query.tab : fromHere(req) ? 'folders' : 'upload'
  const tabs = `<nav class="add-tabs" aria-label="Ways to add">${TABS.map(([k, l]) => `<a href="/add?tab=${k}"${k === tab ? ' class="on" aria-current="page"' : ''}>${l}</a>`).join('')}</nav>`
  const typeSel = `<label>Type<select name="type">${typeOptions('auto')}</select></label>`
  const folderRows = folders.map(f => `<li><span>${esc(f)}</span><span class="row-actions">
    <form method="post" action="/folders/rescan" class="inline">${csrfField}<input type="hidden" name="path" value="${esc(f)}"><button class="ghost small">Rescan</button></form>
    <form method="post" action="/folders/remove" class="inline">${csrfField}<input type="hidden" name="path" value="${esc(f)}"><button class="ghost small danger">Remove</button></form></span></li>`).join('')
  const panes = {
    upload: `<p class="hint">Send videos, music or ebooks from this device. They're stored in Stream's <code>data/uploads</code> folder.</p>
      <form method="post" action="/upload" enctype="multipart/form-data">${csrfField}
        <label class="drop">Choose files<input type="file" name="files" multiple required accept="video/*,audio/*,.mkv,.avi,.wmv,.m2ts,.epub,.pdf,.cbz,.cbr,.txt,.m4b"></label>
        <details class="more"><summary>More options</summary><div class="row"><label>Title <small>(optional)</small><input name="title"></label>${typeSel}</div></details>
        <button class="primary wide">Upload</button></form>`,
    folders: `<p class="hint">Add a folder on the computer Stream runs on. Each subfolder becomes one item, like an album or a series; loose files become their own items. Files play straight from disk and are never changed.</p>
      <form method="post" action="/folders/add">${csrfField}
        <label>Folder path<input name="path" placeholder="${esc(path.join(os.homedir(), 'Videos'))}" required></label>
        <button class="primary wide">Add folder</button></form>
      ${folderRows ? `<h3>Watched folders</h3><ul class="files">${folderRows}</ul><p class="muted small">New files in these folders are picked up when Stream starts, or press Rescan.</p>` : ''}`,
    torrent: `<form method="post" action="/add" enctype="multipart/form-data">${csrfField}
        <label>Magnet link or .torrent URL<input name="source" placeholder="magnet:?xt=urn:btih:…"></label>
        <label>…or a .torrent file<input type="file" name="torrent" accept=".torrent"></label>
        <details class="more"><summary>More options</summary>
          <div class="row"><label>Title <small>(optional)</small><input name="title"></label>${typeSel}</div>
          <label>Poster / cover image URL <small>(optional)</small><input name="poster" placeholder="https://…"></label>
          <label>Description <small>(optional)</small><textarea name="description" rows="3"></textarea></label></details>
        <button class="primary wide">Add</button></form>
      <details class="more"><summary>Add many at once</summary>
        <form method="post" action="/bulk">${csrfField}
          <label>One magnet link or .torrent URL per line<textarea name="lines" rows="6"></textarea></label>
          ${typeSel}<button>Add all</button></form></details>`,
    import: `<p class="hint">Paste the address of any web page or RSS/Atom feed. Every magnet and .torrent link on it is added; ones you already have are skipped.</p>
      <form method="post" action="/import">${csrfField}
        <label>Page or feed URL<input name="url" type="url" placeholder="https://…" required></label>
        <details class="more"><summary>More options</summary><div class="row"><label>Also check linked pages on the same site
          <select name="follow"><option value="0">No, just this page</option><option value="10">Up to 10 pages</option><option value="50">Up to 50 pages</option><option value="200">Up to 200 pages</option></select></label>
          ${typeSel}</div></details>
        <button class="primary wide">Import</button></form>`
  }
  res.send(page('Add', `<div class="narrow-page"><h1>Add to library</h1>${tabs}
    <section class="panel add-pane">${panes[tab]}</section>
    <p class="muted small">Looking for free films, music and books? Try <a href="/discover">Discover</a>.</p></div>`, { nav: 'add' }))
})

const torrentUpload = multer({ dest: TORRENTS, limits: { fileSize: 5 * 1024 * 1024 } })
const withUpload = mw => (req, res, next) => mw(req, res, err => (err ? res.status(400).send(errorPage(err.message)) : next()))

app.post('/add', withUpload(torrentUpload.single('torrent')), checkCsrf, (req, res) => {
  let source = (req.body.source || '').trim()
  if (req.file) {
    source = req.file.path + '.torrent'
    fs.renameSync(req.file.path, source)
  } else if (!validSource(source)) {
    return res.status(400).send(errorPage('Give a magnet link, a .torrent URL, or upload a .torrent file.', '/add?tab=torrent'))
  }
  const item = addItem({ origin: 'torrent', source, title: req.body.title || magnetName(source), type: req.body.type, poster: req.body.poster, description: req.body.description })
  res.redirect(`/item/${item.id}?manage=1`)
})

app.post('/bulk', checkCsrf, (req, res) => {
  const seen = knownSources()
  for (const source of (req.body.lines || '').split(/\r?\n/).map(s => s.trim()).filter(validSource).slice(0, 2000)) {
    const key = infoHash(source) || source
    if (seen.has(key)) continue
    seen.add(key)
    addItem({ origin: 'torrent', source, title: magnetName(source), type: req.body.type })
  }
  res.redirect('/')
})

app.post('/import', checkCsrf, async (req, res) => {
  const url = (req.body.url || '').trim()
  if (!/^https?:\/\//i.test(url)) return res.status(400).send(errorPage('The address must start with http:// or https://', '/add?tab=import'))
  try {
    const follow = Math.min(Math.max(Number(req.body.follow) || 0, 0), 200)
    const r = await importFromUrl(url, { type: req.body.type, follow })
    res.send(page('Imported', `<div class="narrow-page"><h1>Import finished</h1>
      <p>Found ${r.found} torrent link(s). Added <strong>${r.added}</strong>${r.skipped ? `, skipped ${r.skipped} you already had` : ''}.</p>
      ${r.found === 0 ? '<p class="hint">No magnet or .torrent links were found. If the site builds its pages with JavaScript, try its RSS feed instead.</p>' : ''}
      <p><a href="/">Go to library</a> · <a href="/add">Import more</a></p></div>`))
  } catch (err) {
    res.status(400).send(errorPage(`Couldn't read that address: ${err.message}`, '/add?tab=import'))
  }
})

app.post('/folders/add', checkCsrf, (req, res) => {
  const dir = path.resolve((req.body.path || '').trim().replace(/^~(?=$|[\\/])/, os.homedir()))
  let ok = false
  try { ok = fs.statSync(dir).isDirectory() } catch {}
  if (!ok) return res.status(400).send(errorPage(`Can't find a folder at ${dir}`, '/add?tab=folders'))
  if (!folders.includes(dir)) { folders.push(dir); saveFolders() }
  const r = scanFolder(dir)
  res.send(page('Folder added', `<div class="narrow-page"><p>Added ${r.added} item(s) from <code>${esc(dir)}</code>${r.updated ? ` and refreshed ${r.updated}` : ''}.</p><p><a href="/">Go to library</a> · <a href="/add">Back</a></p></div>`))
})

app.post('/folders/rescan', checkCsrf, (req, res) => {
  if (!folders.includes(req.body.path)) return res.redirect('/add?tab=folders')
  const r = scanFolder(req.body.path)
  res.send(page('Rescanned', `<div class="narrow-page"><p>Added ${r.added} new item(s), refreshed ${r.updated}.</p><p><a href="/">Go to library</a> · <a href="/add">Back</a></p></div>`))
})

app.post('/folders/remove', checkCsrf, (req, res) => {
  // Removes the folder's items from the library only. Your files stay where they are.
  folders = folders.filter(f => f !== req.body.path)
  catalog = catalog.filter(i => !(i.origin === 'folder' && i.folder === req.body.path))
  saveFolders(); save()
  res.redirect('/add?tab=folders')
})

const uploadStore = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      req.uploadId ??= newId()
      const dir = path.join(UPLOADS, req.uploadId)
      fs.mkdirSync(dir, { recursive: true })
      cb(null, dir)
    },
    filename: (req, file, cb) => cb(null, path.basename(Buffer.from(file.originalname, 'latin1').toString('utf8')).replace(/[\\/:*?"<>|\0]/g, '_') || 'file')
  }),
  limits: { files: 2000 }
})

app.post('/upload', withUpload(uploadStore.array('files')), checkCsrf, (req, res) => {
  if (!req.files?.length) return res.status(400).send(errorPage('Choose at least one file.', '/add?tab=upload'))
  const dir = path.join(UPLOADS, req.uploadId)
  const files = req.files.map(f => f.filename).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  const type = TYPES.includes(req.body.type) ? req.body.type : guessType(req.files.map(f => ({ name: f.filename, length: f.size })))
  const cover = files.find(f => COVER_RE.test(f)) || files.find(f => kind(f) === 'image') || ''
  const title = req.body.title || (files.length === 1 ? path.basename(files[0], path.extname(files[0])) : 'Upload ' + new Date().toLocaleDateString())
  const item = addItem({ id: req.uploadId, origin: 'upload', dir, files, coverFile: cover, title, type })
  res.redirect(`/item/${item.id}?manage=1`)
})

// ------------------------------------------------------------------ viewing
function stats (t) {
  if (!t) return ''
  return `<span class="chip">${t.numPeers} peer${t.numPeers === 1 ? '' : 's'}</span><span class="chip">↓ ${fmtBytes(t.downloadSpeed)}/s</span><span class="chip">↑ ${fmtBytes(t.uploadSpeed)}/s</span>`
}

// .srt/.vtt files named like this video, or all of them if none match
function sidecarSubs (files, idx) {
  const base = path.basename(files[idx].name, path.extname(files[idx].name)).toLowerCase()
  const all = files.map((s, i) => ({ s, i })).filter(({ s }) => kind(s.name) === 'subtitle' && !s.missing)
  const matching = all.filter(({ s }) => s.name.toLowerCase().startsWith(base))
  if (matching.length) return matching
  // otherwise only ones that aren't clearly for another video (S01E01.srt isn't for S01E02)
  const others = files.filter((f, i) => i !== idx && kind(f.name) === 'video').map(f => path.basename(f.name, path.extname(f.name)).toLowerCase())
  return all.filter(({ s }) => !others.some(o => s.name.toLowerCase().startsWith(o)))
}
const hasSubs = (item, files, idx) => sidecarSubs(files, idx).length > 0 || subs.tracks(item.id, idx).length > 0

const niceName = p => path.basename(p, path.extname(p)).replace(/\.ia$/i, '').replace(/[._]+/g, ' ').replace(/^\s*\d{1,3}\s*[-.)]?\s+(?=\S)/, '').trim() || path.basename(p)
// An episode's own title: "Get Smart S01E01 (Mr. Big)" -> "Mr. Big", "Bonanza s01e19" -> "Episode 19"
const EP_MARK = [/s\d{1,2}\s?e\d{1,3}(?![0-9])/i, /\b\d{1,2}x\d{2,3}\b/, /(?:^|\s)-\s*\d{1,3}\s*-\s/, /#\s?\d{1,3}\b/, /\b\d{1,2}\s?of\s?\d{1,2}\b/i, /\b(?:episode|ep)\.?\s?\d{1,3}\b/i]
function epTitle (p, ep) {
  const name = niceName(p)
  if (!ep) return name
  for (const re of EP_MARK) {
    const m = re.exec(name)
    if (!m) continue
    const after = name.slice(m.index + m[0].length).replace(/\s*-?\s*\((?:tv|dvd|vhs|web)\s?rip\)/gi, '').replace(/^[\s\-–—:.,()[\]]+|[\s()[\]]+$/g, '').trim()
    return after.length > 1 ? after : `Episode ${ep.episode}`
  }
  return name
}
// Videos go in season/episode order; everything else by name (numbers compared as numbers)
const byPath = (a, b) => a.k === 'video' && b.k === 'video'
  ? epCompare({ ep: epOf(a.f.path), path: a.f.path }, { ep: epOf(b.f.path), path: b.f.path })
  : a.f.path.localeCompare(b.f.path, undefined, { numeric: true })
const indexed = files => files.map((f, idx) => ({ f, idx, k: kind(f.name) }))
const playable = r => ['video', 'audio', 'pdf', 'epub', 'text'].includes(r.k) && !r.f.missing

// Where "Play" should go: resume, play-all for albums, or the main file
function startTarget (item, files) {
  const p = P()[item.id]
  if (p && files[p.idx] && filePct(p.files?.[p.idx]) < 0.95) return `/item/${item.id}/view/${p.idx}`
  if (p && files[p.idx]) {
    const n = episodeAfter(item, p.idx, files.map(f => f.path))
    if (n && n.item === item && filePct(p.files?.[n.idx]) < 0.95) return `/item/${item.id}/view/${n.idx}`
  }
  const rows = indexed(files).filter(playable)
  const audio = rows.filter(r => r.k === 'audio')
  if (audio.length > 1 && !rows.some(r => r.k === 'video')) return `/item/${item.id}/play`
  // Next unfinished episode if some are done, else the first one
  const order = { video: 0, audio: 1, epub: 2, pdf: 3, text: 4 }
  const main = rows.sort((a, b) => order[a.k] - order[b.k] || epCompare({ ep: epOf(a.f.path), path: a.f.path }, { ep: epOf(b.f.path), path: b.f.path }))
  const pick = main.find(r => r.k === main[0]?.k && filePct(p?.files?.[r.idx]) < 0.95) || main[0]
  return pick ? `/item/${item.id}/view/${pick.idx}` : `/item/${item.id}`
}

// "⋯" on a title's page: the things you rarely need (remove, forget my place, adult, kids, IMDb match)
const moreMenu = (actions, extra = '') => /<(form|a) /.test(actions + extra) ? `<details class="more-menu"><summary class="btn" aria-label="More actions" title="More">⋯</summary><div class="menu-pop">${actions}${extra}</div></details>` : ''
function itemHero (item, inner) {
  const [top, rest] = Array.isArray(inner) ? inner : [inner, '']
  const cover = coverUrl(item)
  const bg = backdropUrl(item)
  return `<section class="detail" style="--h:${hue(item.title)}">
    ${bg ? `<div class="hero-bg${bg !== cover ? ' wide' : ''}" style="background-image:url('${esc(bg)}')"></div>` : '<div class="hero-bg ph-bg"></div>'}
    <div class="detail-body"><div class="detail-art">${cover ? `<img src="${esc(cover)}" alt="">` : `<div class="ph" style="--h:${hue(item.title)}"><span>${esc(item.title)}</span></div>`}</div>
    <div class="detail-info"><h1>${esc(item.title)}</h1>${top}</div>${rest ? `<div class="detail-more">${rest}</div>` : ''}</div></section>`
}

// Subtitles box on an item page
function subsPanel (item, files, media) {
  const videos = media.filter(r => r.k === 'video')
  if (!videos.length || item.live) return ''
  const have = videos.filter(r => hasSubs(item, files, r.idx)).length
  const job = subs.jobFor(item.id)
  const busy = job && (job.state === 'queued' || job.state === 'running')
  const summary = videos.length === 1 ? (have ? 'This video has subtitles.' : 'No subtitles yet.') : `${have} of ${videos.length} videos have subtitles.`
  const form = busy
    ? `<form method="post" action="/subs/cancel/${job.id}" class="inline">${csrfField}<input type="hidden" name="back" value="/item/${esc(item.id)}#subtitles"><button class="ghost small">Cancel</button></form>`
    : `<form method="post" action="/item/${item.id}/subs" class="subs-form">${csrfField}
        <label class="sel"><span>Spoken language</span>${LANG_FIELD(job?.lang)}</label>
        <label class="check"><input type="checkbox" name="translate" value="1"${job?.translate ? ' checked' : ''}> Translate to English</label>
        ${have ? '<label class="check"><input type="checkbox" name="redo" value="1"> Redo ones that have subtitles</label>' : ''}
        <button class="small${have < videos.length ? ' primary' : ''}">${have < videos.length ? 'Make subtitles' : 'Make again'}</button></form>`
  // one line until you need it (open while subtitles are being made)
  if (CLOUD) return ''
  return `<details class="subs-panel" id="subtitles"${busy ? ' open' : ''}><summary><b>Subtitles</b> <span class="muted small">${summary}</span></summary><p class="muted small">${have < videos.length ? 'Built-in subtitle tracks are used if the file has them; otherwise the speech is transcribed on this computer with Whisper.' : ''}</p>
    ${job ? `<p class="subs-status ${esc(job.state)}" data-subs-poll="${busy ? item.id : ''}">${esc(jobText(job))}</p>` : ''}${form}</details>`
}

app.get('/item/:id', async (req, res) => {
  const item = await loadItem(req, res)
  if (!item) return
  const faster = fasterVersion(item, req)
  if (faster) return res.redirect(`/item/${faster.id}`)
  // A season or episode of a series opens the series page (one place for every season);
  // ?manage=1 is this copy's own page, for subtitles, removing it and so on
  const sm = req.query.manage ? null : memberOf(item)
  if (sm && knownPaths(item) && (sm.season != null || sm.episode != null || sm.seasons || sm.complete)) return res.redirect(seriesHref(sm.name, sm.key) + (sm.season != null ? `&season=${sm.season}#eps` : ''))
  const isTorrent = item.origin === 'torrent'
  const versions = versionsOf(item)
  if (isTorrent) checkHealth(versions.length ? versions : [item]).catch(() => {})
  const versionList = versions.length ? (() => {
    const best = bestOf(item)
    const rowsV = versions.map(v => ({ v, h: healthOf(v), q: swarm.qualityOf(rawName(v)) }))
      .sort((a, b) => (b.h?.seeds ?? -1) - (a.h?.seeds ?? -1))
    return `<div class="versions"><h2>Versions <span class="muted small">the one with the most seeds plays fastest</span></h2><ul>${rowsV.map(({ v, h, q }) =>
      `<li${v === item ? ' class="current"' : ''}><a href="/item/${v.id}?keep=1"><span class="v-q">${esc(q.label || 'Unknown quality')}</span>
       <span class="v-name muted small">${esc(rawName(v))}</span>
       <span class="v-h">${h ? `<b>${swarm.fmtCount(h.seeds)}</b> seeds · ${swarm.fmtCount(h.peers)} peers` : '<span class="muted">checking…</span>'}</span>
       <span class="v-tags">${v === best ? '<span class="chip fast">Fastest</span>' : ''}${v === item ? '<span class="muted small">this one</span>' : ''}</span></a></li>`).join('')}</ul></div>`
  })() : ''
  const saved = inLibrary(item.id)
  const actions = `<div class="item-actions menu-list">
    ${isTorrent ? `<form method="post" action="/item/${item.id}/stop">${csrfField}<button class="ghost small">Stop &amp; clear cache</button></form>` : ''}
    ${saved ? `<form method="post" action="/item/${item.id}/delete">${csrfField}<button class="ghost small danger">${item.origin === 'upload' ? 'Delete upload' : 'Remove from library'}</button></form>` : ''}
    ${item.link ? `<a class="ghost small btn" href="${esc(item.link)}" target="_blank" rel="noopener noreferrer">View on ${esc(SOURCE[item.src]?.name || 'source site')} ↗</a>` : ''}
    ${P()[item.id] && !P()[item.id].hidden && continueItems().some(c => c.item.id === item.id) ? `<form method="post" action="/item/${item.id}/continue">${csrfField}<button class="ghost small">Remove from Continue</button></form>` : ''}
    ${P()[item.id] ? `<form method="post" action="/item/${item.id}/continue" onsubmit="return confirm('Forget where you are in this? It starts from the beginning next time.')">${csrfField}<input type="hidden" name="forget" value="1"><button class="ghost small">Forget my place</button></form>` : ''}
    ${saved && (item.type === 'video' || item.type === 'auto') ? (isAdult(item) ? (adultOk() ? `<form method="post" action="/item/${item.id}/adult">${csrfField}<input type="hidden" name="adult" value="0"><button class="ghost small">Not adult</button></form>` : '') : `<form method="post" action="/item/${item.id}/adult">${csrfField}<input type="hidden" name="adult" value="1"><button class="ghost small" title="Hide it from people who don’t see adult titles">Mark as adult</button></form>`) : ''}
    ${profiles.some(p => p.kids) && (item.type === 'video' || item.type === 'auto') ? `<form method="post" action="/item/${item.id}/kids">${csrfField}<input type="hidden" name="ok" value="${forKids(item) ? '0' : '1'}"><button class="ghost small" title="${forKids(item) ? 'Kids can see this now. Hide it from them' : 'Kids can’t see this now. Let them'}">${forKids(item) ? 'Not for kids' : 'OK for kids'}</button></form>` : ''}
    ${item.origin === 'folder' ? '<span class="muted small">Removing only takes it out of the library. Your files are not touched.</span>' : ''}</div>`
  const kid = kidsMode()
  // One line of the facts people look for first; the less useful bits go by the file list
  const chips = extra => {
    const year = (item.year || '').slice(0, 4) || (rating?.year ? String(rating.year) : '')
    const runtime = rating?.runtime ? `${rating.runtime >= 60 ? Math.floor(rating.runtime / 60) + 'h ' : ''}${rating.runtime % 60}m` : ''
    const bits = [year, runtime, ...(rating?.genres || []).slice(0, 3), rating ? '' : typeLabel(item)].filter(Boolean)
    const small = `${isTorrent ? healthChip(item) : ''}${item.live ? '<span class="chip live-chip">● LIVE</span>' : ''}${item.license ? `<span class="chip">${esc(licenseLabel(item.license))}</span>` : ''}${extra}`
    return `<div class="facts">${imdbChips}<span>${bits.map(esc).join(' · ')}</span></div>${small.trim() ? `<div class="chips">${small}</div>` : ''}${item.creator ? `<p class="meta">${esc(item.creator)}</p>` : ''}`
  }
  const found = art.get(item.id)
  if (!found) art.request([item.id]) // look it up for next time
  const credits = [found?.director?.length ? `Directed by ${found.director.join(', ')}` : '', found?.cast?.length && item.type !== 'audio' ? `Starring ${found.cast.slice(0, 4).join(', ')}` : ''].filter(Boolean).join(' · ')
  const plot = item.description || found?.description || ''
  const desc = `${credits ? `<p class="meta credits">${esc(credits)}</p>` : ''}${plot ? `<p class="desc">${esc(plot)}</p>` : ''}${!item.description && found?.description && found.source ? `<p class="muted small source-note">Summary from ${esc(found.source)}</p>` : ''}`
  const rating = ratingFor(item)
  const imdbChips = rating ? `<a class="chip imdb" href="https://www.imdb.com/title/${rating.id}/" target="_blank" rel="noopener noreferrer" title="${esc(rating.title)} (${rating.year || '?'}) on IMDb · ${fmtVotes(rating.votes)} votes"><b>IMDb</b> ★ ${rating.rating.toFixed(1)}</a>${rating.age != null ? `<span class="chip" title="The middle of what film rating boards say (from Wikidata)">${rating.age ? `Ages ${rating.age}+` : 'All ages'}</span>` : ''}` : ''
  const canRate = (item.type === 'video' || item.type === 'auto') && imdb.status().state === 'ready'
  const imdbFix = canRate ? `<details class="imdb-fix"><summary>${rating ? `Matched to “${esc(rating.title)}” (${rating.year || '?'}, ${esc(rating.type)}). Wrong?` : 'No IMDb rating found. Set it?'}</summary>
    <form method="post" action="/item/${item.id}/imdb" class="inline-form">${csrfField}<input name="imdb" placeholder="IMDb link or tt1234567, or “none”" aria-label="IMDb link or ID">
    <button class="small">Save</button>${imdb.hasOverride(item.id) ? '<button class="ghost small" name="imdb" value="">Back to automatic</button>' : ''}</form></details>` : ''

  if (isTorrent) {
    // Don't block the page on metadata: show a waiting page that refreshes itself.
    const p = getTorrent(item)
    const ready = await Promise.race([p.then(() => true, () => 'err'), new Promise(r => setTimeout(() => r(false), 4000))])
    if (ready === 'err') {
      const msg = await p.catch(e => e.message)
      return res.send(page(item.title, itemHero(item, [chips(''), `<p class="error">Couldn’t load this torrent: ${esc(msg)}</p>
        <div class="btns"><a class="btn" href="/item/${item.id}">Try again</a></div>${desc}${kid ? '' : actions}`])))
    }
    if (!ready) {
      return res.send(page(item.title, itemHero(item, [chips(''), `<p class="loading"><span class="spinner"></span>Finding peers and fetching the file list…</p>${desc}${kid ? '' : actions}`]) + (versionList ? `<div class="detail-list">${versionList}</div>` : ''), { refresh: 3 }))
    }
  }

  const files = await getFiles(item)
  const prog = P()[item.id]
  const rows = indexed(files).filter(r => playable(r) || (r.k === 'other' && !r.f.missing)).sort((a, b) => (a.k === 'other') - (b.k === 'other') || byPath(a, b))
  const total = files.reduce((n, f) => n + f.length, 0)
  const media = rows.filter(playable)
  const label = item.live ? 'Stream' : media.length === 1 ? 'File' : media.every(r => r.k === 'audio') ? (item.src === 'podcasts' ? 'Episodes' : 'Tracks') : media.every(r => r.k === 'video') ? 'Episodes' : 'Files'
  const resuming = prog && files[prog.idx] && filePct(prog.files?.[prog.idx]) < 0.95
  const audioCount = media.filter(r => r.k === 'audio').length
  // Finished an episode: the button and the list point at the one after it
  const upNext = !resuming && prog && files[prog.idx] ? episodeAfter(item, prog.idx, files.map(f => f.path)) : null
  const nextHere = upNext && upNext.item === item && filePct(prog.files?.[upNext.idx]) < 0.95 ? upNext : null
  const marked = nextHere ? nextHere.idx : prog?.idx

  // Shows with more than one season: one season at a time, with a picker (episodes without a season go under Extras)
  const epAt = new Map(rows.map(r => [r.idx, r.k === 'video' ? epOf(r.f.path) : null]))
  const seasonOf = r => epAt.get(r.idx)?.season ?? 'x'
  const seasons = [...new Set(rows.filter(r => r.k === 'video').map(r => epAt.get(r.idx)?.season).filter(v => v != null))].sort((a, b) => a - b)
  const groups = seasons.length > 1 ? [...seasons, ...(rows.some(r => seasonOf(r) === 'x') ? ['x'] : [])] : []
  const markedRow = rows.find(r => r.idx === marked)
  const want = String(req.query.season ?? (markedRow ? seasonOf(markedRow) : groups[0]))
  const season = groups.find(g => String(g) === want) ?? groups[0]
  const shown = groups.length ? rows.filter(r => seasonOf(r) === season) : rows
  const seasonTabs = groups.length ? `<nav class="season-tabs" aria-label="Seasons">${groups.map(g => `<a href="/item/${item.id}?${req.query.manage ? "manage=1&" : ""}season=${g}#eps"${g === season ? ' class="on" aria-current="true"' : ''}>${g === 'x' ? 'Extras' : `Season ${g}`} <span class="count">${rows.filter(r => seasonOf(r) === g).length}</span></a>`).join('')}</nav>` : ''

  const list = shown.map(({ f, idx, k }, n) => {
    const fp = prog?.files?.[idx]
    const pct = filePct(fp)
    const ep = epAt.get(idx)
    const name = k === 'video' && rows.length > 1 ? epTitle(f.path, ep) : niceName(f.path)
    const folder = path.dirname(f.path) !== '.' ? `<span class="muted small">${esc(path.dirname(f.path))}</span>` : ''
    return `<li${marked === idx ? ' class="current"' : ''}><a href="/item/${item.id}/view/${idx}">
      <span class="num">${pct >= 0.95 ? '✓' : ep ? ep.episode : n + 1}</span>
      <span class="ep"><span class="ep-title">${esc(name)}</span>${folder}${pct > 0 && pct < 0.95 ? `<span class="bar thin"><i style="width:${Math.round(pct * 100)}%"></i></span>` : ''}</span>
      <span class="muted small">${k === 'other' ? 'download · ' : ''}${f.length ? fmtBytes(f.length) : ''}${isTorrent && f.progress > 0 ? ` · ${Math.round(f.progress * 100)}% cached` : ''}</span></a></li>`
  }).join('')

  const resumeLabel = item.live ? 'Listen live' : nextHere ? `Play ${epLabel(nextHere.ep) || 'next episode'}` : resuming && prog.files[prog.idx].dur ? `Resume · ${fmtTime(prog.files[prog.idx].pos)}` : resuming ? 'Continue' : item.type === 'book' ? 'Read' : 'Play'
  const listBtn = item.live ? '' : `<button type="button" class="btn wl-big${onList(item.id) ? ' on' : ''}" data-wl="${esc(item.id)}" data-snap="${esc(JSON.stringify({ title: item.title, poster: item.poster || '', type: item.type, src: item.src || '', year: item.year || '' }))}" aria-pressed="${onList(item.id)}">${onList(item.id) ? ICON.bookmarked + ' On My List' : ICON.bookmark + ' My List'}</button>`
  const saveBtn = item.origin === 'remote' && !saved ? `<form method="post" action="/item/${item.id}/save" class="inline">${csrfField}<button class="ghost">${ICON.plus} Add to library</button></form>` : item.origin === 'remote' ? '<span class="chip">✓ In your library</span>' : ''
  const fileInfo = [originName(item), rows.length > 1 ? `${rows.length} files` : '', total ? fmtBytes(total) : ''].filter(Boolean).join(' · ')
  res.send(page(item.title, itemHero(item, [chips(isTorrent ? stats(loaded.get(item.id)) : ''), `<div class="btns">${media.length ? `<a class="btn primary" href="${startTarget(item, files)}">${ICON.play} ${resumeLabel}</a>` : ''}
    ${audioCount > 1 ? `<a class="btn" href="/item/${item.id}/play">${ICON.play} Play all ${audioCount}</a>` : ''}${listBtn}${kid ? '' : downloadBtn(item, files) + collPicker(item, req.query.coll) + saveBtn + moreMenu(actions, imdbFix)}</div>${kid ? '' : collChips(item)}${desc}`]) +
    `<div class="detail-list" id="eps"><h2>${label} <span class="muted small">${esc(fileInfo)}</span></h2>${(s => s && item.type === 'video' ? `<p class="series-link"><a class="link" href="${esc(seriesHref(s.name, s.key))}">All seasons of ${esc(s.name)} →</a></p>` : '')(seriesOf(item.name || item.title))}${seasonTabs}<ol class="eps">${list || '<li class="muted">No playable files found.</li>'}</ol>${kid ? '' : versionList + subsPanel(item, files, media)}</div>`))
})

// ------------------------------------------------------------------ download for later
// Online films and episodes saved onto this computer, so they play without the internet (and
// skip the source's slow days). Each becomes a library item of its own; progress comes along.
// Not on the web version: Vercel can't keep big files.
const downloads = new Map() // online item id -> { title, libId, files, done, got, total, state, error }
const DL_FROM = path.join(DATA, 'downloaded.json')
const downloadedFrom = readJson(DL_FROM, {}) // online item id -> library item id
const downloadedAs = id => { const lid = downloadedFrom[id]; return lid && inLibrary(lid) ? lid : null }
const safeFile = n => path.basename(String(n)).replace(/[\\/:*?"<>|\0]/g, '_').slice(0, 180) || 'file'
async function fetchToFile (url, file, st) {
  const res = await fetch(url, { headers: { 'User-Agent': 'Stream/1.0 (personal media app)' }, redirect: 'follow' })
  if (!res.ok || !res.body) throw new Error(`the source answered ${res.status}`)
  const size = Number(res.headers.get('content-length')) || 0
  if (size) st.total += size
  const tmp = file + '.part'
  const out = fs.createWriteStream(tmp)
  try {
    for await (const chunk of res.body) {
      if (st.state === 'cancelled') throw new Error('cancelled')
      st.got += chunk.length
      if (!out.write(chunk)) await new Promise(resolve => out.once('drain', resolve))
    }
    await new Promise((resolve, reject) => out.end(err => err ? reject(err) : resolve()))
    fs.renameSync(tmp, file)
  } catch (e) { out.destroy(); fs.rmSync(tmp, { force: true }); throw e }
}
async function downloadItem (item, only) {
  const picks = indexed(item.files || []).filter(r => (r.k === 'video' || r.k === 'audio' || r.k === 'epub' || r.k === 'pdf') && item.files[r.idx].url && (only == null || r.idx === only))
  if (!picks.length) throw new Error('Nothing here can be downloaded')
  const id = newId()
  const dir = path.join(UPLOADS, id)
  fs.mkdirSync(dir, { recursive: true })
  const st = { title: item.title, libId: null, files: picks.length, done: 0, got: 0, total: 0, state: 'downloading', at: Date.now() }
  downloads.set(item.id, st)
  ;(async () => {
    const names = []
    const map = {} // online file index -> downloaded file index
    try {
      for (const r of picks) {
        let name = safeFile(r.f.name)
        while (names.includes(name)) name = '_' + name
        await fetchToFile(item.files[r.idx].url, path.join(dir, name), st)
        map[r.idx] = names.length
        names.push(name)
        st.done++
      }
      const lib = addItem({ id, origin: 'upload', dir, files: names, title: item.title, type: item.type, poster: item.poster, description: item.description, year: item.year, creator: item.creator, license: item.license, link: item.link, from: item.id })
      // where everyone was in the online copy carries over
      for (const store of allStores()) {
        const p = store.progress[item.id]
        if (!p) continue
        const files = {}
        for (const [k, v] of Object.entries(p.files || {})) if (map[k] != null) files[map[k]] = v
        store.progress[id] = { ...p, idx: map[p.idx] ?? 0, files }
        saveProgress(store)
      }
      downloadedFrom[item.id] = lib.id
      fs.writeFileSync(DL_FROM, JSON.stringify(downloadedFrom))
      st.libId = lib.id
      st.state = 'done'
      artworkSoon()
    } catch (e) {
      st.state = st.state === 'cancelled' ? 'cancelled' : 'failed'
      st.error = e.message
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })()
  return st
}
const dlJson = st => st ? { state: st.state, pct: st.total ? Math.min(1, st.got / st.total) : 0, got: st.got, done: st.done, files: st.files, libId: st.libId, error: st.error || '' } : null
app.post('/item/:id/download', checkCsrf, async (req, res) => {
  if (CLOUD) return res.redirect(`/item/${req.params.id}?manage=1`)
  const item = await loadItem(req, res)
  if (!item) return
  if (item.origin !== 'remote') return res.redirect(`/item/${item.id}?manage=1`)
  const have = downloadedAs(item.id)
  if (have) return res.redirect(`/item/${have}`)
  if (downloads.get(item.id)?.state !== 'downloading') {
    try { await downloadItem(item, req.body.idx != null && req.body.idx !== '' ? Number(req.body.idx) : null) } catch (e) { return res.status(400).send(errorPage(e.message, `/item/${item.id}`)) }
  }
  res.redirect(`/item/${item.id}?manage=1`)
})
app.post('/item/:id/download/cancel', checkCsrf, (req, res) => {
  const st = downloads.get(req.params.id)
  if (st?.state === 'downloading') st.state = 'cancelled'
  res.redirect('/status#downloads')
})
app.get('/api/download/:id', (req, res) => res.json(dlJson(downloads.get(req.params.id))))
// The button on an online title's page
function downloadBtn (item, files) {
  if (CLOUD || item.origin !== 'remote' || item.live || !files.some(f => f.url && ['video', 'audio', 'epub', 'pdf'].includes(kind(f.name)))) return ''
  const have = downloadedAs(item.id)
  if (have) return `<a class="btn" href="/item/${have}" title="Saved on this computer: plays without the internet">✓ On this PC</a>`
  const st = downloads.get(item.id)
  if (st?.state === 'downloading') return `<span class="btn dl-progress" data-dl="${esc(item.id)}">↓ Downloading… <b>${Math.round((dlJson(st).pct) * 100)}%</b></span>`
  const size = files.filter(f => f.url).reduce((n, f) => n + (f.length || f.size || 0), 0)
  return `<form method="post" action="/item/${item.id}/download" class="inline">${csrfField}<button class="btn follow-btn" title="Save it on this computer, so it plays without the internet${size ? ` (${fmtBytes(size)})` : ''}">↓ Download${st?.state === 'failed' ? ' again' : ''}</button></form>`
}
function downloadsStatus () {
  const list = [...downloads.entries()].sort((a, b) => b[1].at - a[1].at).slice(0, 20)
  if (!list.length) return '<p class="muted">Nothing downloaded this session. Press ↓ Download on a free film or episode to keep it on this computer.</p>'
  return `<ol class="eps">${list.map(([id, st]) => { const j = dlJson(st); return `<li><a href="/item/${st.libId || id}"><span class="ep"><span class="ep-title">${esc(st.title)}</span>
    <span class="muted small">${st.state === 'downloading' ? `${Math.round(j.pct * 100)}% · ${fmtBytes(st.got)}${st.files > 1 ? ` · file ${st.done + 1} of ${st.files}` : ''}` : st.state === 'done' ? 'Done: in your library' : st.state === 'cancelled' ? 'Cancelled' : `Failed: ${esc(st.error || '')}`}</span>
    ${st.state === 'downloading' ? `<span class="bar thin"><i style="width:${Math.round(j.pct * 100)}%"></i></span>` : ''}</span></a>
    ${st.state === 'downloading' ? `<form method="post" action="/item/${id}/download/cancel">${csrfField}<button class="ghost small">Cancel</button></form>` : ''}</li>` }).join('')}</ol>`
}

app.get('/item/:id/start', async (req, res) => {
  const item = await loadItem(req, res)
  if (!item) return
  const faster = fasterVersion(item, req)
  if (faster) return res.redirect(`/item/${faster.id}/start`)
  if (item.origin === 'torrent' && !loaded.has(item.id)) {
    getTorrent(item).catch(() => {})
    return res.redirect(`/item/${item.id}`) // still fetching the file list
  }
  try { res.redirect(startTarget(item, await getFiles(item))) } catch { res.redirect(`/item/${item.id}`) }
})

// Save where you are (shared across all your devices)
// Save to / remove from My List
app.post('/api/watchlist', express.json({ limit: '4kb' }), inProfile, (req, res) => {
  if (req.get('x-csrf') !== csrf) return res.sendStatus(403)
  const id = String(req.body?.id || '')
  const known = find(id)
  if (!known && !/^r\.[a-z-]+\.[A-Za-z0-9_-]+$/.test(id) && !/^series:[a-z0-9 ]{1,120}$/.test(id)) return res.sendStatus(400)
  const want = typeof req.body.saved === 'boolean' ? req.body.saved : !onList(id)
  const st = me()
  st.watchlist = st.watchlist.filter(w => w.id !== id)
  if (want) {
    const snap = known || req.body.snap || {}
    const str = (v, n) => String(v ?? '').slice(0, n)
    st.watchlist.unshift({
      id, at: Date.now(), title: str(snap.title, 300) || 'Untitled', type: ['video', 'audio', 'book', 'other', 'auto'].includes(snap.type) ? snap.type : 'other',
      poster: /^(https?:\/\/|\/cover\/)/.test(snap.poster || '') ? str(snap.poster, 1000) : '', src: str(snap.src, 40), year: str(snap.year, 10)
    })
  }
  saveWatchlist(st)
  res.json({ saved: want, count: st.watchlist.length })
})

// The list itself. Entries for library items use the live item, so titles and covers stay current.
// A whole series is kept as "series:<key>" and opens the series page.
const listItems = () => me().watchlist.map(w => {
  if (w.id.startsWith('series:')) return { ...w, type: 'video', savedAt: w.at, series: { key: w.id.slice(7), name: w.title } }
  const i = find(w.id); return i ? { ...i, savedAt: w.at } : { ...w, origin: 'remote', savedAt: w.at }
}).filter(i => allowed(i))

// ------------------------------------------------------------------ search
// Every item as a searchable doc (see search.js), rebuilt only when the item or its info changes
const docs = new Map() // id -> { sig, doc, year }
function docFor (i) {
  const a = art.get(i.id)
  const r = ratingFor(i)
  const paths = i.origin === 'remote' && !i.files ? [] : knownPaths(i) || []
  const sig = [i.title, i.type, a?.at, a?.cast?.length, r?.id, paths.length].join('|')
  const hit = docs.get(i.id)
  if (hit && hit.sig === sig) return hit
  const files = paths.length > 1
    ? paths.map((p, idx) => ({ p, idx })).filter(x => ['video', 'audio', 'epub', 'pdf'].includes(kind(x.p))).slice(0, 400)
        .map(x => ({ kind: 'file', weight: 3, text: niceName(x.p), idx: x.idx }))
    : []
  const doc = finder.makeDoc([
    { kind: 'title', weight: 10, text: i.title.replace(/[._]+/g, ' ') },
    ...(a?.director || []).map(n => ({ kind: 'director', weight: 7, text: n })),
    ...(a?.cast || []).map(n => ({ kind: i.type === 'book' ? 'author' : i.type === 'audio' ? 'artist' : 'cast', weight: 7, text: n })),
    ...(r?.genres || []).map(g => ({ kind: 'genre', weight: 4, text: g })),
    { kind: 'type', weight: 2, text: `${typeLabel(i) || ''} ${originName(i) || ''}` },
    ...files,
    { kind: 'desc', weight: 1, strict: true, text: (i.description || a?.description || '').slice(0, 1200) }
  ])
  const year = Number(String(i.year || '').slice(0, 4)) || r?.year || imdb.parseRelease(i.title).year || null
  const out = { sig, doc, year }
  docs.set(i.id, out)
  return out
}

// Why something matched, shown under its title ("With Keanu Reeves", "Episode: Pilot")
const WHY = { director: 'Directed by', cast: 'With', author: 'By', artist: 'By', genre: '', file: '' }
function whyText (why, i) {
  if (!why || !(why.kind in WHY)) return ''
  if (why.kind === 'file') return `${kind(why.text) === 'audio' || i.type === 'audio' ? 'Track' : i.type === 'book' ? 'File' : 'Episode'}: ${why.text}`
  return [WHY[why.kind], why.text].filter(Boolean).join(' ')
}

function searchLibrary (q, { type, limit = 200 } = {}) {
  const pool = [...shown(), ...listItems().filter(w => !find(w.id))]
  const run = pq => pool
    .filter(i => !type || i.type === type)
    .map(i => { const d = docFor(i); const m = finder.score(d.doc, pq, { year: d.year, type: i.type }); return m && { i, ...m } })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score || (ratingFor(b.i)?.votes || 0) - (ratingFor(a.i)?.votes || 0))
  const pq = finder.parseQuery(q)
  let hits = run(pq)
  let fixed = null
  // Nothing at all: try the closest words your library knows ("matirx" -> "matrix")
  if (!hits.length && pq.tokens.length) {
    fixed = finder.correct(pq, finder.vocabOf(pool.map(i => docFor(i).doc)))
    if (fixed) hits = run({ ...pq, tokens: fixed.split(' '), text: fixed })
  }
  return { hits: hits.slice(0, limit), total: hits.length, fixed, pq }
}

// People in your library whose name matches every word typed: "keanu" -> Keanu Reeves (3)
function searchPeople (pq) {
  if (!pq.tokens.length || pq.tokens.join('').length < 3) return []
  const people = new Map()
  for (const i of shown()) {
    const a = art.get(i.id); if (!a) continue
    for (const n of [...(a.director || []), ...(a.cast || [])]) {
      const p = people.get(n) || { name: n, items: new Set() }
      p.items.add(i.id); people.set(n, p)
    }
  }
  return [...people.values()]
    .filter(p => { const d = finder.makeDoc([{ kind: 'title', weight: 1, text: p.name }]); const m = finder.score(d, { ...pq, years: null, type: null }); return m && m.score >= pq.tokens.length * 0.6 })
    .sort((a, b) => b.items.size - a.items.size || a.name.localeCompare(b.name))
    .slice(0, 8)
}

const hitSub = h => whyText(h.why, h.i) || [typeLabel(h.i), docFor(h.i).year].filter(Boolean).join(' · ')
const hitHref = h => h.why?.kind === 'file' ? `/item/${h.i.id}/view/${h.why.idx}` : `/item/${h.i.id}`

app.get('/search', (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 200)
  const type = TYPES.includes(req.query.type) ? req.query.type : ''
  const form = `<form class="search-big" action="/search" method="get">${ICON.search}<input name="q" value="${esc(q)}" placeholder="Titles, people, genres, years…" aria-label="Search" autofocus autocomplete="off">${type ? `<input type="hidden" name="type" value="${type}">` : ''}<button class="primary">Search</button></form>`
  if (!q) {
    return res.send(page('Search', `<div class="browse search-page"><h1>Search</h1>${form}
      <p class="muted">Search your library by title, actor, director, author, genre, year or decade (“80s horror”), or episode and track names. Spelling mistakes are fine. Free online sources are searched too.</p></div>`, { nav: '' }))
  }
  const { hits, total, fixed, pq } = searchLibrary(q, { type })
  const people = type ? [] : searchPeople(fixed ? { ...pq, tokens: fixed.split(' ') } : pq)
  const tabs = `<nav class="source-chips">${[['', 'Everything'], ...TYPES.filter(t => t !== 'other').map(t => [t, TYPE_LABEL[t]])].map(([t, l]) =>
    `<a class="tab${type === t ? ' on' : ''}" href="/search?q=${encodeURIComponent(q)}${t ? '&type=' + t : ''}">${esc(l)}</a>`).join('')}</nav>`
  const square = allSquare(hits.map(h => h.i))
  const lib = hits.length
    ? `<div class="grid">${hits.map(h => card(h.i, { square, sub: hitSub(h), href: hitHref(h), pct: progressPct(h.i) })).join('')}</div>`
    : `<p class="empty">Nothing in your library matches “${esc(q)}”.</p>`
  const peopleRow = people.length
    ? `<div class="people">${people.map(p => `<a class="person" href="/search?q=${encodeURIComponent(p.name)}"><span class="avatar" style="--h:${hue(p.name)}">${esc(p.name.split(/\s+/).map(w => w[0]).slice(0, 2).join(''))}</span><span><b>${esc(p.name)}</b><span class="muted small">${p.items.size} in your library</span></span></a>`).join('')}</div>`
    : ''
  // Online catalogs don't forgive typos: send them the spelling your library knows
  const onlineQ = fixed || finder.correct(pq, finder.vocabOf([...catalog, ...listItems()].map(i => docFor(i).doc))) || q
  const online = type && type !== 'video' && type !== 'audio' && type !== 'book' ? '' : `<section class="shelf online-results" data-online="/search/online?q=${encodeURIComponent(onlineQ)}${type ? '&type=' + type : ''}">
      <div class="shelf-head"><h2>Free online</h2><a href="/discover?q=${encodeURIComponent(onlineQ)}">See all in Discover</a></div>
      <p class="loading"><span class="spinner"></span>Searching free sources…</p></section>`
  res.send(page(`Search: ${q}`, `<div class="browse search-page">${form}${tabs}
    ${fixed ? `<p class="muted">No exact matches. Showing results for <b>${esc(fixed)}</b>.</p>` : onlineQ !== q ? `<p class="muted">Free sources searched for <b>${esc(onlineQ)}</b>.</p>` : ''}
    ${peopleRow ? `<h2>People</h2>${peopleRow}` : ''}
    <h2>In your library <span class="muted small">${total} result${total === 1 ? '' : 's'}</span></h2>${lib}
    ${online}</div>`, { nav: '' }))
})

// The "Free online" part of the search page, loaded after the page so it never holds it up
app.get('/search/online', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 200)
  const type = TYPES.includes(req.query.type) ? req.query.type : ''
  if (!q) return res.send('')
  const kid = kidsMode()
  const sources = kid ? [genreSource(GENRE.Family), genreSource(GENRE.Animation), ...FILM_SOURCES()] : VISIBLE.filter(s => !type || s.type === type || (type === 'video' && s.type === 'video'))
  let all = await Promise.all(sources.map(s => Promise.race([searchSource(s, q), new Promise(r => setTimeout(() => r({ results: [] }), 12_000))])))
  if (kid) all = all.map((r, n) => ({ results: (n === 0 ? kidsTag(r.results) : r.results || []).filter(x => allowed(asItem(x), x)) }))
  // Titles that match what you typed first, taking turns between sources so one big catalog doesn't fill the row
  const pq = finder.parseQuery(q)
  const lists = all.map(r => (r.results || []).slice(0, 12).map((x, n) => ({ x, n, m: finder.score(finder.makeDoc([{ kind: 'title', weight: 10, text: x.title }]), { ...pq, years: null, type: null })?.score || 0 })))
  const flat = lists.flatMap(l => l).sort((a, b) => (b.m > 0) - (a.m > 0) || a.n - b.n || b.m - a.m)
  const mixed = flat.slice(0, 24).map(e => e.x)
  res.send(mixed.length
    ? `<div class="rail">${mixed.map(r => discoverCard(r)).join('')}<a class="rail-more" href="/discover?q=${encodeURIComponent(q)}">${ICON.search}<span>More in Discover</span></a></div>`
    : `<p class="muted">Nothing found in the free sources for “${esc(q)}”.</p>`)
})

// Suggestions under the search box as you type
app.get('/api/suggest', (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 100)
  if (q.length < 2) return res.json({ items: [], people: [] })
  const { hits, fixed, pq } = searchLibrary(q, { limit: 7 })
  const people = searchPeople(fixed ? { ...pq, tokens: fixed.split(' ') } : pq).slice(0, 3)
  res.json({
    fixed,
    items: hits.map(h => ({
      title: h.i.title,
      sub: hitSub(h),
      href: hitHref(h),
      art: coverUrl(h.i) || ''
    })),
    people: people.map(p => ({ name: p.name, count: p.items.size, href: `/search?q=${encodeURIComponent(p.name)}` }))
  })
})

app.get('/list', (req, res) => {
  const items = listItems()
  const videoish = items.some(i => i.type === 'video' || i.type === 'auto')
  const rk = rankItems(items, req.query, { sorts: ['saved', ...(videoish ? ['best', 'rating'] : []), 'newest', 'oldest', 'title'], defaultSort: 'saved', rated: videoish, library: true })
  const done = i => watched(i) ? 'Watched' : ''
  res.send(page('My List', `<div class="browse"><h1>My List</h1>
    <p class="muted">${items.length ? `${items.length} saved to watch later` : ''}</p>
    ${items.length > 1 ? filterBar('/list', {}, rk) : ''}
    ${rk.list.length ? `<div class="grid">${rk.list.map(e => card(e.i, { square: allSquare(rk.list.map(x => x.i)), sub: done(e.i), pct: progressPct(e.i) })).join('')}</div>`
      : items.length ? '<p class="empty">Nothing matches these filters.</p>'
        : `<div class="empty-hero small"><p>Nothing saved yet.</p><p class="muted">Press ${ICON.bookmark.replace('<svg', '<svg class="inline-icon"')} on any poster, or <b>My List</b> on a title’s page, to save it for later.</p>
          <div class="btns" style="justify-content:center"><a class="btn primary" href="/discover">${ICON.search} Find something in Discover</a></div></div>`}</div>`, { nav: 'list', scripts: ['/static/progress.js'] }))
})

// ------------------------------------------------------------------ collections
// Your own groups ("Marvel", "Christmas films"). Shared by everyone; see collections.js.
// An entry is the live item when it's in the library or known online, or its saved snapshot.
const collItem = e => find(e.id) || (e.id.startsWith('r.') ? { ...e, origin: 'remote' } : null)
function collItems (c) {
  const list = c.items.map(e => ({ e, i: collItem(e) })).filter(x => x.i && allowed(x.i))
  const yr = i => yearOf(i, ratingFor(i)) || 9999
  if (c.sort === 'year') list.sort((a, b) => yr(a.i) - yr(b.i) || a.i.title.localeCompare(b.i.title, undefined, { numeric: true }))
  else if (c.sort === 'title') list.sort((a, b) => a.i.title.localeCompare(b.i.title, undefined, { numeric: true }))
  else if (c.sort === 'added') list.sort((a, b) => b.e.at - a.e.at)
  else if (c.sort === 'rating') list.sort((a, b) => (ratingFor(b.i)?.rating || 0) - (ratingFor(a.i)?.rating || 0))
  return list
}
const collLink = c => `/collections/${c.id}`
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`

// A tile: up to four posters, then the name
function collTile (c, items = collItems(c).map(x => x.i)) {
  const covers = items.map(coverUrl).filter(Boolean).slice(0, 4)
  const art = covers.length >= 4
    ? `<div class="coll-art four">${covers.map(u => `<img src="${esc(u)}" alt="" loading="lazy">`).join('')}</div>`
    : covers.length ? `<div class="coll-art"><img src="${esc(covers[0])}" alt="" loading="lazy"></div>`
      : `<div class="coll-art"><div class="ph" style="--h:${hue(c.name)}"><span>${esc(c.name)}</span></div></div>`
  return `<a class="coll-tile" href="${collLink(c)}">${art}<div class="card-title">${esc(c.name)}</div><div class="card-sub">${plural(items.length, 'title')}</div></a>`
}

// The next thing to play in a collection: the first one not finished, in its order
function collNext (list) {
  return list.find(x => progressPct(x.i) != null)?.i || list.find(x => !watched(x.i))?.i || null
}

function seriesSuggestions () {
  const films = shown().filter(i => i.type === 'video' || i.type === 'auto')
  return collections.suggest(films)
}

app.get('/collections', (req, res) => {
  const list = collections.all()
  const sugg = seriesSuggestions().slice(0, 12)
  const notice = req.query.done ? `<p class="notice">${esc(String(req.query.done).slice(0, 200))}</p>` : ''
  const newForm = `<form method="post" action="/collections/new" class="inline-form coll-new">${csrfField}<input name="name" placeholder="New collection, e.g. Christmas films" aria-label="Name of the new collection" maxlength="80" required><button class="small">${ICON.plus} Create</button></form>`
  const suggHtml = sugg.length ? `<section class="coll-sugg"><h2>Film series in your library</h2><p class="muted small">Found by their titles. Make one a collection and it plays in release order.</p>
    <ul class="t-list">${sugg.map(g => `<li><div class="t-file"><b>${esc(g.name)}</b><span class="muted small">${g.items.slice(0, 6).map(i => esc(i.title)).join(' · ')}${g.items.length > 6 ? ` · and ${g.items.length - 6} more` : ''}</span></div>
      <div class="t-act"><form method="post" action="/collections/suggested">${csrfField}<input type="hidden" name="name" value="${esc(g.name)}"><input type="hidden" name="ids" value="${esc(g.items.map(i => i.id).join(','))}"><button class="small">Make collection</button></form>
      <form method="post" action="/collections/dismiss">${csrfField}<input type="hidden" name="key" value="${esc(g.key)}"><button class="ghost small">Not a series</button></form></div></li>`).join('')}</ul></section>` : ''
  res.send(page('Collections', `<div class="browse"><h1>Collections</h1>
    <p class="muted">Your own groups of films, shows, music and books. Everyone in the house sees them. Add things from a title’s page with <b>${ICON.plus.replace('<svg', '<svg class="inline-icon"')} Collection</b>.</p>${notice}
    ${newForm}
    ${list.length ? `<div class="grid coll-grid">${list.map(c => collTile(c)).join('')}</div>` : '<p class="empty">No collections yet.</p>'}
    ${suggHtml}</div>`, { nav: 'collections' }))
})

app.get('/collections/:id', (req, res) => {
  const c = collections.get(req.params.id)
  if (!c) return res.status(404).send(errorPage('That collection doesn’t exist any more.', '/collections'))
  const list = collItems(c)
  const items = list.map(x => x.i)
  const editing = req.query.edit === '1'
  const next = collNext(list)
  const nextLabel = next ? (progressPct(next) != null ? `Resume ${next.title}` : list[0]?.i === next ? 'Play' : `Play ${next.title}`) : ''
  const sortForm = `<form method="post" action="${collLink(c)}/edit" class="coll-sort" data-auto>${csrfField}<label class="muted small">Order <select name="sort">${Object.entries(collections.SORTS).map(([k, l]) => `<option value="${k}"${c.sort === k ? ' selected' : ''}>${l}</option>`).join('')}</select></label><button class="ghost small apply">Apply</button></form>`
  const sub = i => [yearOf(i, ratingFor(i)) || '', watched(i) ? 'Watched' : ''].filter(Boolean).join(' · ')
  const head = `<div class="coll-head"><div><p class="kicker">Collection</p><h1>${esc(c.name)}</h1><p class="muted">${plural(items.length, 'title')}${c.home ? ' · on Home' : ''}</p></div>
    <div class="btns">${next ? `<a class="btn primary" href="/item/${next.id}/start">${ICON.play} ${esc(nextLabel)}</a>` : ''}<a class="btn" href="${collLink(c)}${editing ? '' : '?edit=1'}">${editing ? 'Done' : 'Edit'}</a></div></div>`
  if (!editing) {
    return res.send(page(c.name, `<div class="browse">${head}${items.length > 1 ? sortForm : ''}
      ${items.length ? `<div class="grid">${items.map(i => card(i, { square: allSquare(items), sub: sub(i), pct: progressPct(i) })).join('')}</div>`
        : `<div class="empty-hero small"><p>Nothing in it yet.</p><p class="muted">Open any title and press <b>Collection</b> to add it here.</p><div class="btns" style="justify-content:center"><a class="btn" href="/">Browse your library</a><a class="btn" href="/discover">${ICON.search} Discover</a></div></div>`}</div>`,
    { nav: 'collections', scripts: ['/static/progress.js'] }))
  }
  const post = (action, fields, label, cls = 'ghost small', confirm = '') => `<form method="post" action="${action}"${confirm ? ` onsubmit="return confirm(${esc(JSON.stringify(confirm))})"` : ''}>${csrfField}${Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(String(v))}">`).join('')}<button class="${cls}">${label}</button></form>`
  const order = items.map(i => i.id).join(',')
  const rows = list.map(({ i }, n) => `<li><div class="t-file"><a href="/item/${i.id}"><b>${esc(i.title)}</b></a><span class="muted small">${esc([yearOf(i, ratingFor(i)) || '', i.origin === 'remote' ? 'online' : typeLabel(i)].filter(Boolean).join(' · '))}</span></div>
    <div class="t-act">${post(`${collLink(c)}/move`, { item: i.id, dir: -1, order }, '↑', 'ghost small icon-only' + (n === 0 ? ' hide' : ''))}${post(`${collLink(c)}/move`, { item: i.id, dir: 1, order }, '↓', 'ghost small icon-only' + (n === list.length - 1 ? ' hide' : ''))}${post(`${collLink(c)}/take`, { item: i.id, back: 'edit' }, 'Remove')}</div></li>`).join('')
  res.send(page(c.name, `<div class="browse narrow-browse">${head}
    <form method="post" action="${collLink(c)}/edit" class="coll-edit">${csrfField}
      <label>Name <input name="name" value="${esc(c.name)}" maxlength="80" required></label>
      <label class="check"><input type="checkbox" name="home" value="1"${c.home ? ' checked' : ''}> Show as a row on Home</label>
      <input type="hidden" name="homeField" value="1"><button class="small">Save</button></form>
    ${rows ? `<h2 class="small-h">In this collection <span class="muted small">moving one switches the order to “Your order”</span></h2><ul class="t-list">${rows}</ul>` : '<p class="muted">Nothing in it yet.</p>'}
    <div class="item-actions">${post(`${collLink(c)}/delete`, {}, 'Delete collection', 'ghost small danger', `Delete the collection “${c.name}”? The titles in it stay in your library.`)}<span class="muted small">Deleting only removes the group. Nothing is taken out of your library.</span></div></div>`, { nav: 'collections' }))
})

app.post('/collections/new', checkCsrf, (req, res) => {
  const item = req.body.item ? find(String(req.body.item)) : null
  const c = collections.create(req.body.name, { items: item ? [item] : [] })
  if (!c) return res.redirect(item ? `/item/${item.id}` : '/collections')
  res.redirect(item ? `/item/${item.id}?coll=${encodeURIComponent(c.id)}` : collLink(c))
})
app.post('/collections/suggested', checkCsrf, (req, res) => {
  const items = String(req.body.ids || '').split(',').map(find).filter(Boolean)
  const c = items.length ? collections.create(req.body.name, { sort: 'year', items }) : null
  artworkSoon()
  res.redirect(c ? collLink(c) : '/collections')
})
app.post('/collections/dismiss', checkCsrf, (req, res) => { collections.dismiss(String(req.body.key || '')); res.redirect('/collections') })

// Add to / take out of a collection from a title's page
app.post('/collections/toggle', checkCsrf, async (req, res) => {
  const c = collections.get(String(req.body.c || ''))
  const item = find(String(req.body.item || ''))
  if (!c || !item) return res.redirect(item ? `/item/${item.id}` : '/collections')
  if (collections.has(c, item.id)) collections.take(c, item.id)
  else collections.add(c, item)
  res.redirect(`/item/${item.id}?manage=1&coll=${encodeURIComponent(c.id)}`)
})

const collOr404 = (req, res) => { const c = collections.get(req.params.id); if (!c) res.redirect('/collections'); return c }
app.post('/collections/:id/edit', checkCsrf, (req, res) => {
  const c = collOr404(req, res); if (!c) return
  collections.update(c, { name: req.body.name, sort: req.body.sort, home: req.body.homeField ? req.body.home === '1' : null })
  res.redirect(collLink(c) + (req.body.sort ? '' : '?edit=1'))
})
app.post('/collections/:id/take', checkCsrf, (req, res) => {
  const c = collOr404(req, res); if (!c) return
  collections.take(c, String(req.body.item || ''))
  res.redirect(collLink(c) + (req.body.back === 'edit' ? '?edit=1' : ''))
})
app.post('/collections/:id/move', checkCsrf, (req, res) => {
  const c = collOr404(req, res); if (!c) return
  // the order on screen (it may be sorted by year), so moving works from what you see
  const order = String(req.body.order || '').split(',').filter(id => collections.has(c, id))
  collections.move(c, String(req.body.item || ''), Number(req.body.dir), order.length ? order : null)
  res.redirect(collLink(c) + '?edit=1')
})
app.post('/collections/:id/delete', checkCsrf, (req, res) => {
  const c = collOr404(req, res); if (!c) return
  collections.remove(c)
  res.redirect(`/collections?done=${encodeURIComponent(`Deleted the collection “${c.name}”.`)}`)
})

// The "Collection" button on a title's page
function collPicker (item, openId) {
  if (item.live) return ''
  const list = collections.all()
  const inIt = collections.of(item.id)
  const rowsC = list.map(c => {
    const on = collections.has(c, item.id)
    return `<form method="post" action="/collections/toggle">${csrfField}<input type="hidden" name="c" value="${c.id}"><input type="hidden" name="item" value="${esc(item.id)}"><button class="ghost coll-opt${on ? ' on' : ''}" aria-pressed="${on}"><span class="tick">${on ? '✓' : ''}</span>${esc(c.name)}<span class="muted small">${c.items.length}</span></button></form>`
  }).join('')
  return `<details class="coll-pick"${openId ? ' open' : ''}><summary class="btn">${ICON.plus} Collection${inIt.length ? ` <span class="count">${inIt.length}</span>` : ''}</summary>
    <div class="coll-menu">${rowsC}<form method="post" action="/collections/new" class="coll-new-mini">${csrfField}<input type="hidden" name="item" value="${esc(item.id)}"><input name="name" placeholder="New collection" aria-label="New collection name" maxlength="80" required><button class="small">Add</button></form></div></details>`
}
const collChips = item => { const l = collections.of(item.id); return l.length ? `<p class="coll-in muted small">In ${l.map(c => `<a href="${collLink(c)}">${esc(c.name)}</a>`).join(', ')}</p>` : '' }

app.post('/api/progress', express.json({ limit: '4kb' }), inProfile, (req, res) => {
  if (req.get('x-csrf') !== csrf) return res.sendStatus(403)
  const { id, idx, pos, dur, cfi, pct } = req.body || {}
  if (!find(id) || !Number.isInteger(idx) || idx < 0) return res.sendStatus(400)
  const entry = {}
  if (Number.isFinite(pos) && Number.isFinite(dur) && dur > 0) { entry.pos = Math.max(0, pos); entry.dur = dur }
  if (typeof cfi === 'string' && cfi.length < 500) entry.cfi = cfi
  if (Number.isFinite(pct)) entry.pct = Math.min(Math.max(pct, 0), 1)
  const prev = P()[id] || { files: {} }
  const prevPct = filePct(prev.files?.[idx])
  P()[id] = { idx, at: Date.now(), files: { ...prev.files, [idx]: { ...prev.files[idx], ...entry } } } // watching again brings it back to Continue
  saveProgress()
  if (entry.pos != null || entry.pct != null) watchLog.heard(meProfile().id, find(id), idx, entry, prevPct)
  if (timeUp()) return res.json({ over: true, name: meProfile().name })
  res.sendStatus(204)
})

// Take something off Continue (it comes back when you watch it again). Your place is kept.
app.post('/api/continue', express.json({ limit: '1kb' }), inProfile, (req, res) => {
  if (req.get('x-csrf') !== csrf) return res.sendStatus(403)
  const p = P()[String(req.body?.id || '')]
  if (!p) return res.sendStatus(404)
  if (req.body.hide === false) delete p.hidden
  else p.hidden = true
  saveProgress()
  res.json({ hidden: !!p.hidden })
})
app.post('/item/:id/continue', checkCsrf, inProfile, (req, res) => {
  const id = req.params.id
  const p = P()[id]
  if (p) { if (req.body.forget === '1') delete P()[id]; else p.hidden = true; saveProgress() }
  res.redirect(`/item/${encodeURIComponent(id)}`)
})

// ------------------------------------------------------------------ stats
const fmtDur = s => { s = Math.round(s || 0); if (s < 60) return s ? '<1m' : '0m'; const h = Math.floor(s / 3600); const m = Math.round(s / 60) % 60; return h ? `${h}h${m ? ` ${m}m` : ''}` : `${Math.round(s / 60)}m` }
const RANGES = { week: 'This week', month: 'This month', year: 'This year', all: 'All time' }
const RANGE_NOTE = { week: 'last 7 days', month: 'last 30 days', year: 'last 12 months', all: 'since stats began' }

// Film, TV, music or book, also for things no longer in the library
function statKind (id, e) {
  const i = find(id)
  const type = i?.type || e?.type
  if (type === 'book') return 'book'
  if (type === 'audio') return 'audio'
  const paths = i ? knownPaths(i) : null
  const many = paths ? videoRows(paths).length > 1 : Object.keys(e?.files || {}).length > 1
  return many ? 'tv' : 'film'
}
const KIND_LABEL = { film: 'Films', tv: 'TV', audio: 'Music & audio', book: 'Books' }

function hbars (rows, { label = r => esc(r.label), value = r => fmtDur(r.v) } = {}) {
  const max = Math.max(...rows.map(r => r.v), 1)
  return `<ul class="hbars">${rows.map(r => `<li><span class="hb-label">${label(r)}</span><span class="hb-track"><i style="width:${Math.max(1.5, r.v / max * 100).toFixed(1)}%"></i></span><span class="hb-val">${value(r)}</span></li>`).join('')}</ul>`
}

// Time per day (week/month) or per month (year/all), as columns with a hover label, plus a table
function timeChart (sum, range) {
  const cols = []
  if (range === 'week' || range === 'month') {
    const n = range === 'week' ? 7 : 30
    for (let k = n - 1; k >= 0; k--) {
      const t = Date.now() - k * 86400_000
      const key = watchLog.dayKey(t)
      const d = new Date(t)
      cols.push({ v: sum.perDay[key] || 0, name: d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }), tick: range === 'week' ? d.toLocaleDateString('en-GB', { weekday: 'short' }) : (k % 5 === 0 ? String(d.getDate()) : '') })
    }
  } else {
    const months = {}
    for (const [day, v] of Object.entries(sum.perDay)) months[day.slice(0, 7)] = (months[day.slice(0, 7)] || 0) + v
    const keys = Object.keys(months).sort()
    const now = new Date()
    let n = range === 'year' ? 12 : Math.min(36, Math.max(6, keys.length ? (now.getFullYear() - Number(keys[0].slice(0, 4))) * 12 + now.getMonth() + 1 - Number(keys[0].slice(5, 7)) + 1 : 6))
    for (let k = n - 1; k >= 0; k--) {
      const d = new Date(now.getFullYear(), now.getMonth() - k, 1)
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
      cols.push({ v: months[key] || 0, name: d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }), tick: n <= 12 || k % 3 === 0 ? d.toLocaleDateString('en-GB', { month: 'short' }) : '' })
    }
  }
  const max = Math.max(...cols.map(c => c.v), 1)
  const top = Math.max(...cols.map(c => c.v))
  return `<div class="vchart" style="--n:${cols.length}" role="img" aria-label="Time watched ${range === 'week' || range === 'month' ? 'each day' : 'each month'}">
    <div class="vc-grid"><span>${fmtDur(top)}</span></div>
    <div class="vc-cols">${cols.map(c => `<div class="vc-col" tabindex="0"><i style="height:${c.v ? Math.max(2, c.v / max * 100).toFixed(1) : 0}%"></i><span class="vc-tip"><b>${fmtDur(c.v)}</b> ${esc(c.name)}</span></div>`).join('')}</div>
    <div class="vc-ticks">${cols.map(c => `<span>${esc(c.tick)}</span>`).join('')}</div></div>
    <details class="vc-table"><summary class="muted small">Show as a table</summary><table><tbody>${cols.filter(c => c.v).map(c => `<tr><td>${esc(c.name)}</td><td>${fmtDur(c.v)}</td></tr>`).join('') || '<tr><td>Nothing yet</td></tr>'}</tbody></table></details>`
}

app.get('/stats', (req, res) => {
  const range = RANGES[req.query.range] ? req.query.range : 'month'
  const person = profileById(String(req.query.who || '')) || meProfile()
  for (const p of profiles) watchLog.backfill(p.id, storeOf(p.id).progress, find)
  const sum = watchLog.summary(person.id, range)
  const q = (o = {}) => `/stats?${new URLSearchParams({ who: person.id, range, ...o })}`
  const tabs = `<nav class="t-tabs">${Object.entries(RANGES).map(([k, l]) => `<a href="${q({ range: k })}"${k === range ? ' class="on"' : ''}>${l}</a>`).join('')}</nav>`
  const people = profiles.length > 1 ? `<div class="stat-people">${profiles.map(p => `<a href="${q({ who: p.id })}"${p === person ? ' class="on" aria-current="true"' : ''}>${avatar(p)}<span>${esc(p.name)}</span></a>`).join('')}</div>` : ''

  // finished things, by kind
  const doneBy = { film: new Set(), tv: 0, audio: 0, book: new Set() }
  for (const d of sum.done) {
    const k = statKind(d.id, sum.items[d.id])
    if (k === 'film' || k === 'book') doneBy[k].add(d.id); else doneBy[k]++
  }
  const daysActive = Object.values(sum.perDay).filter(v => v > 0).length
  const tiles = [
    ['Time watched', fmtDur(sum.total), `${RANGE_NOTE[range]}${daysActive ? ` · on ${daysActive} day${daysActive === 1 ? '' : 's'}` : ''}`],
    ['Films finished', doneBy.film.size, ''],
    ['Episodes finished', doneBy.tv, ''],
    ['Days in a row', sum.streak, sum.streak ? 'keep it going' : 'watch something today'],
    ...(doneBy.book.size || doneBy.audio ? [['Books finished', doneBy.book.size, ''], ['Tracks played', doneBy.audio, 'to the end']] : [])
  ].map(([l, v, s]) => `<div class="stat-tile"><span class="muted small">${l}</span><b>${v}</b>${s ? `<span class="muted small">${s}</span>` : ''}</div>`).join('')

  const top = Object.entries(sum.perItem).sort((a, b) => b[1] - a[1])
  const topCards = top.map(([id, v]) => ({ i: find(id), v })).filter(x => x.i).slice(0, 12)
  const kinds = {}
  for (const [id, v] of top) { const k = statKind(id, sum.items[id]); kinds[k] = (kinds[k] || 0) + v }
  const genres = {}
  for (const [id, v] of top) { const i = find(id); for (const g of ratingFor(i || {})?.genres || []) genres[g] = (genres[g] || 0) + v }
  const genreRows = Object.entries(genres).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([g, v]) => ({ label: g, v }))
  const kindRows = Object.entries(kinds).sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ label: KIND_LABEL[k], v }))
  const everyone = profiles.length > 1 ? profiles.map(p => {
    const s = p === person ? sum : watchLog.summary(p.id, range)
    const best = Object.entries(s.perItem).sort((a, b) => b[1] - a[1]).map(([id]) => find(id)).find(Boolean)
    return { p, v: s.total, best }
  }).sort((a, b) => b.v - a.v) : []
  const youAll = watchLog.summary(person.id, 'all').total

  const body = !youAll
    ? `<div class="empty-hero small"><p>Nothing watched yet.</p><p class="muted">Stats fill in as ${person === meProfile() ? 'you watch' : esc(person.name) + ' watches'}: time spent, what’s watched most, favourite genres.</p><div class="btns" style="justify-content:center"><a class="btn primary" href="/">Find something to watch</a></div></div>`
    : `<div class="stat-tiles">${tiles}</div>
      ${sum.total ? `<section class="stat-sec"><h2>Time watched</h2>${timeChart(sum, range)}</section>
      ${topCards.length ? `<section class="stat-sec"><h2>Watched most</h2><div class="grid">${topCards.map(({ i, v }) => card(i, { square: allSquare(topCards.map(x => x.i)), sub: fmtDur(v) })).join('')}</div></section>` : ''}
      <div class="stat-two">${kindRows.length > 1 ? `<section class="stat-sec"><h2>What kind</h2>${hbars(kindRows)}</section>` : ''}
      ${genreRows.length ? `<section class="stat-sec"><h2>Favourite genres</h2>${hbars(genreRows)}<p class="muted small">From IMDb genres, by time watched.</p></section>` : ''}</div>`
      : `<p class="empty">Nothing watched ${range === 'all' ? 'yet' : 'in this time'}. <a class="link" href="${q({ range: 'all' })}">See all time →</a></p>`}`
  const house = everyone.length ? `<section class="stat-sec"><h2>Everyone <span class="muted small">${RANGES[range].toLowerCase()}</span></h2>${hbars(everyone.map(e => ({ ...e, label: e.p.name })), {
    label: e => `<a href="${q({ who: e.p.id })}">${avatar(e.p)} ${esc(e.p.name)}</a>${e.best ? `<span class="muted small hb-sub">most: ${esc(e.best.title)}</span>` : ''}`
  })}</section>` : ''
  res.send(page('Stats', `<div class="browse narrow-browse stats-page"><h1>${person === meProfile() ? 'Your stats' : `${esc(person.name)}’s stats`}</h1>
    <p class="muted">Time counts only what was actually played. Skipping ahead or leaving something paused doesn’t count.</p>
    ${people}${tabs}${body}${house}</div>`, { nav: 'stats' }))
})

function markOpened (item, idx) {
  const prev = P()[item.id] || { files: {} }
  P()[item.id] = { idx, at: Date.now(), files: { ...prev.files, [idx]: { pct: 0.01, ...prev.files[idx] } } }
  saveProgress()
}

// Play every audio file in order (albums, audiobooks)
app.get('/item/:id/play', async (req, res) => {
  const item = await loadItem(req, res)
  if (!item) return
  let files
  try { files = await getFiles(item) } catch { return res.redirect(`/item/${item.id}`) }
  const tracks = indexed(files).filter(r => r.k === 'audio' && !r.f.missing).sort(byPath)
  if (!tracks.length) return res.redirect(`/item/${item.id}`)
  const cover = coverUrl(item)
  // Pick up where you left off: the last track you were on, at the same spot
  const prog = P()[item.id]
  const startAt = Math.max(0, tracks.findIndex(r => r.idx === prog?.idx))
  const sp = prog?.files?.[tracks[startAt].idx]
  const startPos = sp?.dur && sp.pos / sp.dur < 0.97 ? sp.pos : 0
  res.send(page(item.title, `<section class="album" style="--h:${hue(item.title)}">
    ${cover ? `<div class="hero-bg" style="background-image:url('${esc(cover)}')"></div>` : '<div class="hero-bg ph-bg"></div>'}
    <div class="album-body"><div class="album-art">${cover ? `<img src="${esc(cover)}" alt="">` : `<div class="ph" style="--h:${hue(item.title)}"><span>${esc(item.title)}</span></div>`}</div>
    <div class="album-side"><a class="back" href="/item/${item.id}">${ICON.back} ${esc(item.title)}</a>
    <p class="kicker">Now playing <span id="trackno" class="muted"></span></p><h1 id="now">${esc(item.title)}</h1>
    <audio id="playlist-player" controls autoplay data-id="${item.id}" data-album="${esc(item.title)}" data-art="${esc(cover || '')}" data-start="${startAt}" data-pos="${startPos}"></audio>
    <div class="player-tools album-tools">
      <button type="button" class="tool" id="pl-prev" aria-label="Previous track" title="Previous">${ICON.prev}</button>
      <button type="button" class="tool" id="pl-next" aria-label="Next track" title="Next">${ICON.next}</button>
      <button type="button" class="tool" id="pl-shuffle" aria-pressed="false" title="Shuffle">Shuffle</button>
      <button type="button" class="tool speed" id="speed" title="Playback speed">1×</button></div>
    <ol class="eps playlist">${tracks.map(({ f, idx }, n) => `<li><a href="/stream/${item.id}/${idx}" data-src="/stream/${item.id}/${idx}" data-idx="${idx}">
      <span class="num">${n + 1}</span><span class="ep"><span class="ep-title">${esc(niceName(f.path))}</span></span></a></li>`).join('')}</ol>
    </div></div></section>`, { scripts: ['/static/progress.js', '/static/playlist.js'] }))
})

// Where ffmpeg reads a file from: straight off disk, or through our own stream URL
function ffInput (item, files, idx) {
  const local = item.origin === 'folder' || item.origin === 'upload'
  const f = files[idx]
  return {
    key: `${item.id}/${idx}`,
    local,
    ext: ext(f.name),
    input: local ? path.join(item.dir, f.path) : item.origin === 'remote' && f.url ? f.url : `http://${selfHost.includes(':') ? `[${selfHost}]` : selfHost}:${PORT}/stream/${encodeURIComponent(item.id)}/${idx}`,
    headers: local || (item.origin === 'remote' && f.url) ? null : { 'X-Internal': INTERNAL }
  }
}

// Can the browser play it as is? Asks ffprobe (cached); gives up quietly after a few seconds
async function playCompat (item, files, idx) {
  if (kind(files[idx].name) !== 'video' || item.live) return 'yes'
  const src = ffInput(item, files, idx)
  try {
    const info = await Promise.race([transcode.probe(src), new Promise((resolve, reject) => setTimeout(() => reject(new Error('slow')), 4000))])
    return transcode.compat(info, src.ext)
  } catch { return 'unknown' }
}

// What the quality picker needs: how big the file's stream is, and where you're watching from
// ("here" this computer, "home" Wi-Fi, "away" through Tailscale or another proxy)
const whereFrom = req => fromHere(req) ? 'here' : tailscale.isTailscaleIp(req.socket.remoteAddress) || req.headers['x-forwarded-for'] || req.headers['tailscale-user-login'] ? 'away' : 'home'
async function playMedia (item, files, idx, req) {
  const out = { compat: 'yes', bitrate: 0, height: 0, where: whereFrom(req) }
  if (kind(files[idx].name) !== 'video' || item.live) return out
  const src = ffInput(item, files, idx)
  try {
    const info = await Promise.race([transcode.probe(src), new Promise((resolve, reject) => setTimeout(() => reject(new Error('slow')), 4000))])
    out.compat = transcode.compat(info, src.ext)
    out.bitrate = info.bitrate || (info.duration && files[idx].length ? Math.round(files[idx].length * 8 / info.duration) : 0)
    out.height = info.video?.height || 0
  } catch { out.compat = 'unknown' }
  return out
}

// Everything the player needs for one file; also sent as JSON when the next episode
// loads in place (so fullscreen and the "allowed to play" state carry over)
function playInfo (item, files, idx) {
  const f = files[idx]
  const k = kind(f.name)
  const fp = P()[item.id]?.files?.[idx] || {}
  const tracks = [
    ...sidecarSubs(files, idx).map(({ s, i }) => ({ src: `/subs/${item.id}/${i}`, label: path.basename(s.name) })),
    ...subs.tracks(item.id, idx).map(t => ({ src: `/gensubs/${item.id}/${t.name}`, label: t.label, lang: t.lang && t.lang !== 'und' ? t.lang : '' }))
  ].slice(0, 20)
  const same = indexed(files).filter(r => r.k === k && !r.f.missing).sort(byPath)
  const at = same.findIndex(r => r.idx === idx)
  const prev = at > 0 ? same[at - 1] : null
  let next = null
  if (k === 'video') {
    const n = episodeAfter(item, idx, files.map(x => x.path))
    if (n && n.idx != null) next = { id: n.item.id, idx: n.idx, title: n.name, label: epLabel(n.ep), url: `/item/${n.item.id}/view/${n.idx}`, art: coverUrl(n.item) || '' }
  } else if (same[at + 1]) {
    const r = same[at + 1]
    next = { id: item.id, idx: r.idx, title: niceName(r.f.name), label: '', url: `/item/${item.id}/view/${r.idx}`, art: '' }
  }
  const ep = k === 'video' && (same.length > 1 || showKey(item.title)) ? (same.length > 1 ? epOf(f.path) : parseEp(f.path)) || parseEp(item.title.replace(/ /g, '.')) : null
  const intro = k === 'video' && (ep || memberOf(item)) ? introFor(item) : null
  return {
    id: item.id,
    idx,
    kind: k,
    src: `/stream/${item.id}/${idx}`,
    url: `/item/${item.id}/view/${idx}`,
    title: niceName(f.name),
    label: epLabel(ep),
    heading: ep && !/\bs\d+\s*e\d+|\b\d+x\d+/i.test(niceName(f.name)) ? `${epLabel(ep)} · ${niceName(f.name)}` : niceName(f.name),
    show: item.title,
    back: `/item/${item.id}`,
    art: coverUrl(item) || '',
    start: fp.dur && fp.pos / fp.dur < 0.95 ? fp.pos : 0,
    tracks,
    prev: prev ? `/item/${item.id}/view/${prev.idx}` : '',
    next,
    intro: intro ? { start: intro.start, end: intro.end } : null,
    series: k === 'video' && !next && !!(memberOf(item) || seriesOf(item.title)), // the player asks /api/next for the next episode
    party: !CLOUD && !item.live,
    hls: k === 'video' && !item.live && !CLOUD ? `/hls/${item.id}/${idx}/index.m3u8` : '',
    note: [item.origin === 'torrent' && f.progress < 1 ? 'Starts after the first few pieces arrive. Skipping ahead fetches that part first.' : '',
      ''].filter(Boolean).join(' ')
  }
}

// ------------------------------------------------------------------ cast to TV (see cast.js)
const CAST_FILE = path.join(DATA, 'cast.json')
cast.setManual(readJson(CAST_FILE, { manual: [] }).manual)

// The address a TV uses to reach us: ours on the same home network as the TV
function addressFor (host) {
  const nets = Object.values(os.networkInterfaces()).flat().filter(a => a && a.family === 'IPv4' && !a.internal)
  const toNum = ip => ip.split('.').reduce((n, x) => (n << 8) + Number(x), 0) >>> 0
  const same = nets.find(a => a.netmask && ((toNum(a.address) & toNum(a.netmask)) >>> 0) === ((toNum(host) & toNum(a.netmask)) >>> 0))
  const ip = same?.address || lanUrls()[0]?.replace(/^https?:\/\/|:\d+.*$/g, '') || '127.0.0.1'
  return `http://${ip}:${PORT}/c/${CAST_TOKEN}`
}
const castCsrf = (req, res, next) => (req.get('x-csrf') === csrf ? next() : res.sendStatus(403))

app.get('/api/cast/devices', async (req, res) => {
  const list = await cast.discover({ fresh: req.query.fresh === '1' })
  res.json({ devices: list.map(d => ({ id: d.id, name: d.name, kind: d.kind, model: d.model })) })
})
app.post('/api/cast/add', express.json({ limit: '2kb' }), inProfile, castCsrf, async (req, res) => {
  try {
    const d = await cast.addManual(req.body?.addr)
    fs.writeFileSync(CAST_FILE, JSON.stringify({ manual: cast.manualList() }))
    res.json({ device: { id: d.id, name: d.name, kind: d.kind, model: d.model } })
  } catch (err) { res.status(400).json({ error: err.message }) }
})
app.post('/api/cast/play', express.json({ limit: '2kb' }), inProfile, castCsrf, async (req, res) => {
  const { device, id } = req.body || {}
  const idx = Number(req.body?.idx)
  const item = find(id)
  const dev = (await cast.discover()).find(d => d.id === device)
  if (!item || !dev) return res.status(404).json({ error: dev ? 'Not found' : 'That TV isn’t around any more. Search again.' })
  let files
  try { files = await getFiles(item) } catch { return res.status(504).json({ error: 'Couldn’t open the file' }) }
  const f = files[idx]
  if (!f || !['video', 'audio'].includes(kind(f.name))) return res.status(404).json({ error: 'Not found' })
  const base = addressFor(dev.host)
  const info = playInfo(item, files, idx)
  const compat = await playCompat(item, files, idx)
  const cover = coverUrl(item)
  try {
    markOpened(item, idx)
    await cast.play(device, {
      ref: { id: item.id, idx },
      url: base + info.src,
      hlsUrl: kind(f.name) === 'video' ? base + `/hls/${item.id}/${idx}/index.m3u8` : '',
      contentType: MIME[ext(f.name)] || 'video/mp4',
      compat: kind(f.name) === 'audio' ? 'yes' : compat,
      title: info.heading,
      subtitle: item.title,
      image: cover ? (cover.startsWith('/') ? base + cover : cover) : '',
      subtitles: info.tracks.map(t => ({ url: base + t.src, label: t.label, lang: t.lang })),
      duration: P()[item.id]?.files?.[idx]?.dur || 0,
      at: Number(req.body?.at) || 0
    })
    res.json(await cast.status(device))
  } catch (err) {
    res.status(502).json({ error: err.message || 'Couldn’t reach the TV' })
  }
})
app.post('/api/cast/control', express.json({ limit: '2kb' }), inProfile, castCsrf, async (req, res) => {
  try { res.json(await cast.control(req.body?.device, req.body?.action, req.body?.value)) } catch (err) { res.status(502).json({ error: err.message }) }
})
app.post('/api/cast/stop', express.json({ limit: '2kb' }), inProfile, castCsrf, async (req, res) => {
  const st = await cast.status(req.body?.device).catch(() => ({}))
  await cast.stop(req.body?.device).catch(() => {})
  res.json(st)
})
app.get('/api/cast/status', async (req, res) => res.json(await cast.status(String(req.query.device || ''))))

// Connection check for picking a quality: random bytes (so nothing can compress them)
const SPEED_BYTES = crypto.randomBytes(1 << 20)
app.get('/api/speed', (req, res) => {
  const kb = Math.min(Math.max(parseInt(req.query.kb, 10) || 512, 16), 8192)
  res.set({ 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'Content-Length': kb * 1024 })
  let left = kb * 1024
  const more = () => {
    while (left > 0) {
      const n = Math.min(left, SPEED_BYTES.length); left -= n
      if (!res.write(n === SPEED_BYTES.length ? SPEED_BYTES : SPEED_BYTES.subarray(0, n))) return res.once('drain', more)
    }
    res.end()
  }
  more()
})

// Converted playback (see transcode.js): a playlist, then 6-second pieces made as they're asked for
app.get('/hls/:id/:idx/index.m3u8', async (req, res) => {
  const item = await loadItem(req, res, false)
  if (!item) return
  let files
  try { files = await getFiles(item) } catch { return res.sendStatus(504) }
  const idx = Number(req.params.idx)
  if (!files[idx] || files[idx].missing || kind(files[idx].name) !== 'video') return res.sendStatus(404)
  try {
    const q = transcode.QUALITIES.includes(req.query.q) ? req.query.q : 'orig'
    const s = await transcode.session(ffInput(item, files, idx), q)
    res.set({ 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store', 'X-Convert': transcode.describe(s) }).send(transcode.playlist(s, q === 'orig' ? '' : `?q=${q}`))
  } catch (err) {
    res.status(500).type('text').send(err.message)
  }
})
app.get('/hls/:id/:idx/:k.ts', async (req, res) => {
  const item = find(req.params.id)
  if (!item) return res.sendStatus(404)
  let files
  try { files = await getFiles(item) } catch { return res.sendStatus(504) }
  const idx = Number(req.params.idx); const k = Number(req.params.k)
  if (!files[idx] || !Number.isInteger(k) || k < 0) return res.sendStatus(404)
  try {
    const s = await transcode.session(ffInput(item, files, idx), transcode.QUALITIES.includes(req.query.q) ? req.query.q : 'orig')
    if (k >= s.bounds.length - 1) return res.sendStatus(404)
    const file = await transcode.segment(s, k)
    res.set({ 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store' }).sendFile(file)
  } catch (err) {
    res.status(500).type('text').send(err.message)
  }
})

app.get('/api/play/:id/:idx', async (req, res) => {
  let item
  try { item = await getItem(req.params.id) } catch { return res.sendStatus(502) }
  if (!item || !allowed(item)) return res.sendStatus(404)
  let files
  try { files = await getFiles(item) } catch { return res.sendStatus(504) }
  // "first": an online episode whose files weren't known yet: its first video
  const idx = req.params.idx === 'first' ? indexed(files).filter(r => r.k === 'video').sort(byPath)[0]?.idx ?? -1 : Number(req.params.idx)
  if (!files[idx] || !['video', 'audio'].includes(kind(files[idx].name))) return res.sendStatus(404)
  markOpened(item, idx)
  res.json({ ...playInfo(item, files, idx), ...await playMedia(item, files, idx, req) })
})

// The episode after this one in its series, wherever it is: the next season, your copy or a free one
// online. Asked for by the player when the download itself has nothing after this file.
async function seriesNext (item, idx) {
  const s = memberOf(item) || seriesOf(item.title)
  if (!s) return null
  const d = await withTimeout(seriesData(s.key, s.name, { guideWait: 1500 }), 15000, null)
  if (!d) return null
  const at = d.ordered.findIndex(e => e.id === item.id && (e.idx == null || e.idx === idx))
  const e = at >= 0 ? d.ordered[at + 1] : null
  if (!e) return null
  const target = find(e.id)
  return { id: e.id, idx: e.idx ?? 'first', title: e.title, label: e.episode != null ? `${e.season ? `S${e.season} ` : ''}E${e.episode}` : '', url: e.idx != null ? `/item/${e.id}/view/${e.idx}` : `/item/${e.id}/start`, art: (target && coverUrl(target)) || '' }
}
app.get('/api/next/:id/:idx', async (req, res) => {
  const item = find(req.params.id)
  if (!item) return res.json(null)
  res.json(await seriesNext(item, Number(req.params.idx)).catch(() => null))
})

// ------------------------------------------------------------------ watch together
// A shared link: everyone who opens it watches the same thing at the same moment. Play, pause,
// skipping about and moving on to the next episode happen for all. Friends need to reach this
// computer (same Wi-Fi, or Tailscale), so it's the PC version only: the web version runs on many
// separate machines that can't share a room.
const parties = new Map() // code -> { id, idx, playing, pos, at, clients: Map(clientId -> res), touched }
const partyState = r => ({ type: 'state', id: r.id, idx: r.idx, playing: r.playing, pos: r.pos, age: Date.now() - r.at, people: r.clients.size })
function partySend (r, msg, except) {
  const line = `data: ${JSON.stringify(msg)}\n\n`
  for (const [cid, res] of r.clients) if (cid !== except) { res.write(line); res.flush?.() }
}
setInterval(() => { for (const [code, r] of parties) if (!r.clients.size && Date.now() - r.touched > 6 * 3600_000) parties.delete(code) }, 600_000).unref()
app.post('/api/party', express.json({ limit: '1kb' }), inProfile, (req, res) => {
  if (CLOUD) return res.sendStatus(404)
  if (req.get('x-csrf') !== csrf) return res.sendStatus(403)
  const item = find(String(req.body?.id || ''))
  if (!item) return res.sendStatus(404)
  let code; do code = crypto.randomBytes(4).toString('hex'); while (parties.has(code))
  const idx = Number(req.body.idx) || 0
  parties.set(code, { id: item.id, idx, playing: !!req.body.playing, pos: Number(req.body.pos) || 0, at: Date.now(), clients: new Map(), touched: Date.now() })
  // a link friends can open: this computer's Wi-Fi address when you're on it here
  const host = req.get('host') || ''
  const base = /^(localhost|127\.|\[::1\])/.test(host) ? lanUrls()[0] || `http://${host}` : `${req.protocol}://${host}`
  res.json({ code, link: `${base}/item/${encodeURIComponent(item.id)}/view/${idx}?party=${code}` })
})
app.get('/api/party/:code/events', (req, res) => {
  const r = parties.get(req.params.code)
  if (!r) return res.sendStatus(404)
  const cid = String(req.query.me || '').slice(0, 20) || crypto.randomBytes(4).toString('hex')
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
  res.flushHeaders?.()
  r.clients.set(cid, res)
  r.touched = Date.now()
  res.write(`data: ${JSON.stringify(partyState(r))}\n\n`); res.flush?.()
  partySend(r, { type: 'people', people: r.clients.size }, cid)
  const ping = setInterval(() => { res.write(': ping\n\n'); res.flush?.() }, 25_000)
  req.on('close', () => {
    clearInterval(ping)
    if (r.clients.get(cid) === res) r.clients.delete(cid)
    partySend(r, { type: 'people', people: r.clients.size })
  })
})
app.post('/api/party/:code', express.json({ limit: '1kb' }), inProfile, (req, res) => {
  if (req.get('x-csrf') !== csrf) return res.sendStatus(403)
  const r = parties.get(req.params.code)
  if (!r) return res.sendStatus(404)
  const b = req.body || {}
  if (b.id && b.id !== r.id) { if (!find(String(b.id)) && !/^r\.[a-z-]+\.[A-Za-z0-9_-]+$/.test(String(b.id))) return res.sendStatus(400); r.id = String(b.id) }
  if (b.idx != null) r.idx = Number(b.idx) || 0
  r.playing = !!b.playing
  r.pos = Math.max(0, Number(b.pos) || 0)
  r.at = Date.now(); r.touched = r.at
  partySend(r, partyState(r), String(b.me || ''))
  res.sendStatus(204)
})

// "Skip intro" learns from you: skipping forward early in an episode saves that stretch for the show
app.post('/api/intro', express.json({ limit: '1kb' }), inProfile, (req, res) => {
  if (req.get('x-csrf') !== csrf) return res.sendStatus(403)
  const item = find(req.body?.id)
  const from = Number(req.body?.from); const to = Number(req.body?.to)
  if (!item || !(from >= 0 && from < 600 && to - from >= 15 && to - from <= 240)) return res.sendStatus(400)
  intros[introKey(item)] = { start: Math.round(from), end: Math.round(to), at: Date.now() }
  fs.writeFile(INTROS, JSON.stringify(intros), () => {})
  res.sendStatus(204)
})

app.get('/item/:id/view/:idx', async (req, res) => {
  const item = await loadItem(req, res)
  if (!item) return
  let files
  try { files = await getFiles(item) } catch { return res.redirect(`/item/${item.id}`) }
  const idx = Number(req.params.idx)
  const f = files[idx]
  if (!f) return res.redirect(`/item/${item.id}`)
  const src = `/stream/${item.id}/${idx}`
  const k = kind(f.name)
  const fp = P()[item.id]?.files?.[idx] || {}
  const name = niceName(f.name)
  const bar = (extra, heading = name) => `<div class="player-bar"><a class="back" id="back-link" href="/item/${item.id}">${ICON.back}<span id="back-title">${esc(item.title)}</span></a>
    <div class="player-title" id="player-title">${esc(heading)}</div>${extra || '<span></span>'}</div>`

  if (k === 'video' || k === 'audio') {
    const info = { ...playInfo(item, files, idx), ...await playMedia(item, files, idx, req) }
    const controls = `<div class="player-tools">
      <a class="tool" id="prev-link" href="${info.prev || '#'}" title="Previous" aria-label="Previous"${info.prev ? '' : ' hidden'}>${ICON.prev}</a>
      <button type="button" class="tool" id="cast-btn" title="Play on TV" aria-label="Play on TV">${ICON.cast}</button>
      <button type="button" class="tool speed" id="speed" title="Playback speed">1×</button>
      ${CLOUD || item.live ? '' : `<button type="button" class="tool" id="party-btn" title="Watch together" aria-label="Watch together">${ICON.people}<span>Together</span></button>`}
      <a class="tool" id="next-link" href="${info.next?.url || '#'}" title="Next (N)" aria-label="Next"${info.next ? '' : ' hidden'}>${ICON.next}<span>Next</span></a></div>`
    const tracks = info.tracks.map((t, n) => `<track kind="subtitles" src="${esc(t.src)}" label="${esc(t.label)}"${t.lang ? ` srclang="${esc(t.lang)}"` : ''}${n === 0 ? ' default' : ''}>`).join('')
    const attrs = `id="player" controls autoplay preload="auto"${info.compat === 'no' || info.compat === 'hevc' || info.where !== 'here' ? '' : ` src="${info.src}"`} data-info="${esc(JSON.stringify(info))}"`
    const castUi = `<div id="cast-panel" class="cast-panel" role="dialog" aria-label="Play on TV" hidden>
        <div class="cast-head"><b>Play on TV</b><button type="button" class="ghost small" id="cast-close" aria-label="Close">✕</button></div>
        <div id="cast-list" class="cast-list"></div>
        <form id="cast-add" class="cast-add"><input name="addr" placeholder="TV address, e.g. 192.168.1.50" autocomplete="off" inputmode="decimal"><button class="small">Add</button></form>
        <p class="muted small">Chromecast, Google TV and most smart TVs (DLNA: Samsung, LG, Sony…) on the same Wi-Fi as this computer.</p></div>
      <div id="casting" class="casting" hidden>
        <div class="casting-box"><p class="kicker">${ICON.cast} Playing on <span id="cast-name"></span></p>
        <h2 id="cast-title"></h2><p id="cast-state" class="muted small"></p>
        <input type="range" id="cast-seek" min="0" max="1000" value="0" aria-label="Position">
        <div class="cast-times"><span id="cast-pos">0:00</span><span id="cast-dur"></span></div>
        <div class="cast-ctrls"><button type="button" class="ghost" id="cast-back" aria-label="Back 10 seconds">−10</button><button type="button" class="btn primary" id="cast-toggle">Pause</button><button type="button" class="ghost" id="cast-fwd" aria-label="Forward 30 seconds">+30</button></div>
        <label class="cast-vol"><span class="muted small">Volume</span><input type="range" id="cast-vol" min="0" max="100" value="50"></label>
        <div class="btns"><button type="button" class="btn" id="cast-stop">Stop and watch here</button><button type="button" class="ghost small" id="cast-next-btn" hidden>Next episode</button></div></div></div>`
    const partyUi = CLOUD ? '' : `<div id="party-panel" class="cast-panel party-panel" role="dialog" aria-label="Watch together" hidden>
        <div class="cast-head"><b>Watch together</b><button type="button" class="ghost small" id="party-close" aria-label="Close">✕</button></div>
        <p class="muted small" id="party-intro">Send this link to whoever's watching with you. Play, pause and skipping happen for everyone, and the next episode too.</p>
        <div class="party-link"><input id="party-link" readonly aria-label="Link to share"><button type="button" class="small" id="party-copy">Copy</button></div>
        <p class="small"><b id="party-people">Just you so far</b></p>
        <p class="muted small">They need to be on the same Wi-Fi as this computer, or use Stream away from home (see Phone).</p></div>`
    const extras = castUi + partyUi + `<div id="upnext" class="upnext" hidden></div><button type="button" id="skip-intro" class="skip-btn" hidden>Skip intro ${ICON.next}</button><button type="button" id="next-ep" class="skip-btn" hidden>Next episode ${ICON.next}</button>`
    const body = k === 'video'
      ? `<div class="stage"><video ${attrs} playsinline>${tracks}</video>${extras}
         <div id="converting" class="converting" hidden><span class="spinner"></span><span>Converting for this device…</span></div>
         <div id="cant-play" class="cant-play" hidden><p><b>This device can’t play this file.</b></p><p class="muted small" id="cant-why">Converting it didn’t work either. Open it in VLC or another video app instead:</p>
           <div class="btns"><a class="btn primary" id="open-app" href="${info.src}">Open in another app</a><a class="btn" id="open-vlc" href="${info.src}">Open in VLC</a></div>
           <p class="muted small">No VLC? It’s free in the App Store / Play Store.</p></div></div>`
      : `<div class="stage audio-stage"><div class="album-art">${coverUrl(item) ? `<img src="${esc(coverUrl(item))}" alt="">` : `<div class="ph" style="--h:${hue(item.title)}"><span>${esc(name)}</span></div>`}</div>
         <audio ${attrs}>${tracks}</audio>${extras}</div>`
    return res.send(page(info.heading, bar(controls, info.heading) + body + `<p class="player-note" id="player-note"${info.note ? '' : ' hidden'}>${esc(info.note)}</p>`,
      { bare: true, cls: 'theater', scripts: k === 'video' ? ['/vendor/hls.min.js', '/static/progress.js', '/static/player.js'] : ['/static/progress.js', '/static/player.js'] }))
  }

  markOpened(item, idx)
  // Phone browsers often won't show a PDF inside the page, so there's always an Open button too
  if (k === 'pdf' || k === 'text') return res.send(page(name, bar(`<div class="player-tools"><a class="tool" href="${src}" target="_blank" rel="noopener">Open</a><a class="tool" href="${src}?download=1">Download</a></div>`) + `<iframe class="doc" src="${src}"></iframe>`, { bare: true, cls: 'theater' }))
  if (k === 'image') return res.send(page(name, bar() + `<div class="stage"><img class="doc-img" src="${src}" alt=""></div>`, { bare: true, cls: 'theater' }))
  if (k === 'epub') {
    const readerTools = `<div class="player-tools reader-tools"><span id="loc" class="muted small">Loading…</span>
      <button type="button" class="tool" id="font-down" aria-label="Smaller text" title="Smaller text">A−</button>
      <button type="button" class="tool" id="font-up" aria-label="Larger text" title="Larger text">A+</button>
      <button type="button" class="tool" id="theme" title="Page colour">Sepia</button></div>`
    return res.send(page(name, bar(readerTools) +
      `<div class="reader-wrap"><button id="prev" class="page-btn" aria-label="Previous page">‹</button>
      <div id="reader" data-src="${src}" data-id="${item.id}" data-idx="${idx}" data-start="${esc(fp.cfi || '')}"></div>
      <button id="next" class="page-btn" aria-label="Next page">›</button></div>`,
    { bare: true, cls: 'theater', scripts: ['/vendor/jszip.min.js', '/vendor/epub.min.js', '/static/progress.js', '/static/reader.js'] }))
  }
  res.send(page(name, bar() + `<div class="narrow-page"><p>This file type can’t be shown in the browser.</p><a class="btn primary" href="${src}?download=1">Download it</a></div>`, { bare: true, cls: 'theater' }))
})

// Streaming with HTTP range support, so players can seek
app.get('/stream/:id/:idx', async (req, res) => {
  const item = await loadItem(req, res, false)
  if (!item) return
  let files
  try { files = await getFiles(item) } catch { return res.sendStatus(504) }
  const f = files[Number(req.params.idx)]
  if (!f || f.missing) return res.sendStatus(404)
  if (f.url) return relay(req, res, f)

  const size = f.length
  let start = 0; let end = size - 1
  const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '')
  if (range && size > 0) {
    if (range[1] === '' && range[2] !== '') { start = Math.max(0, size - Number(range[2])) } else {
      start = Number(range[1] || 0)
      if (range[2]) end = Math.min(Number(range[2]), size - 1)
    }
    if (start > end || start >= size) return res.status(416).set('Content-Range', `bytes */${size}`).end()
    res.status(206).set('Content-Range', `bytes ${start}-${end}/${size}`)
  }
  res.set({
    'Accept-Ranges': 'bytes',
    'Content-Length': Math.max(end - start + 1, 0),
    'Content-Type': MIME[ext(f.name)] || 'application/octet-stream',
    'Content-Disposition': `${req.query.download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(path.basename(f.name))}`
  })
  if (req.method === 'HEAD' || size === 0) return res.end()
  const stream = f.open({ start, end })
  stream.on('error', () => res.destroy())
  res.on('close', () => stream.destroy())
  stream.pipe(res)
})

// Artwork found online (saved locally)
app.get('/art/:name', (req, res) => {
  const p = art.artPath(req.params.name)
  if (!p) return res.sendStatus(404)
  res.set('Cache-Control', 'max-age=31536000, immutable').sendFile(p, { dotfiles: 'allow' }, err => err && !res.headersSent && res.sendStatus(404))
})
app.post('/artwork/key', checkCsrf, async (req, res) => {
  try {
    await art.setTmdbKey(req.body.key)
    art.retryMissing(!!req.body.key) // with a key, redo everything for better posters and backdrops
    artworkSoon()
    res.redirect('/settings#posters')
  } catch (e) { res.status(400).send(errorPage(e.message, '/settings#posters')) }
})
app.post('/artwork/retry', checkCsrf, (req, res) => { art.retryMissing(req.body.all === '1'); artworkSoon(); res.redirect('/settings#posters') })

// Subtitles made by the app
app.get('/gensubs/:id/:name', (req, res) => {
  const p = subs.trackPath(req.params.id, req.params.name)
  if (!p) return res.sendStatus(404)
  res.type('text/vtt').sendFile(p, { dotfiles: 'allow' })
})

const LANG_FIELD = (sel = 'en') => `<select name="lang" aria-label="Spoken language">${Object.entries(subs.LANGS).map(([k, v]) => `<option value="${k}"${k === sel ? ' selected' : ''}>${esc(v)}</option>`).join('')}</select>`
const subsOpts = body => ({ lang: String(body.lang || 'en'), translate: body.translate === '1', redo: body.redo === '1' })

app.post('/item/:id/subs', checkCsrf, async (req, res) => {
  const item = await loadItem(req, res)
  if (!item) return
  subs.enqueue(item.id, item.title, subsOpts(req.body))
  res.redirect(`/item/${item.id}?manage=1#subtitles`)
})
app.post('/subs/all', checkCsrf, (req, res) => {
  const opts = subsOpts(req.body)
  for (const i of catalog) if (i.type === 'video' || i.type === 'auto') subs.enqueue(i.id, i.title, opts)
  res.redirect('/status#subtitles')
})
app.post('/subs/cancel/:job', checkCsrf, (req, res) => {
  subs.cancel(req.params.job)
  const back = String(req.body.back || '')
  res.redirect(/^\/(?!\/)/.test(back) ? back : '/status#subtitles')
})
app.post('/subs/clear', checkCsrf, (req, res) => { subs.clearFinished(); res.redirect('/status#subtitles') })
app.get('/api/subs/:id', (req, res) => { const j = subs.jobFor(req.params.id); res.json(j ? { state: j.state, text: jobText(j) } : null) })

function jobText (j) {
  const of = j.files > 1 ? ` · video ${j.file} of ${j.files}` : ''
  if (j.state === 'queued') return `Waiting in line (${subs.list().filter(x => x.state === 'queued').findIndex(x => x === j) + 1} of ${subs.list().filter(x => x.state === 'queued').length})`
  if (j.state === 'running') return j.files ? `Making subtitles${of} · ${Math.round(j.pct * 100)}%` : 'Starting…'
  if (j.state === 'done') return j.files ? `Done: ${j.done} of ${j.files} video${j.files === 1 ? '' : 's'} got subtitles` : 'Every video already had subtitles'
  // file paths in errors are just noise here: keep the file name
  if (j.state === 'failed') return `Couldn’t make subtitles: ${String(j.error || '').replace(/(?:[A-Za-z]:)?[\\/][^:]*[\\/]([^\\/:]+)/g, '$1')}`
  return 'Cancelled'
}

// Cover art for your own files
app.get('/cover/:id', (req, res) => {
  const item = find(req.params.id)
  if (!item?.coverFile || item.origin === 'torrent') return res.sendStatus(404)
  res.set('Cache-Control', 'max-age=86400').sendFile(path.join(item.dir, item.coverFile), { dotfiles: 'allow' }, err => err && !res.headersSent && res.sendStatus(404))
})

// SRT -> WebVTT so browsers can show subtitles
app.get('/subs/:id/:idx', async (req, res) => {
  const item = await loadItem(req, res, false)
  if (!item) return
  let files
  try { files = await getFiles(item) } catch { return res.sendStatus(504) }
  const f = files[Number(req.params.idx)]
  if (!f || f.missing || kind(f.name) !== 'subtitle') return res.sendStatus(404)
  let text
  if (f.url) {
    try { text = await (await fetch(f.url, { signal: AbortSignal.timeout(20_000) })).text() } catch { return res.sendStatus(502) }
  } else {
    const chunks = []
    for await (const c of f.open({})) chunks.push(c)
    text = Buffer.concat(chunks).toString('utf8')
  }
  text = text.replace(/^\uFEFF/, '').replace(/\r/g, '')
  if (!text.startsWith('WEBVTT')) text = 'WEBVTT\n\n' + text.replace(/(\d\d:\d\d:\d\d),(\d\d\d)/g, '$1.$2')
  res.type('text/vtt').send(text)
})

app.post('/item/:id/stop', checkCsrf, async (req, res) => {
  await stopTorrent(req.params.id, true)
  res.redirect('/')
})

app.post('/item/:id/delete', checkCsrf, async (req, res) => {
  const item = find(req.params.id)
  if (item) await removeFromLibrary(item)
  res.redirect('/')
})
async function removeFromLibrary (item) {
  {
    if (item.origin === 'torrent') {
      await stopTorrent(item.id, true)
      if (item.source.startsWith(TORRENTS)) fs.rmSync(item.source, { force: true })
    }
    // Only files uploaded through this app are deleted. Folder items just leave the library.
    if (item.origin === 'upload' && path.dirname(item.dir) === UPLOADS) fs.rmSync(item.dir, { recursive: true, force: true })
    const alt = item.origin === 'remote' ? null : versionsOf(item).find(v => v !== item && inLibrary(v.id))
    catalog = catalog.filter(i => i.id !== item.id)
    if (item.origin !== 'remote') { if (alt) collections.replace(item.id, alt); else collections.forget(item.id) }
    subs.removeItem(item.id)
    for (const st of allStores()) {
      if (item.origin !== 'remote' && st.watchlist.some(w => w.id === item.id)) { st.watchlist = st.watchlist.filter(w => w.id !== item.id); saveWatchlist(st) }
      if (st.progress[item.id]) { delete st.progress[item.id]; saveProgress(st) }
    }
    save()
  }
}

// ------------------------------------------------------------------ online sources
const licenseLabel = l => {
  const m = /creativecommons\.org\/(licenses|publicdomain)\/([a-z-]+)/i.exec(l)
  if (m) return m[1] === 'publicdomain' || /publicdomain|zero/.test(m[2]) ? 'Public domain' : 'CC ' + m[2].toUpperCase()
  return l.length > 40 ? 'Licensed' : l
}

// Pass an online file through to the player, keeping seeking (Range) working
async function relay (req, res, f) {
  // on the web, the video comes straight from its source (Vercel can't pass hours of video through)
  if (CLOUD && /^https:\/\//.test(f.url)) return res.redirect(302, f.url)
  const ac = new AbortController()
  res.on('close', () => ac.abort())
  const headers = { 'User-Agent': 'Mozilla/5.0 (compatible; Stream/1.0; personal media app)' }
  if (req.headers.range) headers.Range = req.headers.range
  let up
  try {
    up = await fetch(f.url, { headers, signal: ac.signal, redirect: 'follow' })
  } catch {
    return res.headersSent || res.sendStatus(502)
  }
  if (!up.ok && up.status !== 206) return res.sendStatus(up.status === 404 ? 404 : 502)
  res.status(up.status)
  for (const h of ['content-length', 'content-range', 'accept-ranges', 'icy-name']) {
    const v = up.headers.get(h); if (v) res.set(h, v)
  }
  const type = up.headers.get('content-type') || ''
  res.set('Content-Type', !type || /octet-stream|binary|text\/plain/i.test(type) ? MIME[ext(f.name)] || 'application/octet-stream' : type)
  res.set('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(path.basename(f.name))}`)
  if (req.method === 'HEAD' || !up.body) return res.end()
  const body = Readable.fromWeb(up.body)
  body.on('error', () => res.destroy())
  body.pipe(res)
}

app.post('/item/:id/save', checkCsrf, async (req, res) => {
  const item = await loadItem(req, res)
  if (!item) return
  if (!inLibrary(item.id)) { catalog.unshift({ ...item, added: Date.now() }); save() }
  res.redirect(`/item/${item.id}?manage=1`)
})

app.post('/item/:id/imdb', checkCsrf, (req, res) => {
  if (!find(req.params.id)) return res.status(404).send(page('Not found', '<p class="empty">That item is gone.</p>'))
  try { imdb.setOverride(req.params.id, req.body.imdb); art.forget(req.params.id) } catch (e) { return res.status(400).send(page('IMDb', `<div class="narrow-page"><p class="error">${esc(e.message)}</p><a class="btn" href="/item/${req.params.id}">Back</a></div>`)) }
  res.redirect(`/item/${req.params.id}?manage=1`)
})

app.post('/imdb/refresh', checkCsrf, (req, res) => { imdb.refresh(); res.redirect('/settings#imdb') })

// Cache what sources return for a while so browsing stays quick
const found = new Map() // key -> { at, results, error }
async function searchSource (src, q) {
  const key = src.key + '|' + q.toLowerCase()
  const hit = found.get(key)
  const ttl = q ? 10 * 60_000 : 60 * 60_000
  if (hit && Date.now() - hit.at < ttl) return hit
  if (searching.has(key)) return searching.get(key) // same search already on its way: share it
  const p = fetchSource(src, q, key, ttl).finally(() => searching.delete(key))
  searching.set(key, p)
  return p
}
const searching = new Map()
async function fetchSource (src, q, key, ttl) {
  let entry
  try {
    entry = { at: Date.now(), results: await src.search(q) }
  } catch (err) {
    entry = { at: Date.now() - ttl + 60_000, results: [], error: err.name === 'TimeoutError' ? 'took too long to answer' : err.message } // retry errors after a minute
  }
  found.set(key, entry)
  if (found.size > 300) found.delete(found.keys().next().value)
  return entry
}

const asItem = r => ({ id: remoteId(r.src, r.rid), src: r.src, title: r.title, type: r.type, poster: r.poster, year: String(r.sub || '').match(/\b(1[89]|20)\d\d\b/)?.[0], ...(r.adult ? { adult: true } : {}) })
const showLink = r => seriesHref(r.show.name)
const discoverCard = (r, square) => card(r.show ? { ...asItem(r), series: { key: seriesKey(r.show.name), name: r.show.name } } : asItem(r), { sub: r.sub, square, href: r.show ? showLink(r) : undefined })
// A show's episodes are often separate uploads: fold them into one card that opens the show
const folded = (s, results) => s.type === 'video' ? groupShows(results) : results
const rateable = s => s.type === 'video' && !NO_IMDB.has(s.key)
const FILM_SOURCES = () => VISIBLE.filter(rateable)
const discoverRank = (s, results, query) => rankItems(folded(s, results), query, rateable(s) || s.key === 'best'
  ? { sorts: s.key === 'best' ? VIDEO_SORTS_DISC.filter(k => k !== 'source') : VIDEO_SORTS_DISC, defaultSort: 'best', toItem: asItem, dedupe: true, ratedOnly: s.key === 'best' }
  : { sorts: OTHER_SORTS_DISC, defaultSort: 'source', toItem: asItem, rated: false })
// "Top rated": rated films from every film source, merged
async function topRatedFree (q) {
  const all = await Promise.all(FILM_SOURCES().map(s => searchSource(s, q)))
  return all.flatMap(r => r.results)
}

// "Find more" for kids: free family films and cartoons, and (when searching) films from everywhere
// that IMDb says are for children
async function kidsDiscover (req, res) {
  const q = String(req.query.q || '').trim().slice(0, 200)
  const [fam, ani, ...films] = await Promise.all([GENRE.Family, GENRE.Animation].map(g => searchSource(genreSource(g), q))
    .concat(q ? FILM_SOURCES().map(s => searchSource(s, q)) : []))
  const ranked = list => rankItems(groupShows(list), {}, { sorts: ['best'], defaultSort: 'best', toItem: asItem, dedupe: true }).list
  const shelves = [
    ['Family films', ranked(kidsTag(fam.results)), genreLink(GENRE.Family)],
    ['Cartoons', ranked(ani.results || []), genreLink(GENRE.Animation)],
    ['More films', ranked(films.flatMap(r => r.results || [])), null]
  ].filter(([, l]) => l.length)
  const rowsK = shelves.map(([t, l, more]) => `<section class="shelf"><div class="shelf-head"><h2>${t}</h2>${more && !q ? `<a href="${more}">See all</a>` : ''}</div>
    <div class="rail">${l.slice(0, 24).map(e => discoverCard(e.x, false)).join('')}</div></section>`).join('')
  res.send(page('Find more', `<div class="discover-head"><h1>Find more</h1><p class="muted">Free films and cartoons to watch now.</p>
    <form class="discover-search" action="/discover" method="get">${ICON.search}<input name="q" value="${esc(q)}" placeholder="Search films and cartoons…" aria-label="Search films and cartoons"><button class="primary">Search</button></form>
    ${q ? '' : genreChips(null, 'Kinds')}</div>
    <div class="rows discover-rows">${rowsK || `<p class="empty narrow-page">${q ? `Nothing for kids called “${esc(q)}”. Try other words.` : 'Nothing here right now. Try again in a minute.'}</p>`}</div>`, { nav: 'discover' }))
}

app.get('/discover', async (req, res) => {
  if (kidsMode()) return kidsDiscover(req, res)
  const q = String(req.query.q || '').trim().slice(0, 200)
  const one = SOURCE[req.query.src] && VISIBLE.includes(SOURCE[req.query.src]) ? SOURCE[req.query.src] : null
  const best = req.query.src === 'best'
  // Watch / Listen / Read: one kind at a time, so the page is a few strong rows, not twenty-five
  const KINDS = [['watch', 'Watch', 'video'], ['listen', 'Listen', 'audio'], ['read', 'Read', 'book']]
  // a search from elsewhere (no kind picked) looks everywhere first
  if (q) KINDS.unshift(['all', 'Everything', null])
  const kindKey = (KINDS.find(k => k[0] === req.query.kind) || KINDS.find(k => one && k[2] === one.type) || KINDS[0])[0]
  const kindType = KINDS.find(k => k[0] === kindKey)[2]
  const ofKind = s => !kindType || s.type === kindType
  const qs = q ? '&q=' + encodeURIComponent(q) : ''
  const tabs = `<nav class="kind-tabs" aria-label="Kinds">${KINDS.map(([k, l]) => `<a href="/discover?kind=${k}${qs}"${k === kindKey && !best && !one ? ' class="on" aria-current="page"' : ''}>${l}</a>`).join('')}</nav>`
  const bySource = `<details class="by-source"><summary>Browse by source</summary><div class="source-chips">${kindType !== 'audio' && kindType !== 'book' ? `<a class="tab${best ? ' on' : ''}" href="/discover?src=best${qs}">★ Top rated</a>` : ''}
    ${VISIBLE.filter(ofKind).map(s => `<a class="tab${one === s ? ' on' : ''}" href="/discover?src=${s.key}${qs}">${esc(s.name)}</a>`).join('')}</div></details>`
  const head = `<div class="discover-head"><h1>Discover</h1>
    <p class="muted">Free films, TV, music, radio, podcasts, audiobooks and books from open online libraries. Play anything straight away, or keep it in your library.</p>
    <form class="discover-search" action="/discover" method="get">${one || best ? `<input type="hidden" name="src" value="${best ? 'best' : one.key}">` : `<input type="hidden" name="kind" value="${kindKey}">`}
      ${ICON.search}<input name="q" value="${esc(q)}" placeholder="Search ${one ? esc(one.name) : best ? 'top rated films' : kindKey === 'all' ? 'everything' : kindKey === 'watch' ? 'films and TV' : kindKey === 'listen' ? 'music, radio and podcasts' : 'books'}…" aria-label="Search online sources"><button class="primary">Search</button></form>
    ${tabs}${one || best ? `<p class="muted small source-back"><a class="link" href="/discover?kind=${kindKey}${qs}">← All of ${KINDS.find(k => k[0] === kindKey)[1]}</a></p>` : ''}${q || kindType !== 'video' || one || best ? '' : genreChips(null)}</div>`

  if (one || best) {
    const src = best ? { key: 'best', name: 'Top rated', blurb: 'The best-rated films and shows from every free film source, by IMDb rating', type: 'video' } : one
    const r = best ? { results: await topRatedFree(q) } : await searchSource(one, q)
    const rk = discoverRank(src, r.results, req.query)
    const square = src.type !== 'video'
    const hidden = Object.fromEntries([['src', src.key], ['q', q]].filter(([, v]) => v))
    return res.send(page('Discover', `${head}<div class="browse"><h2>${esc(src.name)}${q ? ` · “${esc(q)}”` : ''}</h2><p class="muted">${esc(src.blurb)}</p>
      ${r.error ? `<p class="error">${esc(src.name)} is unavailable: ${esc(r.error)}</p>` : r.results.length
        ? `${r.results.length > 1 ? filterBar('/discover', hidden, rk) : ''}${rk.list.length ? `<div class="grid">${rk.list.map(e => discoverCard(e.x, square)).join('')}</div>` : '<p class="empty">Nothing matches these filters.</p>'}`
        : '<p class="empty">Nothing found.</p>'}${bySource}</div>`,
    { nav: 'discover' }))
  }

  // All sources at once, one row each
  const docs = q || kindType !== 'video' ? null : searchSource(genreSource(GENRE.Documentary), '') // a row of documentaries near the top
  const all = await Promise.all(VISIBLE.filter(ofKind).map(async s => ({ s, r: await searchSource(s, q) })))
  const rows = all.map(({ s, r }) => {
    const more = `/discover?src=${s.key}${q ? '&q=' + encodeURIComponent(q) : ''}`
    if (r.error || !r.results.length) return ''
    const ranked = discoverRank(s, r.results, {}).list
    return `<section class="shelf"><div class="shelf-head"><h2>${esc(s.name)}</h2><span class="muted small">${esc(s.blurb)}</span><a href="${more}">See all</a></div>
      <div class="rail">${ranked.slice(0, 12).map(e => discoverCard(e.x, s.type !== 'video')).join('')}${ranked.length > 12 ? `<a class="rail-more" href="${more}">See all ${esc(s.name)} →</a>` : ''}</div></section>`
  }).join('')
  const down = all.filter(({ r }) => r.error).map(({ s }) => s.name)
  const downNote = down.length ? `<p class="shelf-note muted small">Not answering right now, try again later: ${down.map(esc).join(', ')}.</p>` : ''
  // Lead with the best-rated films across all film sources
  const top = discoverRank({ type: 'video', key: 'best' }, all.filter(({ s }) => rateable(s)).flatMap(({ r }) => r.results), {}).list
    .filter(e => e.r.votes >= 500).slice(0, 16)
  const topRow = top.length >= 4 ? `<section class="shelf"><div class="shelf-head"><h2>★ Top rated free films</h2><span class="muted small">Best IMDb ratings across every free film source</span><a href="/discover?src=best${q ? '&q=' + encodeURIComponent(q) : ''}">See all</a></div>
      <div class="rail">${top.map(e => discoverCard(e.x, false)).join('')}</div></section>` : ''
  const docR = docs ? await docs : null
  const docList = docR && !docR.error ? rankItems(docR.results, {}, { sorts: ['best'], defaultSort: 'best', toItem: asItem, dedupe: true }).list : []
  const docRow = docList.length >= 4 ? `<section class="shelf"><div class="shelf-head"><h2>Documentaries</h2><span class="muted small">${esc(GENRE.Documentary.blurb)}</span><a href="${genreLink(GENRE.Documentary)}">See all</a></div>
      <div class="rail">${docList.slice(0, 16).map(e => discoverCard(e.x, false)).join('')}</div></section>` : ''
  res.send(page('Discover', `${head}<div class="rows discover-rows">${topRow}${docRow}${rows || '<p class="empty narrow-page">Nothing found anywhere. Try different words.</p>'}${downNote}<div class="shelf-note">${bySource}</div></div>`, { nav: 'discover' }))
})

// ------------------------------------------------------------------ series
// One page per series with every season together: episodes from your library (season packs,
// single-episode downloads, folders) and from free online sources, numbered, with gaps shown.
const seriesHref = (name, k = seriesKey(name)) => `/series/${encodeURIComponent(k)}?name=${encodeURIComponent(name)}`
const memberOf = i => (i.type === 'video' || i.type === 'auto') ? seriesOf(i.name || i.title) : null

// Library items -> the same list with each series that has two or more items folded into one card item
function foldSeries (items) {
  const by = new Map()
  for (const i of items) { const s = memberOf(i); if (s) { if (!by.has(s.key)) by.set(s.key, { name: s.name, list: [] }); by.get(s.key).list.push(i) } }
  const out = []
  const placed = new Set()
  for (const i of items) {
    const s = memberOf(i)
    const g = s && by.get(s.key)
    if (!g || g.list.length < 2) { out.push(i); continue }
    if (placed.has(s.key)) continue
    placed.add(s.key)
    const lead = g.list.find(coverUrl) || g.list[0]
    const leadCover = coverUrl(lead)
    out.push({ id: 'series:' + s.key, title: g.name, type: 'video', poster: leadCover.startsWith('/poster/') ? '' : leadCover, added: lead.added, series: { key: s.key, name: g.name, count: g.list.length } })
  }
  return out
}
const seriesCardOpts = i => i.series ? { href: seriesHref(i.series.name, i.series.key), sub: 'Series' } : {}

// "Bonanza - The Trail Gang", "\"Bonanza\" The Abduction", "Show #31: Duck" -> the episode's own name
function withoutShow (title, k) {
  const words = String(title).replace(/["“”'']+/g, ' ').trim().split(/\s+/)
  for (let n = words.length - 1; n > 0; n--) {
    if (seriesKey(words.slice(0, n).join(' ')) === k) {
      const rest = words.slice(n).join(' ').replace(/^[\s\-–—:,#.]+/, '').replace(/^\d{1,4}\s*[:.\-–—]\s+/, '').replace(/\b(?:ep\.?\s*)?\d{1,2}x\d{2,3}\b|\bs\d{1,2}\s*-?\s*e(?:p\.?)?\s*\d{1,3}\b/ig, '').replace(/[\s\-–—:,]+$/, '').trim()
      return rest || title
    }
  }
  if (seriesKey(String(title).replace(/\[.*?\]/g, ' ')) === k) return 'Full collection'
  const q = /["“]([^"”]{3,80})["”]/.exec(String(title)) // '"The Emperor Norton" (1966) — Season 7, Episode 23, of Bonanza'
  return q && seriesKey(q[1]) !== k ? q[1] : title
}
// Files of an online season pack ("The Dick Van Dyke Show - Season 1"), fetched once and kept
async function packFiles (r) {
  try { const it = await Promise.race([getItem(remoteId(r.src, r.rid)), new Promise((resolve, reject) => setTimeout(() => reject(new Error('slow')), 12000))]); return it?.files || [] } catch { return [] }
}

// Episodes "Fill the gaps" found for a series: series key -> [{ season, episode, src, rid, title }]
const FOUND_FILE = path.join(DATA, 'series-found.json')
const seriesFound = readJson(FOUND_FILE, {})
const saveFound = () => fs.writeFile(FOUND_FILE, JSON.stringify(seriesFound), () => {})
const SERIES_SOURCES = () => [...VISIBLE.filter(s => s.type === 'video' && /^ia-/.test(s.key)), SOURCE['ia-video']]
const withTimeout = (p, ms, fallback) => Promise.race([p, new Promise(resolve => setTimeout(() => resolve(fallback), ms))])
// How far into an episode you are (an online upload with one video: wherever you were in it)
const epPct = e => { const p = P()[e.id]; return p ? filePct(p.files?.[e.idx ?? p.idx]) : 0 }

// Everything known about one series: your copies first, then free online uploads and season packs,
// arranged as season -> episode, with names and episode counts from TVmaze when it knows the show.
// Entries: { season, episode, title, id, idx (null: the upload's only video), href, local, sub }
const seriesMemo = new Map() // profile:key -> { at, data }, so Home and the player don't search again straight away
async function seriesData (k, name, { fresh = false, guideWait = 4000 } = {}) {
  const mk = meProfile().id + ':' + k
  const memo = seriesMemo.get(mk)
  if (!fresh && memo && Date.now() - memo.at < 5 * 60_000) return memo.data
  const lib = shown().filter(i => memberOf(i)?.key === k)
  const guideP = art.episodeGuide(k, name).catch(() => null)

  // Online: every free video source that has TV, searched for the name, plus what Fill the gaps found
  const results = (await Promise.all(SERIES_SOURCES().map(s => searchSource(s, name)))).flatMap(r => r.results || [])
  const seenRid = new Set()
  // (all of the Archive: only titles clearly named as this show's episodes, not "Bonanza Campout 2017")
  const fits = r => r.src === 'ia-video' ? seriesOf(r.title)?.key === k : inShow(r.title, k)
  const online = results.filter(r => r.type === 'video' && !seenRid.has(r.rid) && fits(r) && seenRid.add(r.rid) && allowed(asItem(r), r))
  const extra = (seriesFound[k] || []).filter(f => !seenRid.has(f.rid) && SOURCE[f.src] && allowed(asItem({ ...f, type: 'video' }), f))

  const seasons = new Map()
  const loose = []
  const seen = new Set()
  const add = (season, episode, e) => {
    if (episode == null) { const t = e.title.toLowerCase(); if (!seen.has(t)) { seen.add(t); loose.push({ season, ...e }) } return }
    const sk = season ?? 0
    if (!seasons.has(sk)) seasons.set(sk, new Map())
    const m = seasons.get(sk)
    if (!m.has(episode)) m.set(episode, { season: sk, episode, ...e }) // first one wins: library before online
  }
  const waiting = [] // library downloads whose files aren't known yet
  for (const item of lib) {
    const s = memberOf(item)
    const paths = knownPaths(item)
    if (!paths) { waiting.push({ item, s }); continue }
    const vids = paths.map((p, idx) => ({ p, idx })).filter(x => kind(x.p) === 'video')
    for (const { p, idx } of vids) {
      const ep = vids.length > 1 ? epOf(p) : parseEp(p) || (s.episode != null ? { season: s.season ?? null, episode: s.episode } : null)
      const season = ep?.season ?? s.season ?? (s.seasons?.length === 1 ? s.seasons[0] : null)
      add(season, ep?.episode ?? null, { title: vids.length > 1 || !ep ? epTitle(p, ep) : item.title, id: item.id, idx, href: `/item/${item.id}/view/${idx}`, local: true })
    }
  }
  for (const f of extra) {
    const id = remoteId(f.src, f.rid)
    add(f.season, f.episode, { title: withoutShow(f.title, k), id, idx: null, href: `/item/${id}/start`, sub: SOURCE[f.src]?.name })
  }
  // Online: single episodes first, then the files inside season packs
  const packs = []
  for (const r of online) {
    const s0 = seriesOf(r.title)
    const s = s0?.key === k ? { ...s0, ...(s0.episode == null && s0.season == null ? looseEp(r.title) || {} : {}) } : looseEp(r.title) || {}
    const id = remoteId(r.src, r.rid)
    if (s.episode == null && (s.season != null || s.seasons || s.complete || /\b(episodes|collection|complete)\b/i.test(r.title))) { packs.push({ r, s }); continue }
    add(s.season ?? null, s.episode ?? null, { title: withoutShow(r.title, k), id, idx: null, href: `/item/${id}/start`, sub: SOURCE[r.src]?.name })
  }
  const packList = await Promise.all(packs.slice(0, 10).map(async x => ({ ...x, files: await packFiles(x.r) })))
  for (const { r, s, files } of packList) {
    const id = remoteId(r.src, r.rid)
    const vids = files.map((f, idx) => ({ p: f.name, idx })).filter(x => kind(x.p) === 'video')
    if (!vids.length) { add(s.season ?? null, null, { title: withoutShow(r.title, k), id, idx: null, href: `/item/${id}/start`, sub: SOURCE[r.src]?.name }); continue }
    for (const { p, idx } of vids) {
      const ep = epOf(p)
      add(ep?.season ?? s.season ?? null, ep?.episode ?? null, { title: epTitle(p, ep), id, idx, href: `/item/${id}/view/${idx}`, sub: SOURCE[r.src]?.name })
    }
  }

  // An unnumbered upload of an episode that's already listed by number isn't another episode
  const numbered = new Set([...seasons.values()].flatMap(m => [...m.values()].map(e => e.title.toLowerCase())))
  for (let i = loose.length - 1; i >= 0; i--) if (numbered.has(loose[i].title.toLowerCase())) loose.splice(i, 1)
  // With seasons, numbered episodes without one go under Extras too (one tab, not two)
  if ([...seasons.keys()].some(n => n > 0) && seasons.has(0)) { loose.unshift(...[...seasons.get(0).values()].sort((a, b) => a.episode - b.episode)); seasons.delete(0) }

  // TVmaze: the episodes' real names, and how many each season has (so missing ones at the end show)
  const guide = await withTimeout(guideP, guideWait, null)
  const counts = {}
  if (guide && (seasons.size || loose.length)) {
    const only = Object.keys(guide.seasons).length === 1 ? Number(Object.keys(guide.seasons)[0]) : null
    if (only && seasons.has(0) && !seasons.has(only)) { const m = seasons.get(0); seasons.delete(0); for (const e of m.values()) e.season = only; seasons.set(only, m) }
    for (const [sn, eps] of Object.entries(guide.seasons)) {
      const n = Number(sn)
      counts[n] = Math.max(...Object.keys(eps).map(Number))
      if (!seasons.has(n)) seasons.set(n, new Map())
      for (const e of seasons.get(n).values()) if (eps[e.episode]) { e.file = e.title; e.title = eps[e.episode] }
    }
  }
  const nums = [...seasons.keys()].filter(n => n > 0).sort((a, b) => a - b)
  const ordered = [...nums, ...(seasons.has(0) ? [0] : [])].flatMap(g => [...seasons.get(g).values()].sort((a, b) => a.episode - b.episode))
  const total = ordered.length + loose.length
  const data = { k, name, lib, online, seasons, loose, waiting, guide, counts, nums, ordered, total }
  seriesMemo.set(mk, { at: Date.now(), data })
  if (seriesMemo.size > 200) seriesMemo.delete(seriesMemo.keys().next().value)
  return data
}
// The episode name TVmaze gives, if it knows it
const guideName = (d, season, episode) => d.guide?.seasons?.[season]?.[episode] || ''
// The next episode to watch: the one you're in the middle of, else the first one after the last you watched
function nextInSeries (d) {
  const list = d.ordered
  const mid = list.find(e => { const p = epPct(e); return p > 0 && p < 0.95 })
  if (mid) return mid
  let last = -1
  list.forEach((e, n) => { if (epPct(e) >= 0.95) last = n })
  return list.slice(last + 1).find(e => epPct(e) < 0.95) || null
}

app.get('/series/:key', async (req, res) => {
  const k = String(req.params.key || '').slice(0, 200)
  const lib0 = shown().filter(i => memberOf(i)?.key === k)
  const name = String(req.query.name || '').slice(0, 200) || (lib0[0] && memberOf(lib0[0]).name) || followOf(k)?.name || k
  if (seriesKey(name) !== k && !lib0.length) return res.redirect(seriesHref(name))
  const d = await seriesData(k, name, { fresh: true })
  const { lib, online, seasons, loose, waiting, nums, total } = d
  if (!total && !waiting.length) {
    return res.status(404).send(page(name, `<div class="empty-hero small"><h1>${esc(name)}</h1><p class="muted">No episodes found in your library or online.</p><a class="btn" href="/discover?q=${encodeURIComponent(name)}">Search for it</a></div>`, { nav: 'discover' }))
  }
  markFollowSeen(k, d)
  const groups = [...nums, ...(seasons.has(0) ? [0] : []), ...(loose.length ? ['x'] : [])]
  const firstOpen = groups.find(g => g !== 'x' && [...seasons.get(g).values()].some(e => epPct(e) < 0.95)) ?? groups[0]
  const cur = groups.find(g => String(g) === String(req.query.season)) ?? firstOpen
  const label = g => g === 'x' ? 'Extras' : g === 0 ? 'Episodes' : `Season ${g}`

  // Where an episode is from, only when a season mixes your copies and online ones
  let mixed = false
  const row = e => {
    const pct = epPct(e)
    return `<li${pct > 0 && pct < 0.95 ? ' class="current"' : ''}><a href="${esc(e.href)}"><span class="num">${pct >= 0.95 ? '✓' : e.episode ?? '·'}</span>
    <span class="ep"><span class="ep-title">${esc(e.title)}</span>${mixed ? `<span class="muted small">${e.local ? 'In your library' : esc(e.sub || 'Online')}</span>` : ''}${pct > 0 && pct < 0.95 ? `<span class="bar thin"><i style="width:${Math.round(pct * 100)}%"></i></span>` : ''}</span></a></li>`
  }
  let listHtml = ''
  let note = ''
  let missingCount = 0
  const showing = cur === 'x' ? loose : [...(seasons.get(cur)?.values() || [])]
  mixed = new Set(showing.map(e => e.local ? 'lib' : e.sub || '')).size > 1
  if (cur === 'x') listHtml = loose.map(row).join('')
  else {
    const m = seasons.get(cur)
    const eps = [...m.values()].sort((a, b) => a.episode - b.episode)
    const max = Math.max(eps.length ? eps[eps.length - 1].episode : 0, d.counts[cur] || 0)
    const missing = []
    for (let n = 1; n <= max; n++) if (!m.has(n)) missing.push(n)
    missingCount = missing.length
    const items = []
    for (let n = 1, i = 0; i < eps.length || n <= max; n++) {
      if (m.has(n)) { items.push(row(m.get(n))); i++ } else if (n <= max) {
        const gn = guideName(d, cur, n)
        items.push(`<li class="missing" data-season="${cur}" data-ep="${n}"><span class="num">${n}</span><span class="ep"><span class="ep-title">${esc(gn || `Episode ${n}`)}</span><span class="muted small find-state">Not found yet</span></span><a class="ep-find" href="/discover?q=${encodeURIComponent(`${name} ${gn || (cur ? `S${String(cur).padStart(2, '0')}E${String(n).padStart(2, '0')}` : n)}`)}">Search</a></li>`)
      } else { items.push(...eps.slice(i).map(row)); break }
    }
    // three or more missing in a row fold into one line ("Episodes 5–18 not found yet")
    const out = []
    for (let i = 0; i < items.length;) {
      let j = i
      while (j < items.length && items[j].startsWith('<li class="missing"')) j++
      if (j - i >= 3) {
        const a = /data-ep="(\d+)"/.exec(items[i])[1], b = /data-ep="(\d+)"/.exec(items[j - 1])[1]
        out.push(`<li class="gap-run"><button type="button" class="gap-open" aria-expanded="false"><span class="num">…</span><span class="ep"><span class="ep-title">Episodes ${a}–${b}</span><span class="muted small">${j - i} not found yet · show them</span></span></button></li>`, ...items.slice(i, j).map(x => x.replace('<li class="missing"', '<li class="missing" hidden')))
        i = j
      } else if (j > i) { out.push(...items.slice(i, j)); i = j } else out.push(items[i++])
    }
    listHtml = out.join('')
    note = max ? `<p class="muted small series-note">${eps.length} of ${max} episodes found${missing.length ? ` · missing ${missing.length > 8 ? missing.slice(0, 8).join(', ') + '…' : missing.join(', ')}` : ' · complete'}</p>` : ''
  }
  const fill = missingCount ? `<button type="button" class="btn small fill-gaps" data-key="${esc(k)}" data-name="${esc(name)}" title="Search every free source for the missing episodes">${ICON.search} Fill the gaps</button>` : ''
  const tabs = groups.length > 1 ? `<nav class="season-tabs" aria-label="Seasons">${groups.map(g => `<a href="${esc(seriesHref(name, k))}&season=${g}#eps"${g === cur ? ' class="on" aria-current="true"' : ''}>${label(g)} <span class="count">${g === 'x' ? loose.length : seasons.get(g).size}</span></a>`).join('')}</nav>` : ''
  const wait = waiting.length ? `<p class="muted small">Still finding the episodes in ${waiting.map(w => `<a class="link" href="/item/${w.item.id}">${esc(w.item.title)}</a>`).join(', ')}. Open it once and they’ll show here.</p>` : ''

  const next = nextInSeries(d) || d.ordered[0] || loose[0]
  const lead = lib.find(coverUrl) || lib[0]
  const onlineLead = online.find(r => r.poster)
  const heroBase = lead && (coverUrl(lead) || !onlineLead) ? { ...lead, title: name } : online.length ? { ...asItem({ ...(onlineLead || online[0]), rid: 'series:' + k }), title: name } : { id: 'series:' + k, title: name, type: 'video', poster: '' }
  const leadPic = coverUrl(heroBase)
  const hero = { ...heroBase, poster: leadPic.startsWith('/poster/') ? '' : leadPic, coverFile: undefined, series: { key: k, name } }
  const srcNames = [...new Set([...online.map(r => SOURCE[r.src]?.name), ...(seriesFound[k] || []).map(f => SOURCE[f.src]?.name)].filter(Boolean))]
  const facts = [nums.length > 1 ? `<b>${nums.length} seasons</b>` : '', `${total} episode${total === 1 ? '' : 's'}`,
    lib.length ? 'in your library' : '', srcNames.length ? `${lib.length ? '+ ' : ''}free on ${esc(srcNames.join(', '))}` : ''].filter(Boolean)
  const nextPct = next ? epPct(next) : 0
  const following = !!followOf(k)
  const listed = onList('series:' + k)
  res.send(page(name, itemHero(hero, [`<p class="series-facts">${facts.join(' · ')}</p>`, `
    <div class="btns">${next ? `<a class="btn primary" href="${esc(next.href)}">${ICON.play} ${nextPct > 0 && nextPct < 0.95 ? 'Resume' : 'Play'}${next.episode != null ? ` ${next.season ? `S${next.season} ` : ''}E${next.episode}` : ''}</a>` : ''}
    <form method="post" action="/series/${encodeURIComponent(k)}/follow" class="inline">${csrfField}<input type="hidden" name="name" value="${esc(name)}"><input type="hidden" name="on" value="${following ? '0' : '1'}">
      <button class="btn follow-btn${following ? ' on' : ''}" aria-pressed="${following}" title="${following ? 'Stop following' : 'Its next episode on Home, and new ones when they turn up'}">${following ? '✓ Following' : `${ICON.plus} Follow`}</button></form>
    <button type="button" class="btn wl-big${listed ? ' on' : ''}" data-wl="series:${esc(k)}" data-snap="${esc(JSON.stringify({ title: name, type: 'video', poster: hero.poster || '' }))}" aria-pressed="${listed}">${listed ? ICON.bookmarked + ' On My List' : ICON.bookmark + ' My List'}</button></div>${wait}`, '']) +
    `<div class="detail-list" id="eps"><div class="eps-head"><h2>Episodes</h2>${fill}</div>${tabs}${note}<ol class="eps">${listHtml}</ol>
    ${lib.length && !kidsMode() ? `<details class="copies"><summary>Your copies <span class="muted small">${lib.length} in your library · subtitles, removing</span></summary><ul>${lib.map(i => `<li><a class="link" href="/item/${i.id}?manage=1">${esc(i.title)}</a> <span class="muted small">${esc(originName(i))}</span></li>`).join('')}</ul></details>` : ''}</div>`, { nav: lib.length ? 'video' : 'discover', scripts: ['/static/series.js'] }))
})
// "Fill the gaps": look for one missing episode on every free video source, by its number
// ("Bonanza S01E05", "season 1 episode 5") and by its name when TVmaze knows it.
// What's found is kept with the series, so it's there next time (for everyone).
const normS = s => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim()
app.post('/api/series/:key/find', express.json({ limit: '2kb' }), inProfile, async (req, res) => {
  if (req.get('x-csrf') !== csrf) return res.sendStatus(403)
  const k = String(req.params.key || '').slice(0, 200)
  const name = String(req.body?.name || '').slice(0, 200)
  const season = Number(req.body?.season); const episode = Number(req.body?.episode)
  if (seriesKey(name) !== k || !(season >= 0 && season < 100) || !(episode > 0 && episode < 1000)) return res.sendStatus(400)
  const d = await withTimeout(seriesData(k, name, { guideWait: 3000 }), 25000, null)
  const known = d?.seasons.get(season)?.get(episode)
  if (known) return res.json({ found: { title: known.title, href: known.href, sub: known.local ? 'In your library' : known.sub || 'Online' } })
  const gn = d ? guideName(d, season, episode) : ''
  const pad = n => String(n).padStart(2, '0')
  const queries = [season ? `${name} S${pad(season)}E${pad(episode)}` : `${name} episode ${episode}`, gn.length >= 4 ? `${name} ${gn}` : '', season ? `${name} season ${season} episode ${episode}` : ''].filter(Boolean)
  const srcs = [...new Set([...SERIES_SOURCES(), ...VISIBLE.filter(s => s.type === 'video')])]
  const gk = gn.length >= 4 ? normS(gn) : ''
  const matches = r => {
    if (r.type !== 'video' || !allowed(asItem(r), r)) return false
    const t = normS(r.title)
    const s0 = seriesOf(r.title)
    const e = s0?.key === k ? (s0.episode != null ? s0 : looseEp(r.title)) : inShow(r.title, k) ? looseEp(r.title) : null
    if (e?.episode != null) return e.episode === episode && (e.season ?? season) === season
    // by name: the show and the episode's name both in the title ("Bonanza - The Paiute War")
    return !!gk && t.includes(gk) && (inShow(r.title, k) || t.includes(normS(name)))
  }
  for (const q of queries) {
    const results = (await Promise.all(srcs.map(s => withTimeout(searchSource(s, q), 15000, { results: [] })))).flatMap(r => r.results || [])
    const hit = results.find(matches)
    if (!hit) continue
    const list = seriesFound[k] ||= []
    if (!list.some(f => f.rid === hit.rid)) list.push({ season, episode, src: hit.src, rid: hit.rid, title: String(hit.title).slice(0, 300) })
    saveFound()
    for (const key of seriesMemo.keys()) if (key.endsWith(':' + k)) seriesMemo.delete(key)
    const id = remoteId(hit.src, hit.rid)
    return res.json({ found: { title: gn || withoutShow(hit.title, k), href: `/item/${id}/start`, sub: SOURCE[hit.src]?.name || 'Online' } })
  }
  res.json({ found: null })
})
// ------------------------------------------------------------------ following series
// Follow a series: its next episode sits on Home, and episodes that turn up online later show as new
const followOf = k => me().follows.find(f => f.key === k)
const saveFollows = (st = me()) => writeProfileFile(st.id, 'follows', st.follows)
const epSigs = d => [...d.ordered.map(e => `${e.season}x${e.episode}`), ...d.loose.map(e => 't:' + e.title.toLowerCase().slice(0, 80))]
// Opening the series page counts as having seen what's there
function markFollowSeen (k, d) {
  const f = followOf(k)
  if (!f) return
  f.known = epSigs(d).slice(0, 3000)
  f.seen = Date.now()
  saveFollows()
}
app.post('/series/:key/follow', checkCsrf, inProfile, async (req, res) => {
  const k = String(req.params.key || '').slice(0, 200)
  const name = String(req.body.name || '').slice(0, 200)
  if (!k || seriesKey(name) !== k) return res.redirect('/')
  const st = me()
  st.follows = st.follows.filter(f => f.key !== k)
  if (req.body.on === '1') {
    const d = seriesMemo.get(meProfile().id + ':' + k)?.data
    st.follows.unshift({ key: k, name, at: Date.now(), known: d ? epSigs(d).slice(0, 3000) : null })
    if (st.follows.length > 60) st.follows.length = 60
  }
  saveFollows(st)
  res.redirect(seriesHref(name, k))
})

// The Home rows for followed series (loaded after the page: each series is searched online)
app.get('/following/rows', inProfile, async (req, res) => {
  const fl = me().follows.slice(0, 16)
  if (!fl.length) return res.send('')
  const rows = (await Promise.all(fl.map(async f => {
    try {
      const d = await withTimeout(seriesData(f.key, f.name, { guideWait: 1500 }), 20000, null)
      if (!d) return null
      const sigs = epSigs(d)
      const fresh = f.known ? sigs.filter(x => !f.known.includes(x)).length : 0
      return { f, d, next: nextInSeries(d), fresh }
    } catch { return null }
  }))).filter(Boolean)
  const tile = (x, sub) => {
    const lead = x.d.lib.find(coverUrl)
    const item = { id: 'series:' + x.f.key, title: x.f.name, type: 'video', poster: lead ? coverUrl(lead) : (x.d.online.find(r => r.poster)?.poster || ''), series: { key: x.f.key, name: x.f.name } }
    if (item.poster.startsWith('/poster/')) item.poster = ''
    return { item, sub }
  }
  const epName = e => [e.episode != null ? `${e.season ? `S${e.season} ` : ''}E${e.episode}` : '', e.title].filter(Boolean).join(' · ')
  const fresh = rows.filter(x => x.fresh > 0).map(x => ({ ...tile(x, `${x.fresh} new episode${x.fresh === 1 ? '' : 's'}`), href: seriesHref(x.f.name, x.f.key) }))
  const next = rows.filter(x => x.next).map(x => { const p = epPct(x.next); return { ...tile(x, epName(x.next)), href: x.next.href, pct: p > 0 && p < 0.95 ? p : undefined } })
  const shelf = (title, list) => list.length ? `<section class="shelf"><div class="shelf-head"><h2>${esc(title)}</h2></div><div class="rail">${list.map(c => card(c.item, { sub: c.sub, href: c.href, pct: c.pct })).join('')}</div></section>` : ''
  res.send(shelf('New episodes for you', fresh) + shelf('Following: up next', next))
})
// Posters looked up when first shown (see artwork.js): sends the browser on to the picture,
// or to the fallback (fb) when there's none, or a 404 so the page draws its coloured title card
app.get('/poster/:kind/:ref', async (req, res) => {
  const kind = req.params.kind === 'series' ? 'series' : 'title'
  const ref = String(req.params.ref || '').slice(0, 200)
  if (kind === 'title' && !/^tt\d{5,10}$/.test(ref)) return res.sendStatus(404)
  const fb = /^(https:\/\/|\/(art|cover)\/)/.test(String(req.query.fb || '')) ? String(req.query.fb) : '' // never another site's http: or javascript:
  const url = await art.posterFor(kind, ref, { name: String(req.query.name || '').slice(0, 200), tv: req.query.tv === '1' }).catch(() => '')
  const to = url || fb
  res.set('cache-control', url ? 'public, max-age=86400' : 'public, max-age=3600')
  return to ? res.redirect(302, to) : res.sendStatus(404)
})
// Old links
app.get('/show/:src/:name', (req, res) => res.redirect(seriesHref(String(req.params.name || ''))))
// ------------------------------------------------------------------ genres
// IMDb genres, from Documentaries to Adult, across your library and the free online sources.
// Adult titles only show for people who switched on "Show adult titles" in their profile.
const KIDS_GENRES = new Set(['Family', 'Animation', 'Comedy', 'Adventure', 'Fantasy', 'Musical', 'Music', 'Sci-Fi'])
const genresFor = () => GENRES.filter(g => kidsMode() ? KIDS_GENRES.has(g.key) : !g.adult || adultOk())
// The free family films: everything there is meant for children, even what IMDb doesn't know
const kidsTag = results => (results || []).map(x => ({ ...x, kids: true }))
const genreLink = g => `/genres/${encodeURIComponent(g.key)}`
const inGenre = (i, g) => g.adult ? isAdult(i) : !!ratingFor(i)?.genres?.includes(g.key)
const genreChips = (cur, label = 'Genres') => `<div class="genre-chips"><span class="muted small">${label}</span>${genresFor().map(g =>
  `<a class="tab${cur === g ? ' on' : ''}" href="${genreLink(g)}">${esc(g.label)}</a>`).join('')}<a class="tab ghost-tab" href="/genres">All genres</a></div>`

app.get('/genres', (req, res) => {
  const lib = shown()
  const tiles = genresFor().map(g => {
    const mine = lib.filter(i => inGenre(i, g))
    const cover = mine.map(coverUrl).find(Boolean)
    return `<a class="genre-tile${g.key === 'Documentary' ? ' big' : ''}" href="${genreLink(g)}" style="--h:${hue(g.key)}">${cover ? `<img src="${esc(cover)}" alt="" loading="lazy">` : ''}
      <span class="g-name">${esc(g.label)}</span><span class="g-sub">${mine.length ? `${mine.length} in your library` : g.blurb ? esc(g.blurb) : 'Free online'}</span></a>`
  }).join('')
  res.send(page('Genres', `<div class="browse"><h1>Genres</h1>
    <p class="muted">Films and shows by genre, from your library and free online sources.${adultOk() ? '' : ' Adult titles are hidden for you; switch them on under <a class="link" href="/profiles?edit=1">People</a> if you want them.'}</p>
    <div class="genre-grid">${tiles}</div></div>`, { nav: 'discover' }))
})

app.get('/genres/:key', async (req, res) => {
  const g = GENRE[req.params.key]
  if (!g || (kidsMode() && !KIDS_GENRES.has(g.key))) return res.redirect('/genres')
  if (g.adult && !adultOk()) {
    return res.status(403).send(page('Adult', `<div class="empty-hero small"><h1>Adult titles are off for ${esc(meProfile().name)}</h1>
      <p class="muted">Switch on <b>Show adult titles</b> for this person under People, then come back.</p>
      <div class="btns" style="justify-content:center"><a class="btn primary" href="/profiles/${meProfile().id}/edit">Edit ${esc(meProfile().name)}</a><a class="btn" href="/genres">All genres</a></div></div>`, { nav: 'discover' }))
  }
  const q = String(req.query.q || '').trim().slice(0, 200)
  const mine = rankItems(shown().filter(i => (i.type === 'video' || i.type === 'auto') && inGenre(i, g)), {}, { sorts: ['best'], defaultSort: 'best' }).list.map(e => e.i)
  const r = await searchSource(genreSource(g), q)
  // Online results the Archive tags with this genre; when IMDb knows the title, it has to agree
  const fits = (kidsMode() && g.key === 'Family' ? kidsTag(r.results) : r.results).filter(x => { const rt = ratingFor(asItem(x)); return g.adult || !rt || rt.genres.includes(g.key) })
  const rk = rankItems(groupShows(fits), req.query, { sorts: VIDEO_SORTS_DISC.filter(k => k !== 'source'), defaultSort: 'best', toItem: asItem, dedupe: true })
  const hidden = Object.fromEntries([['q', q]].filter(([, v]) => v))
  const mineRow = mine.length ? `<section class="shelf flush"><div class="shelf-head"><h2>In your library</h2>${mine.length > 12 ? `<a href="/?type=video&genre=${encodeURIComponent(g.key)}">See all ${mine.length}</a>` : ''}</div>
    <div class="rail">${mine.slice(0, 30).map(i => card(i, { pct: progressPct(i) })).join('')}</div></section>` : ''
  res.send(page(g.label, `<div class="discover-head"><p class="kicker">Genre</p><h1>${esc(g.label)}</h1>${g.blurb ? `<p class="muted">${esc(g.blurb)}</p>` : ''}
    <form class="discover-search" action="${genreLink(g)}" method="get">${ICON.search}<input name="q" value="${esc(q)}" placeholder="Search ${esc(g.label.toLowerCase())}…" aria-label="Search ${esc(g.label)}"><button class="primary">Search</button></form>
    ${genreChips(g, '')}</div>
    <div class="browse genre-page">${mineRow}
      <h2>Free online${q ? ` · “${esc(q)}”` : ''}</h2><p class="muted small">From the Internet Archive${g.pt && !g.adult ? ', PeerTube' : ''}${g.more?.length ? ', NASA' : ''}. Best rated first when IMDb knows the title.</p>
      ${r.error ? `<p class="error">Couldn’t reach the online sources: ${esc(r.error)}</p>` : fits.length
        ? `${filterBar(genreLink(g), hidden, rk)}${rk.list.length ? `<div class="grid">${rk.list.map(e => discoverCard(e.x, false)).join('')}</div>` : '<p class="empty">Nothing matches these filters.</p>'}`
        : '<p class="empty">Nothing found.</p>'}</div>`, { nav: 'discover' }))
})

// A grown-up says a title is OK for kids, or isn't (kids profiles can't reach this: see KIDS_POST_OK)
app.post('/item/:id/kids', checkCsrf, inProfile, async (req, res) => {
  const item = find(req.params.id) || await getItem(req.params.id).catch(() => null)
  if (item) {
    kidsMarks[item.id] = req.body.ok === '1'
    saveKidsMarks()
    for (const p of profiles) if (p.kids) recCache.delete(p.id)
  }
  res.redirect(`/item/${encodeURIComponent(req.params.id)}?manage=1`)
})

// Mark a title in your library as adult (or not), when IMDb doesn't know it
app.post('/item/:id/adult', checkCsrf, inProfile, (req, res) => {
  const item = catalog.find(i => i.id === req.params.id)
  if (item) {
    if (req.body.adult === '1') item.adult = true
    else if (adultOk()) item.adult = false // only someone who can see adult titles can say one isn't
    save()
  }
  res.redirect(`/item/${encodeURIComponent(req.params.id)}?manage=1`)
})

// ------------------------------------------------------------------ for you
// Recommendations for each person, from what they watch (recent viewing counts more), what they
// save to My List, and IMDb genres. Candidates: free films online (the genre and film sources, which
// are cached) and unwatched things in your library. Adult titles only for people who chose them.
const nopeCache = new Map() // profile id -> Set of ids marked "not for me"
const nopes = pid => {
  if (!nopeCache.has(pid)) nopeCache.set(pid, new Set(readJson(profileFile(pid, 'foryou'), { hidden: [] }).hidden || []))
  return nopeCache.get(pid)
}
const saveNopes = pid => writeProfileFile(pid, 'foryou', { hidden: [...nopes(pid)].slice(-2000) })
const recCache = new Map() // profile id -> { at, sections }

// How much each genre is "you": time watched (halving every two months) plus a little per saved title
function tasteOf (pid) {
  const log = watchLog.load(pid)
  const st = storeOf(pid)
  const now = Date.now()
  const aff = {}
  const seen = [] // [{ i, w, r }] titles watched, most weight first
  for (const [id, e] of Object.entries(log.items)) {
    const i = find(id) || { id, title: e.title, type: e.type }
    if (i.type !== 'video' && i.type !== 'auto') continue
    const r = ratingFor(i)
    const w = Math.min(e.secs, 4 * 3600) * Math.pow(0.5, (now - (e.last || now)) / (60 * 86400_000))
    if (w < 60) continue
    seen.push({ i, w, r, last: e.last || 0 })
    for (const g of r?.genres || []) aff[g] = (aff[g] || 0) + w / Math.sqrt(r.genres.length)
  }
  for (const s of st.watchlist) {
    const i = find(s.id) || { id: s.id, title: s.title, type: s.type, year: s.year }
    const r = ratingFor(i)
    for (const g of r?.genres || []) aff[g] = (aff[g] || 0) + 1200 / Math.sqrt(r.genres.length)
  }
  const ok = profileById(pid)?.adult === true
  if (!ok) delete aff.Adult
  const total = Object.values(aff).reduce((a, b) => a + b, 0) || 1
  for (const g in aff) aff[g] /= total
  const top = Object.entries(aff).sort((a, b) => b[1] - a[1]).map(([g]) => g).filter(g => GENRE[g])
  return { aff, top, seen: seen.sort((a, b) => b.last - a.last), adult: ok, hasAny: seen.length > 0 || st.watchlist.length > 0 }
}

const dayHash = s => { let h = 2166136261; for (const c of s + stats_day()) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return ((h >>> 0) % 1000) / 1000 }
const stats_day = () => watchLog.dayKey()
const quality = r => r ? Math.max(0, (r.rating - 5) / 4.5) * Math.min(1, Math.log10(Math.max(r.votes, 1)) / 4.5) : 0.12
const normT = t => imdb.norm(imdb.parseRelease(t).title)

async function recommend (pid) {
  const hit = recCache.get(pid)
  if (hit && Date.now() - hit.at < 15 * 60_000) return hit.sections
  const taste = tasteOf(pid)
  const person = profileById(pid)
  const hidden = nopes(pid)
  const st = storeOf(pid)
  const done = id => Object.values(st.progress[id]?.files || {}).some(f => filePct(f) >= 0.9) || (watchLog.load(pid).items[id]?.secs || 0) > 40 * 60

  // the pool: your top genres online, the film sources, and your library
  const kid = person?.kids === true
  const genres = kid ? ['Family', 'Animation'] : [...new Set([...taste.top.slice(0, 4), 'Documentary'])].filter(g => GENRE[g] && (!GENRE[g].adult || taste.adult))
  const fetched = await Promise.all([
    ...genres.map(async g => { const r = await searchSource(genreSource(GENRE[g]), ''); return { g, r: kid && g === 'Family' ? { results: kidsTag(r.results) } : r } }),
    ...FILM_SOURCES().map(async s => ({ g: null, r: await searchSource(s, '') }))
  ])
  const pool = new Map() // key -> { i, x, r, genres, from }
  const add = (i, x, from) => {
    if (!i || (i.type !== 'video' && i.type !== 'auto')) return
    if (hidden.has(i.id) || done(i.id) || st.progress[i.id]) return
    if (!allowed(i, x)) return
    const r = ratingFor(i)
    const key = r?.id || normT(i.title)
    if (!key) return
    const prev = pool.get(key)
    const gs = r?.genres?.length ? r.genres : from ? [from] : []
    // the same film twice (library first, then other uploads): keep the first, note the genre it was found under
    if (prev) { if (!prev.r && from && !prev.genres.includes(from)) prev.genres.push(from); return }
    pool.set(key, { i, x, r, genres: gs, local: !x, from })
  }
  for (const i of shown()) add(i, null, null) // your library first: it wins over online copies
  for (const { g, r } of fetched) for (const x of r.results || []) add(asItem(x), x, g)
  const cands = [...pool.values()]
  const used = new Set()
  const take = (list, n) => { const out = []; for (const c of list) { if (out.length >= n) break; if (used.has(c.i.id)) continue; used.add(c.i.id); out.push(c) } return out }
  const sections = []
  const fit = c => c.genres.reduce((s, g) => s + (taste.aff[g] || 0), 0) / Math.max(1, Math.sqrt(c.genres.length))
  // the line under each card: rating, then the genres you like, then where it is; never empty
  const yearOf = c => c.r?.year || imdb.parseRelease(c.i.title).year || c.i.year || ''
  const tail = c => c.local ? 'in your library' : 'free online'
  const why = c => [c.r ? `★ ${c.r.rating.toFixed(1)}` : '', c.genres.filter(g => taste.aff[g]).slice(0, 2).map(g => GENRE[g]?.label || g).join(', '), tail(c)].filter(Boolean).join(' · ')
  const plain = c => [c.r ? `★ ${c.r.rating.toFixed(1)}` : '', yearOf(c), tail(c)].filter(Boolean).join(' · ')

  if (taste.hasAny) {
    const picks = cands.map(c => ({ c, s: fit(c) * 2.2 + quality(c.r) + (c.local ? 0.15 : 0) + dayHash(c.i.id) * 0.25 }))
      .filter(e => fit(e.c) > 0).sort((a, b) => b.s - a.s).map(e => e.c)
    const top = take(picks, 18)
    if (top.length >= 4) sections.push({ title: `Top picks for ${person?.name || 'you'}`, sub: 'From what you watch and save', items: top, why })
    // because you watched…
    const seeds = taste.seen.filter(s => s.r?.genres?.length).slice(0, 6)
    const seedDone = new Set()
    for (const s of seeds) {
      if (sections.filter(x => x.seed).length >= 2) break
      const sig = s.r.genres.slice().sort().join(',')
      if (seedDone.has(sig)) continue
      seedDone.add(sig)
      const G = new Set(s.r.genres)
      const yr = s.r.year || 0
      const like = cands.filter(c => c.r && c.r.id !== s.r.id && c.i.id !== s.i.id).map(c => {
        const both = c.genres.filter(g => G.has(g)).length
        const sim = both / new Set([...c.genres, ...G]).size + (yr && c.r?.year && Math.abs(c.r.year - yr) <= 12 ? 0.15 : 0)
        return { c, sim, s: sim * 1.6 + quality(c.r) + dayHash(c.i.id) * 0.15 }
      }).filter(e => e.sim >= 0.45).sort((a, b) => b.s - a.s).map(e => e.c)
      const row = take(like, 16)
      if (row.length >= 4) sections.push({ title: `Because you watched ${s.i.title}`, items: row, seed: s.i.id, why: plain })
    }
  }
  // your favourite genres, or documentaries to start with
  const favs = taste.top.length ? taste.top.slice(0, 2) : []
  for (const g of kid ? [...favs.filter(g => KIDS_GENRES.has(g)), 'Family', 'Animation'] : [...favs, 'Documentary']) {
    if (sections.filter(x => x.genre).length >= 2) break
    if (!GENRE[g] || sections.some(x => x.genre === g)) continue
    // titles IMDb knows first (a real film, with a rating), then the Archive's own uploads
    const score = c => (c.r ? 1 : 0) + quality(c.r) + dayHash(c.i.id) * 0.2
    const list = cands.filter(c => c.genres.includes(g)).sort((a, b) => score(b) - score(a))
    const row = take(list, 16)
    if (row.length >= 4) sections.push({ title: `More ${GENRE[g].label.toLowerCase()}${g === 'Documentary' && !favs.includes(g) ? ' to try' : ''}`, genre: g, more: genreLink(GENRE[g]), items: row, why: plain })
  }
  if (!taste.hasAny) {
    const best = take(cands.filter(c => c.r && c.r.votes >= 2000).sort((a, b) => quality(b.r) - quality(a.r)), 18)
    if (best.length >= 4) sections.unshift({ title: 'Great free films to start with', sub: 'Watch a few things and this fills with picks for you', items: best, why: plain })
  }
  const out = { sections, top: taste.top.slice(0, 4) }
  recCache.set(pid, { at: Date.now(), sections: out })
  return out
}
const recCard = (c, why) => card(c.i, { sub: why(c), nope: true })

// Home asks for these after the page is up, so Home never waits on the online sources
app.get('/foryou/rows', inProfile, async (req, res) => {
  const pid = meProfile().id
  let rec
  try { rec = await recommend(pid) } catch (e) { return res.send('') }
  res.send(rec.sections.map((s, n) => `<section class="shelf foryou"><div class="shelf-head"><h2>${esc(s.title)}</h2>${s.sub ? `<span class="muted small">${esc(s.sub)}</span>` : ''}<a href="${s.more || '/foryou'}">See all</a></div>
    <div class="rail">${s.items.map(c => recCard(c, s.why)).join('')}</div></section>`).join(''))
})
app.get('/foryou', async (req, res) => {
  const pid = meProfile().id
  const rec = await recommend(pid).catch(() => ({ sections: [], top: [] }))
  const tops = rec.top.map(g => `<a class="tab" href="${genreLink(GENRE[g])}">${esc(GENRE[g].label)}</a>`).join('')
  res.send(page('For you', `<div class="browse"><h1>For you</h1>
    <p class="muted">Picked for ${esc(meProfile().name)} from what you watch and save to My List. Press × on anything that isn’t for you and it won’t come back.</p>
    ${tops ? `<div class="genre-chips"><span class="muted small">Your genres</span>${tops}</div>` : ''}
    ${rec.sections.map(s => `<section class="stat-sec"><h2>${esc(s.title)}</h2><div class="grid">${s.items.map(c => recCard(c, s.why)).join('')}</div>${s.more ? `<p><a class="link" href="${s.more}">More ${esc(GENRE[s.genre]?.label || '')} →</a></p>` : ''}</section>`).join('') ||
      '<p class="empty">Nothing to suggest yet. The online sources may not be answering; try again in a minute.</p>'}
    ${nopes(pid).size ? `<form method="post" action="/foryou/reset" class="item-actions">${csrfField}<button class="ghost small">Bring back ${nopes(pid).size} hidden pick${nopes(pid).size === 1 ? '' : 's'}</button></form>` : ''}</div>`, { nav: 'home' }))
})
app.post('/api/foryou/nope', express.json({ limit: '1kb' }), inProfile, (req, res) => {
  if (req.get('x-csrf') !== csrf) return res.sendStatus(403)
  const id = String(req.body?.id || '').slice(0, 200)
  if (!id) return res.sendStatus(400)
  const pid = meProfile().id
  if (req.body.undo) nopes(pid).delete(id); else nopes(pid).add(id)
  saveNopes(pid)
  // drop it from the saved picks without working them all out again
  const hit = recCache.get(pid)
  if (hit && !req.body.undo) for (const s of hit.sections.sections) s.items = s.items.filter(c => c.i.id !== id)
  if (req.body.undo) recCache.delete(pid)
  res.json({ ok: true })
})
app.post('/foryou/reset', checkCsrf, inProfile, (req, res) => {
  const pid = meProfile().id
  nopes(pid).clear(); saveNopes(pid); recCache.delete(pid)
  res.redirect('/foryou')
})

// Keep the Discover front page ready, so it opens instantly
function warmDiscover () { for (const s of VISIBLE) searchSource(s, '').catch(() => {}) }
setTimeout(warmDiscover, 5000)
setInterval(warmDiscover, 50 * 60_000).unref()

// ------------------------------------------------------------------ status
function artworkStatus () {
  const s = art.status()
  return `<p class="muted">${s.found} of ${s.checked} titles have posters or details${s.pending ? ` · looking up ${s.pending} more…` : ''}. <a class="link" href="/settings#posters">Poster settings</a></p>`
}
function artworkSettings () {
  const s = art.status()
  return `<p class="muted">Movies &amp; shows come from ${s.tmdb ? 'TMDB, then Wikipedia' : 'Wikipedia'} (TV shows also from TVmaze), albums from MusicBrainz, books from Open Library, and your own videos get a frame from the video.</p>
    <form method="post" action="/artwork/key" class="subs-form">${csrfField}
      <label class="sel"><span>TMDB key</span><input name="key" type="password" autocomplete="off" placeholder="${s.tmdb ? 'Saved (paste a new one to change, or leave empty to remove)' : 'Optional: for sharper posters, backdrops and cast'}" style="min-width:300px"></label>
      <button class="small">Save</button></form>
    <p class="muted small">A TMDB key is free: make an account at themoviedb.org, then Settings → API. Either the “API Key” or the “Read Access Token” works.</p>
    <form method="post" action="/artwork/retry" class="inline">${csrfField}<button class="ghost small">Look again for missing ones</button></form>
    <form method="post" action="/artwork/retry" class="inline">${csrfField}<input type="hidden" name="all" value="1"><button class="ghost small">Redo all</button></form>`
}
function subsStatus () {
  const t = subs.tools()
  const jobs = subs.list().slice().reverse()
  const active = jobs.filter(j => j.state === 'queued' || j.state === 'running')
  const recent = jobs.filter(j => !active.includes(j)).slice(0, 8)
  const li = j => `<li><a href="/item/${esc(j.itemId)}"><span class="ep"><span class="ep-title">${esc(j.title)}</span><span class="muted small">${esc(jobText(j))}</span></span></a>
    ${active.includes(j) ? `<form method="post" action="/subs/cancel/${j.id}">${csrfField}<button class="ghost small">Cancel</button></form>` : ''}</li>`
  return `${t.ffmpeg ? '' : '<p class="error">ffmpeg isn’t installed, so subtitles can’t be made. See the README.</p>'}
    ${active.length ? `<ol class="eps subs-jobs">${active.map(li).join('')}</ol>` : '<p class="muted">Nothing being made right now.</p>'}
    ${recent.length ? `<details class="subs-recent"><summary class="muted small">Recently finished (${recent.length})</summary><ol class="eps subs-jobs">${recent.map(li).join('')}</ol>
      <form method="post" action="/subs/clear">${csrfField}<button class="ghost small">Clear finished</button></form></details>` : ''}`
}
function subsSettings () {
  const t = subs.tools()
  return `${t.ffmpeg ? '' : '<p class="error">ffmpeg isn’t installed, so subtitles can’t be made. See the README.</p>'}
        <form method="post" action="/subs/auto" class="subs-form auto-form">${csrfField}
      <label class="check"><input type="checkbox" name="on" value="1"${auto.on ? ' checked' : ''}> <b>Automatically make subtitles for new movies &amp; shows</b></label>
      <label class="sel"><span>Spoken language</span>${LANG_FIELD(auto.lang)}</label>
      <label class="check"><input type="checkbox" name="translate" value="1"${auto.translate ? ' checked' : ''}> Translate to English</label>
      <button class="small">Save</button></form>
    <p class="muted small">${auto.on ? 'On: new videos are queued as they arrive, including new episodes of shows you already have. Torrents are included once you’ve opened them.' : 'Off.'}</p>
    <h3 class="subs-sub">Videos already in your library</h3>
    <form method="post" action="/subs/all" class="subs-form">${csrfField}<label class="sel"><span>Spoken language</span>${LANG_FIELD()}</label>
      <label class="check"><input type="checkbox" name="translate" value="1"> Translate to English</label>
      <button class="small primary">Make subtitles for every movie &amp; show</button></form>
    <p class="muted small">Videos that already have subtitles are skipped. Whisper model: ${esc(t.model)}. About 10× faster than real time on a normal 4-core PC, so a 90-minute film takes 5–10 minutes.</p>`
}
// ------------------------------------------------------------------ library check
// Bad files, duplicates and names (see tidy.js and names.js). Nothing changes without a click.
tidy.init(DATA)
const LOCAL = i => i.origin === 'folder' || i.origin === 'upload'
const CHECKABLE = ['video', 'audio', 'pdf', 'epub', 'text']
function runCheck () {
  const entries = catalog.filter(LOCAL).map(i => ({ itemId: i.id, title: i.title, files: i.files.map((rel, idx) => ({ idx, rel, full: path.join(i.dir, rel), kind: kind(rel) })).filter(f => CHECKABLE.includes(f.kind)) }))
  return tidy.run(entries, folders, { probe: transcode.probe }).catch(err => console.error('library check:', err.message))
}
setTimeout(runCheck, 90_000).unref()
setInterval(runCheck, 24 * 60 * 60_000).unref()
const fileGone = r => { const i = find(r.itemId); return !i || !i.files || !i.files.includes(r.rel) }

// Copies of the same film or episode in different places (your folders, torrents, uploads)
function sameTitleGroups () {
  const g = new Map()
  for (const i of catalog) {
    if (i.origin === 'remote' || !(i.type === 'video' || i.type === 'auto')) continue
    const k = vKey(i); if (!k) continue
    if (!g.has(k)) g.set(k, [])
    g.get(k).push(i)
  }
  // torrent-only groups are handled already: the best-seeded one is used
  return [...g.values()].filter(list => list.length > 1 && !list.every(i => i.origin === 'torrent'))
}
// Best copy to keep: your own file over a download, then the sharpest, then the biggest
function copyScore (i) {
  const local = LOCAL(i)
  const q = swarm.qualityOf(rawName(i)).res || tidy.status().results?.heights?.[i.id] || 0
  const size = local ? i.files.reduce((n, f) => { try { return n + fs.statSync(path.join(i.dir, f)).size } catch { return n } }, 0) : 0
  return { local, q, size, seeds: healthOf(i)?.seeds ?? null }
}
// The same episode twice inside one of your folders
function sameEpisodeInside () {
  const out = []
  for (const i of catalog.filter(LOCAL)) {
    const by = new Map()
    i.files.forEach((rel, idx) => {
      if (kind(rel) !== 'video' || /sample/i.test(path.basename(rel))) return
      const e = parseEp(rel); if (!e || e.season == null) return
      const k = `${e.season}x${e.episode}`
      if (!by.has(k)) by.set(k, [])
      let size = 0; try { size = fs.statSync(path.join(i.dir, rel)).size } catch {}
      by.get(k).push({ idx, rel, size, ep: e })
    })
    for (const list of by.values()) if (list.length > 1) out.push({ item: i, files: list })
  }
  return out
}

// File renames to the standard pattern for one of your folders (see names.js)
function renamePlan (item) {
  if (item.origin !== 'folder' || (item.type !== 'video' && item.type !== 'auto')) return []
  const vids = item.files.filter(f => kind(f) === 'video' && !/(^|[\s._-])sample([\s._-]|$)/i.test(path.basename(f)))
  if (!vids.length) return []
  const pn = names.parseName(rawName(item))
  const eps = vids.filter(f => parseEp(f)?.season != null)
  const isShow = eps.length >= 2 || (eps.length === 1 && vids.length === 1 && !!pn.ep)
  let info
  if (isShow) info = { title: pn.title, isShow: true }
  else if (vids.length === 1) info = { title: pn.title, year: pn.year || ratingFor(item)?.year || null }
  else return []
  if (!info.title) return []
  const pairs = []
  const newBase = new Map() // video rel -> new base name (no extension)
  for (const v of (isShow ? eps : vids)) {
    const to = names.standardName(v, info)
    if (to) { pairs.push([v, to]); newBase.set(v, path.basename(to, path.extname(to))) } else newBase.set(v, path.basename(v, path.extname(v)))
  }
  // subtitles follow their video: the only video in the same folder, or the one whose name they start with
  for (const s of item.files.filter(f => kind(f) === 'subtitle' || /\.(ass|ssa|sub)$/i.test(f))) {
    const dir = path.dirname(s)
    const here = vids.filter(v => path.dirname(v) === dir)
    const sb = path.basename(s).toLowerCase()
    const v = here.length === 1 ? here[0] : here.find(x => sb.startsWith(path.basename(x, path.extname(x)).toLowerCase()))
    if (!v || !newBase.has(v)) continue
    const to = names.standardName(s, info, newBase.get(v))
    if (to) pairs.push([s, to])
  }
  // never two files onto one name, never onto a file that's there already
  const taken = new Set(item.files.map(f => f.toLowerCase()))
  const seen = new Set()
  return pairs.filter(([from, to]) => {
    const k = to.toLowerCase()
    if (seen.has(k) || (taken.has(k) && k !== from.toLowerCase()) || fs.existsSync(path.join(item.dir, to)) && to.toLowerCase() !== from.toLowerCase()) return false
    seen.add(k); return true
  })
}
const RENAMES = path.join(DATA, 'renames.json')
let renameLog = readJson(RENAMES, []) // [{ at, itemId, pairs: [[from, to]] }], newest last
function applyRenames (item, pairs, log = true) {
  const done = []
  for (const [from, to] of pairs) {
    const a = path.join(item.dir, from); const b = path.join(item.dir, to)
    if (!a.startsWith(item.dir) || !b.startsWith(item.dir)) continue
    try {
      if (fs.existsSync(b) && from.toLowerCase() !== to.toLowerCase()) continue
      fs.renameSync(a, b); done.push([from, to])
    } catch (err) { console.error('rename:', err.message) }
  }
  if (!done.length) return 0
  const map = Object.fromEntries(done)
  const files = item.files.map(f => map[f] || f)
  setFiles(item, files, map) // progress and subtitles follow the new names
  if (item.dir === item.folder && item.files.length === 1) item.key = path.join(item.dir, item.files[0]) // a single file in the folder itself
  if (item.coverFile && map[item.coverFile]) item.coverFile = map[item.coverFile]
  save()
  if (log) { renameLog.push({ at: Date.now(), itemId: item.id, pairs: done }); renameLog = renameLog.slice(-50); fs.writeFileSync(RENAMES, JSON.stringify(renameLog)) }
  return done.length
}
const titlePlan = () => catalog.filter(i => i.origin !== 'remote' && names.looksLikeRelease(i.title) && names.cleanTitle(i.title) !== i.title)
  .map(i => ({ item: i, to: names.cleanTitle(i.title) }))

const BAD_WHY = {
  missing: ['Missing', 'In your library, but the file isn’t there any more (moved, renamed or deleted).'],
  empty: ['Empty', 'The file is 0 bytes.'],
  unreadable: ['Can’t be read', 'Not a working video or audio file: damaged, or not what its name says.'],
  damaged: ['Damaged near the end', 'Plays, but breaks before the end. Usually a download that was cut off.'],
  sample: ['Sample clips', 'Short preview clips that came with a download.'],
  dead: ['Nobody sharing', 'Torrents no one is sharing right now: they won’t download.']
}

app.get('/tidy', (req, res) => {
  const st = tidy.status(); const r = st.results
  const tab = ['problems', 'duplicates', 'names'].includes(req.query.tab) ? req.query.tab : 'problems'
  const fileRow = (b, actions) => `<li><div class="t-file"><a href="/item/${b.itemId}"><b>${esc(b.title)}</b></a><span class="muted small">${esc(b.rel)}${b.size ? ' · ' + fmtBytes(b.size) : ''}${b.detail ? ' · ' + esc(b.detail) : ''}</span></div><div class="t-act">${actions}</div></li>`
  const post = (action, fields, label, cls = 'ghost small', confirm = '') => `<form method="post" action="${action}"${confirm ? ` onsubmit="return confirm(${esc(JSON.stringify(confirm))})"` : ''}>${csrfField}${Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(String(v))}">`).join('')}<button class="${cls}">${label}</button></form>`
  const canDelete = b => { const i = find(b.itemId); return i && LOCAL(i) }
  const delBtn = b => canDelete(b) ? post('/tidy/delete-file', { id: b.itemId, rel: b.rel, back: tab }, 'Delete file', 'ghost small danger', `Delete this file from your computer?\n\n${b.full}`) : ''

  // problems
  const bad = (r?.bad || []).filter(b => b.why === 'missing' ? !fileGone(b) && !fs.existsSync(b.full) : !fileGone(b))
  const dead = catalog.filter(i => i.origin === 'torrent' && healthOf(i)?.ok && healthOf(i).seeds === 0 && !started(i.id))
  const groups = Object.keys(BAD_WHY).map(why => {
    const list = why === 'dead' ? dead.map(i => ({ itemId: i.id, title: i.title, rel: rawName(i), size: 0 })) : bad.filter(b => b.why === why)
    if (!list.length) return ''
    const act = b => why === 'missing' ? post('/tidy/remove-missing', { id: b.itemId, back: tab }, 'Remove from list')
      : why === 'dead' ? post(`/tidy/remove-item`, { id: b.itemId, back: tab }, 'Remove from library')
        : delBtn(b) + (find(b.itemId)?.files?.length === 1 ? post('/tidy/remove-item', { id: b.itemId, back: tab }, 'Remove from library') : '')
    return `<section class="t-group"><h3>${BAD_WHY[why][0]} <span class="count">${list.length}</span></h3><p class="muted small">${BAD_WHY[why][1]}</p><ul class="t-list">${list.slice(0, 200).map(b => fileRow(b, act(b))).join('')}</ul></section>`
  }).join('')
  const partial = r?.partial?.length ? `<section class="t-group"><h3>Unfinished downloads <span class="count">${r.partial.length}</span></h3><p class="muted small">Files another app is still downloading, or left behind when a download stopped. Not in your library; finish or delete them in that app.</p>
    <ul class="t-list">${r.partial.slice(0, 100).map(p => `<li><div class="t-file"><span class="small">${esc(p.full)}</span><span class="muted small">${fmtBytes(p.size)}</span></div></li>`).join('')}</ul></section>` : ''
  const problemsCount = bad.length + dead.length

  // duplicates
  // keep the one with the tidiest name: not "Copy of…", "(1)", "- Copy"; then the shortest path
  const copyish = c => /(^copy of |[ _-]copy( \(\d+\))?(\.[^.]+)?$|\(\d+\)(\.[^.]+)?$)/i.test(path.basename(c.rel))
  const same = (r?.same || []).map(g => g.filter(c => !fileGone(c) && fs.existsSync(c.full)).sort((a, b) => copyish(a) - copyish(b) || a.full.length - b.full.length)).filter(g => g.length > 1)
  const titles = sameTitleGroups()
  const inside = sameEpisodeInside()
  const sameHtml = same.length ? `<section class="t-group"><h3>Exact copies <span class="count">${same.length}</span></h3><p class="muted small">The very same file more than once. Keep one.</p>${same.map(g => `<ul class="t-list boxed">${g.map((c, n) => fileRow(c, n === 0 ? '<span class="chip">keep</span>' : delBtn(c) + (find(c.itemId)?.files?.length === 1 ? post('/tidy/remove-item', { id: c.itemId, back: 'duplicates' }, 'Remove from library') : ''))).join('')}</ul>`).join('')}</section>` : ''
  const titleHtml = titles.length ? `<section class="t-group"><h3>Same title more than once <span class="count">${titles.length}</span></h3><p class="muted small">Different copies of the same film or episode. The suggested one is your own file before a download, then the sharpest, then the biggest.</p>${titles.map(list => {
    const scored = list.map(i => ({ i, s: copyScore(i) })).sort((a, b) => (b.s.local - a.s.local) || (b.s.q - a.s.q) || (b.s.size - a.s.size))
    return `<ul class="t-list boxed">${scored.map(({ i, s }, n) => `<li><div class="t-file"><a href="/item/${i.id}"><b>${esc(i.title)}</b></a><span class="muted small">${esc(originName(i))}${s.q ? ' · ' + swarm.qualityOf(rawName(i)).label : ''}${s.size ? ' · ' + fmtBytes(s.size) : ''}${s.seeds != null ? ` · ${s.seeds} seeds` : ''}${rawName(i) !== i.title ? ' · ' + esc(rawName(i)) : ''}</span></div>
      <div class="t-act">${n === 0 ? '<span class="chip fast">Suggested</span>' : ''}${post('/tidy/keep', { keep: i.id, others: list.filter(o => o !== i).map(o => o.id).join(','), back: 'duplicates' }, 'Keep this one', n === 0 ? 'small' : 'ghost small', 'Keep this copy and remove the others from your library? (Files in your folders stay on disk.)')}</div></li>`).join('')}</ul>`
  }).join('')}</section>` : ''
  const insideHtml = inside.length ? `<section class="t-group"><h3>Same episode twice in a folder <span class="count">${inside.length}</span></h3><p class="muted small">Only one plays in order; the other takes up space.</p>${inside.map(({ item, files }) => `<ul class="t-list boxed">${files.sort((a, b) => b.size - a.size).map((f, n) => fileRow({ itemId: item.id, title: `${item.title} · ${epLabel(f.ep)}`, rel: f.rel, size: f.size, full: path.join(item.dir, f.rel) }, n === 0 ? '<span class="chip">biggest</span>' : delBtn({ itemId: item.id, rel: f.rel, full: path.join(item.dir, f.rel) }))).join('')}</ul>`).join('')}</section>` : ''
  const torrentVersions = [...versionGroups().values()].filter(l => l.length > 1).length
  const dupesCount = same.length + titles.length + inside.length

  // names
  const tp = titlePlan()
  const plans = catalog.filter(i => i.origin === 'folder').map(i => ({ item: i, pairs: renamePlan(i) })).filter(p => p.pairs.length)
  const renameCount = plans.reduce((n, p) => n + p.pairs.length, 0)
  const lastRename = renameLog[renameLog.length - 1]
  const titlesHtml = `<section class="t-group"><h3>Titles <span class="count">${tp.length}</span></h3><p class="muted small">How things are called in Stream. Download-style names become clean titles: <code>Big.Buck.Bunny.2008.1080p.BluRay.x264</code> → <b>Big Buck Bunny (2008)</b>, episodes → <b>Show S01E02</b>. The original name is kept for quality and versions. New things get clean titles automatically.</p>
    ${tp.length ? `${post('/tidy/titles', { back: 'names' }, `Clean up ${tp.length} title${tp.length === 1 ? '' : 's'}`, 'small')}<ul class="t-list">${tp.slice(0, 300).map(({ item, to }) => `<li><div class="t-file"><span class="small muted">${esc(item.title)}</span><b>→ ${esc(to)}</b></div></li>`).join('')}</ul>` : '<p class="ok-note">All titles are clean.</p>'}</section>`
  const filesHtml = `<section class="t-group"><h3>File names on your computer <span class="count">${renameCount}</span></h3><p class="muted small">Renames your own files to the pattern most media apps use: films <b>Title (Year).mkv</b>, episodes <b>Show - S01E02.mkv</b>, subtitles next to them with their language kept (<b>Title (Year).en.srt</b>). Files stay in the folders they're in. Only your folders, never downloads still being shared. Your place in each video is kept, and you can undo.</p>
    ${lastRename && find(lastRename.itemId) ? post('/tidy/undo-rename', { back: 'names' }, `Undo last rename (${esc(find(lastRename.itemId).title)}, ${lastRename.pairs.length} file${lastRename.pairs.length === 1 ? '' : 's'})`, 'ghost small') : ''}
    ${plans.length ? `${plans.length > 1 ? post('/tidy/rename-all', { back: 'names' }, `Rename all ${renameCount} files`, 'small', `Rename ${renameCount} files on your computer? You can undo each folder afterwards.`) : ''}${plans.map(({ item, pairs }) => `<div class="t-plan"><div class="t-plan-head"><a href="/item/${item.id}"><b>${esc(item.title)}</b></a>${post('/tidy/rename', { id: item.id, back: 'names' }, `Rename ${pairs.length}`, 'ghost small')}</div>
      <ul class="t-list">${pairs.slice(0, 60).map(([a, b]) => `<li><div class="t-file"><span class="small muted">${esc(a)}</span><span class="small">→ ${esc(b)}</span></div></li>`).join('')}${pairs.length > 60 ? `<li class="muted small">…and ${pairs.length - 60} more</li>` : ''}</ul></div>`).join('')}` : '<p class="ok-note">Your files already follow the pattern (or Stream can’t tell what they are: films need a year, episodes need S01E02-style numbers).</p>'}</section>`
  const namesCount = tp.length + renameCount

  const tabs = [['problems', 'Problems', problemsCount], ['duplicates', 'Duplicates', dupesCount], ['names', 'Names', namesCount]]
  const body = tab === 'problems' ? (groups + partial || `<p class="ok-note">${r ? 'No problems found.' : 'Not checked yet.'}</p>`)
    : tab === 'duplicates' ? (sameHtml + titleHtml + insideHtml || '<p class="ok-note">No duplicates found.</p>') + (torrentVersions ? `<p class="muted small">${torrentVersions} title${torrentVersions === 1 ? ' has' : 's have'} several torrent versions; the one with the most seeds is used automatically (see each title's Versions).</p>` : '')
      : titlesHtml + filesHtml
  const progress = st.running ? `<p class="loading"><span class="spinner"></span>Checking ${st.done} of ${st.total} files…</p>` : ''
  res.send(page('Library check', `<div class="narrow-page tidy"><h1>Library check</h1>
    <p class="muted">Files that won't play well, copies of the same thing, and tidy names. ${r ? `Last checked ${new Date(r.at).toLocaleString()} (${r.checked} files).` : ''}</p>
    <div class="t-top">${st.running ? '' : post('/tidy/run', { back: tab }, r ? 'Check again' : 'Check now', 'small')}${progress}</div>
    ${req.query.done ? `<p class="notice">${esc(String(req.query.done).slice(0, 200))}</p>` : ''}
    <nav class="t-tabs">${tabs.map(([k, l, n]) => `<a href="/tidy?tab=${k}"${k === tab ? ' class="on" aria-current="page"' : ''}>${l}${n ? ` <span class="count">${n}</span>` : ''}</a>`).join('')}</nav>
    ${body}</div>`, { nav: 'status', refresh: st.running ? 3 : undefined }))
})

const backTo = (req, msg) => `/tidy?tab=${['problems', 'duplicates', 'names'].includes(req.body.back) ? req.body.back : 'problems'}${msg ? '&done=' + encodeURIComponent(msg) : ''}`
app.post('/tidy/run', checkCsrf, (req, res) => { runCheck(); setTimeout(() => res.redirect(backTo(req)), 300) })
app.post('/tidy/remove-item', checkCsrf, async (req, res) => {
  const item = find(String(req.body.id || ''))
  if (item && item.origin !== 'remote') await removeFromLibrary(item)
  res.redirect(backTo(req, item ? `Removed “${item.title}” from your library.` : ''))
})
app.post('/tidy/keep', checkCsrf, async (req, res) => {
  const keep = find(String(req.body.keep || ''))
  const others = String(req.body.others || '').split(',').map(find).filter(i => i && i !== keep && i.origin !== 'remote')
  for (const o of others) { if (keep) collections.replace(o.id, keep); await removeFromLibrary(o) }
  res.redirect(backTo(req, keep ? `Kept “${keep.title}”, removed ${others.length} other cop${others.length === 1 ? 'y' : 'ies'} from your library.` : ''))
})
app.post('/tidy/remove-missing', checkCsrf, async (req, res) => {
  const item = find(String(req.body.id || ''))
  if (!item || !LOCAL(item)) return res.redirect(backTo(req))
  const left = item.files.filter(f => fs.existsSync(path.join(item.dir, f)))
  if (!left.some(isMedia)) await removeFromLibrary(item)
  else { setFiles(item, left); save() }
  res.redirect(backTo(req, `Tidied “${item.title}”.`))
})
app.post('/tidy/delete-file', checkCsrf, async (req, res) => {
  const item = find(String(req.body.id || ''))
  const rel = String(req.body.rel || '')
  if (!item || !LOCAL(item) || !item.files.includes(rel)) return res.redirect(backTo(req))
  const full = path.resolve(item.dir, rel)
  if (!full.startsWith(path.resolve(item.dir) + path.sep)) return res.redirect(backTo(req))
  try { fs.rmSync(full, { force: true }) } catch (err) { return res.redirect(backTo(req, `Couldn’t delete it: ${err.message}`)) }
  const left = item.files.filter(f => f !== rel)
  if (!left.some(isMedia)) await removeFromLibrary(item)
  else { setFiles(item, left); save() }
  res.redirect(backTo(req, `Deleted ${path.basename(rel)}.`))
})
app.post('/tidy/titles', checkCsrf, (req, res) => {
  const plan = titlePlan()
  for (const { item, to } of plan) { item.name = item.name || item.title; item.title = to }
  if (plan.length) { save(); docs.clear() }
  res.redirect(backTo(req, `Cleaned up ${plan.length} title${plan.length === 1 ? '' : 's'}.`))
})
app.post('/tidy/rename', checkCsrf, (req, res) => {
  const item = find(String(req.body.id || ''))
  const n = item ? applyRenames(item, renamePlan(item)) : 0
  res.redirect(backTo(req, `Renamed ${n} file${n === 1 ? '' : 's'}${item ? ` in “${item.title}”` : ''}.`))
})
app.post('/tidy/rename-all', checkCsrf, (req, res) => {
  let n = 0
  for (const item of catalog.filter(i => i.origin === 'folder')) n += applyRenames(item, renamePlan(item))
  res.redirect(backTo(req, `Renamed ${n} file${n === 1 ? '' : 's'}.`))
})
app.post('/tidy/undo-rename', checkCsrf, (req, res) => {
  const last = renameLog.pop()
  fs.writeFileSync(RENAMES, JSON.stringify(renameLog))
  const item = last && find(last.itemId)
  const n = item ? applyRenames(item, last.pairs.map(([a, b]) => [b, a]).filter(([b]) => item.files.includes(b)), false) : 0
  res.redirect(backTo(req, n ? `Put back ${n} file name${n === 1 ? '' : 's'}.` : 'Nothing to put back: those files have changed since.'))
})

app.get('/status', (req, res) => {
  const rows = [...active.keys()].map(id => {
    const item = find(id); const t = loaded.get(id)
    return `<li><a href="/item/${id}"><span class="ep"><span class="ep-title">${esc(item?.title || id)}</span></span>
      <span class="chips">${t ? stats(t) : '<span class="chip">starting…</span>'}</span></a></li>`
  })
  const count = t => catalog.filter(i => i.type === t).length
  res.send(page('Status', `<div class="narrow-page"><div class="page-head"><h1>Status</h1><a class="btn small ghost" href="/settings">⚙ Settings</a></div>
    <div class="tiles" data-live="tiles"><div class="tile"><b>↓ ${fmtBytes(client.downloadSpeed)}/s</b><span>Download</span></div>
    <div class="tile"><b>↑ ${fmtBytes(client.uploadSpeed)}/s</b><span>Upload</span></div>
    <div class="tile"><b>${active.size}</b><span>Active torrents</span></div>
    <div class="tile"><b>${catalog.length}</b><span>In library</span></div></div>
    <h2>Active torrents</h2><div data-live="torrents">
    ${rows.length ? `<ol class="eps">${rows.join('')}</ol>` : '<p class="muted">Nothing running. Torrents start when you open one.</p>'}
    ${rows.length ? `<form method="post" action="/stop-all">${csrfField}<button class="ghost">Stop all</button></form>` : ''}</div>
    ${CLOUD ? '' : `<h2 id="downloads">Downloads</h2><div data-live="downloads">${downloadsStatus()}</div>`}
    <h2 id="subtitles">Subtitles</h2><div data-live="subs">${subsStatus()}</div>
    <h2 id="artwork">Posters &amp; info</h2><div data-live="art">${artworkStatus()}</div>
    <h2>Library</h2><p><a class="btn small" href="/tidy">Library check: bad files, duplicates, names →</a> <a class="btn small" href="/stats">Stats: what everyone watches →</a></p><p class="muted" data-live="library">${count('video')} movies &amp; TV · ${count('audio')} music · ${count('book')} book${count('book') === 1 ? '' : 's'} · ${count('other') + count('auto')} other · ${folders.length} folder${folders.length === 1 ? '' : 's'} watched</p></div>`,
  { nav: 'status' }))
})

// ------------------------------------------------------------------ settings
// Everything you set once, in one place (Status is for what's happening right now)
app.get('/settings', (req, res) => {
  const sec = (id, title, body) => `<section class="set-sec" id="${id}"><h2>${title}</h2>${body}</section>`
  res.send(page('Settings', `<div class="narrow-page settings"><h1>Settings</h1>
    ${sec('tv', 'TV mode', `<p class="muted">A big-screen Stream for a TV or a computer plugged into one: move with the arrow keys or a TV remote, OK to choose, Back to go back. Smart TVs and TV sticks get it by themselves. This is remembered on each screen.</p>
      <p class="btns"><a class="btn small" href="/?tv=1">Turn on here</a><a class="btn small ghost" href="/settings?tv=0">Turn off here</a></p>`)}
    ${sec('people', 'People', `<p class="muted">Everyone gets their own My List, Continue watching and shows they follow. Kids get a simpler Stream with an age limit.</p><p class="btns"><a class="btn small" href="/profiles?edit=1">Edit people</a></p>`)}
    ${sec('posters', 'Posters &amp; info', artworkSettings())}
    ${CLOUD ? '' : sec('subtitles', 'Subtitles', subsSettings())}
    ${sec('imdb', 'IMDb ratings', `<div data-live="imdb"><p class="muted">${(s => s.state === 'ready' ? `${s.count.toLocaleString()} titles, updated ${new Date(s.builtAt).toLocaleDateString()}. Refreshed automatically every week.` : s.state === 'building' || s.state === 'loading' ? 'Downloading IMDb’s data files (about 240 MB, takes a minute or two)…' : s.state === 'error' ? `Couldn’t download IMDb’s data: ${esc(s.error)}` : process.env.IMDB === 'off' ? 'Turned off (IMDB=off).' : 'Not downloaded yet.')(imdb.status())}${imdb.status().error && imdb.status().state === 'ready' ? ` Last refresh failed: ${esc(imdb.status().error)}` : ''}</p>
    ${process.env.IMDB !== 'off' && imdb.status().state !== 'building' ? `<form method="post" action="/imdb/refresh">${csrfField}<button class="ghost small">${imdb.status().state === 'ready' ? 'Refresh now' : 'Download now'}</button></form>` : ''}</div>`)}
    ${CLOUD ? '' : sec('phone', 'Phones and away from home', `<p class="muted">Use Stream on your phone on the same Wi-Fi, or anywhere with Tailscale.</p><p class="btns"><a class="btn small" href="/phone">Set it up</a></p>`)}
    ${sec('library', 'Library', `<p class="btns"><a class="btn small" href="/tidy">Library check: bad files, duplicates, names</a><a class="btn small" href="/stats">Stats</a>${CLOUD ? '' : '<a class="btn small" href="/add">Folders and adding</a>'}</p>`)}
    ${sec('about', 'About', `<p class="muted">${process.env.STREAM_VERSION ? `Stream ${esc(process.env.STREAM_VERSION)} for Windows. Updates show up by the Stream icon next to the clock.` : CLOUD ? 'Stream on the web.' : 'Stream.'} Free and legal sources only: open libraries, public domain and Creative Commons.</p>`)}
  </div>`, { nav: 'settings' }))
})

app.post('/stop-all', checkCsrf, async (req, res) => {
  for (const id of [...active.keys()]) await stopTorrent(id, false)
  res.redirect('/status')
})

// ------------------------------------------------------------------ automatic subtitles
// New movies and shows are queued for subtitles as they arrive (on by default). A show that gains
// episodes is queued again; the job skips episodes that already have subtitles. Torrents count once
// they've been opened, since making subtitles means downloading the whole video.
const AUTO_FILE = path.join(DATA, 'autosubs.json')
let auto = readJson(AUTO_FILE, null)
const saveAuto = () => fs.writeFileSync(AUTO_FILE, JSON.stringify(auto))
const autoSig = i => i.origin === 'folder' || i.origin === 'upload' ? String(i.files.filter(f => kind(f) === 'video').length) : '1'
const autoEligible = i => i.type === 'video' && (i.origin !== 'folder' && i.origin !== 'upload' ? true : autoSig(i) !== '0')
// Mark everything in the library now as seen, so turning this on doesn't queue the whole backlog
function autoSnapshot () { auto.seen = Object.fromEntries(catalog.filter(autoEligible).map(i => [i.id, autoSig(i)])) }
if (!auto) { auto = { on: true, lang: 'en', translate: false, seen: {} }; autoSnapshot(); saveAuto() }

var autoTimer // var: save() can run before this line during startup
function autoSubsSoon () { clearTimeout(autoTimer); autoTimer = setTimeout(autoSubsSweep, 3000) }
function autoSubsSweep () {
  if (!auto?.on || !subs.tools().ffmpeg) return
  let changed = false
  for (const i of catalog) {
    if (!autoEligible(i)) continue
    const sig = autoSig(i)
    if (auto.seen[i.id] === sig) continue
    auto.seen[i.id] = sig
    subs.enqueue(i.id, i.title, { lang: auto.lang, translate: auto.translate })
    changed = true
  }
  // forget items that left the library
  for (const id of Object.keys(auto.seen)) if (!find(id)) { delete auto.seen[id]; changed = true }
  if (changed) saveAuto()
}
if (!CLOUD) setInterval(autoSubsSweep, 5 * 60_000).unref()

app.post('/subs/auto', checkCsrf, (req, res) => {
  const on = req.body.on === '1'
  if (on && !auto.on) autoSnapshot() // only videos added from now on
  auto = { ...auto, on, lang: subs.LANGS[req.body.lang] ? String(req.body.lang) : auto.lang, translate: req.body.translate === '1' }
  saveAuto()
  res.redirect('/settings#subtitles')
})

// ------------------------------------------------------------------ artwork
art.init(DATA, async id => {
  const w = allStores().map(st => st.watchlist.find(x => x.id === id)).find(Boolean)
  const item = find(id) || (w && { ...w, origin: 'remote' })
  if (!item || item.live) return null
  const local = item.origin === 'folder' || item.origin === 'upload'
  const firstOf = k => local ? item.files.filter(f => kind(f) === k).sort()[0] : null
  if (item.type === 'video' || item.type === 'auto') {
    if (imdb.status().state === 'loading' || imdb.status().state === 'building') return { wait: true }
    const r = ratingFor(item)
    const video = firstOf('video')
    if (r) return { kind: 'film', imdb: r.id, tv: /series|mini/i.test(r.type || ''), frameInput: video && !item.coverFile ? path.join(item.dir, video) : null }
    if (video && !item.coverFile) return { kind: 'frame', input: path.join(item.dir, video) }
    return null
  }
  if (item.type === 'audio' && local && !item.coverFile) {
    const a = firstOf('audio')
    return a ? { kind: 'album', title: item.title, input: path.join(item.dir, a) } : null
  }
  if (item.type === 'book' && !item.poster && !item.coverFile) return { kind: 'book', title: imdb.parseRelease(item.title).title, author: item.creator || '' }
  return null
})
var artTimer
function artworkSoon () { clearTimeout(artTimer); artTimer = setTimeout(() => { const ids = [...catalog.map(i => i.id), ...allStores().flatMap(st => st.watchlist.map(w => w.id)), ...collections.all().flatMap(c => c.items.map(e => e.id))]; art.request(ids); art.fillCredits(ids) }, 4000) }
artworkSoon()

// ------------------------------------------------------------------ phone
const qr = url => QRCode.toString(url, { type: 'svg', margin: 2, errorCorrectionLevel: 'M', color: { dark: '#000000', light: '#ffffff' } })
app.get('/phone', async (req, res) => {
  const urls = lanOn() ? [`http://${localname.hostName()}:${PORT}`, ...lanUrls()] : []
  const here = fromHere(req)
  const msg = { on: 'Phone access is on.', off: 'Phone access is off.', pw: hasPassword() ? 'Password saved. Other devices need to log in again.' : 'Password removed.' }[req.query.done] || ''
  const codes = await Promise.all(urls.map(async u => `<div class="qr-card"><div class="qr">${await qr(u)}</div><a href="${esc(u)}">${esc(u.replace('http://', ''))}</a></div>`))
  const fixed = !!ENV_HOST
  const ts = lanOn() ? await tailscale.info() : null
  const tsUrls = ts?.running ? [...new Set([ts.name, ...ts.ips].filter(Boolean))].map(h => `http://${h}:${PORT}`) : []
  const tsCodes = await Promise.all(tsUrls.slice(0, 1).map(async u => `<div class="qr-card"><div class="qr">${await qr(u)}</div><a href="${esc(u)}">${esc(u.replace('http://', ''))}</a></div>`))
  const https = ts?.running ? await tailscale.serveStatus(PORT).catch(() => ({ on: false })) : { on: false }
  const httpsCode = https.on ? `<div class="qr-card"><div class="qr">${await qr(https.url)}</div><a href="${esc(https.url)}">${esc(https.url.replace('https://', ''))}</a></div>` : ''
  const httpsMsg = { https: 'Secure address is on.', nohttps: 'Secure address is off.' }[req.query.done] || ''
  const httpsErr = String(req.query.err || '').slice(0, 300); const httpsLink = /^https:\/\/login\.tailscale\.com\/[\w/?=&.-]+$/.test(String(req.query.link || '')) ? String(req.query.link) : ''
  const httpsPart = !ts?.running ? '' : `<h3 id="https">Secure address (https)</h3>
    ${httpsMsg ? `<p class="note">${esc(httpsMsg)}</p>` : ''}${httpsErr ? `<p class="error">${esc(httpsErr)}${httpsLink ? ` <a href="${esc(httpsLink)}" target="_blank" rel="noopener">Turn it on here</a>, then try again.` : ''}</p>` : ''}
    ${https.on
      ? `<p>Open this on your phone (with Tailscale on) to <b>install Stream as a full app</b>, at home or away:</p><div class="qr-list">${httpsCode}</div>
         <p class="muted small">Only your own Tailscale devices can open it. The password, if you set one, still applies.</p>
         ${here ? `<form method="post" action="/phone/https">${csrfField}<input type="hidden" name="on" value="0"><button class="ghost small">Turn the secure address off</button></form>` : ''}`
      : `<p class="muted small">Android only installs Stream as a full-screen app from an https address. Tailscale can give this computer one, free, that only your devices can open.</p>
         ${here ? `<form method="post" action="/phone/https">${csrfField}<input type="hidden" name="on" value="1"><button class="ghost">Turn on a secure address</button></form>` : '<p class="muted small">Turn it on from the computer Stream runs on.</p>'}`}`
  const installHelp = `<h2 id="install">Install it as an app</h2>
    <div id="install-now" class="install-now" hidden><button type="button" class="btn primary" id="install-btn">${ICON.plus} Install Stream</button><span class="muted small">Adds Stream to your home screen or apps, opening full screen.</span></div>
    <p id="installed-note" class="note" hidden>You’re using the installed app.</p>
    <ul class="help">
      <li><b>iPhone or iPad (Safari):</b> tap Share <span class="muted">(the square with an arrow)</span>, then <b>Add to Home Screen</b>. It opens full screen like an app.</li>
      <li><b>Android (Chrome):</b> tap <b>⋮</b>, then <b>Add to Home screen</b>. From an http:// address it’s a shortcut that opens in Chrome; for a proper full-screen app, use the secure https address under “Away from home”.</li>
      <li><b>Computer (Chrome or Edge):</b> the install icon at the right end of the address bar, or menu → <b>Install Stream</b>.</li>
    </ul>`
  const away = !lanOn() ? '' : `<h2 id="tailscale">Away from home</h2>
    ${ts.running
      ? `<p>Tailscale is on. On your phone, open the Tailscale app (signed in with the same account), then go to:</p>
         <div class="qr-list">${tsCodes.join('')}</div>
         ${tsUrls.length > 1 ? `<p class="muted small">Also works: ${tsUrls.slice(1).map(u => `<a href="${esc(u)}">${esc(u.replace('http://', ''))}</a>`).join(' · ')}</p>` : ''}
         <p class="muted small">Works on mobile data or any Wi-Fi. Only your own Tailscale devices can reach it. Video uses your phone's data, so watch the data plan.</p>`
      : ts.installed
        ? '<p>Tailscale is installed but not connected. Open Tailscale on this computer and sign in (or switch it on), then reload this page.</p>'
        : `<p>Watch on mobile data or anywhere else with <b>Tailscale</b>, a free app that privately links your own devices. Nothing to change on your router.</p>
           <ol class="help">
             <li>On this computer, install Tailscale from <b>tailscale.com/download</b> (Windows: or run <code>winget install Tailscale.Tailscale</code>) and sign in.</li>
             <li>On your phone, install <b>Tailscale</b> from the App Store or Play Store and sign in with the <b>same account</b>.</li>
             <li>Reload this page. Your away-from-home address and QR code show up here.</li>
           </ol>`}`
  res.send(page('Phone', `<div class="narrow-page"><h1>Use it on your phone</h1>
    ${msg ? `<p class="note">${esc(msg)}</p>` : ''}
    ${lanOn()
      ? `${urls.length > 1 ? `<p>On your phone, on the <b>same Wi-Fi</b>, type this into the browser:</p><p><b class="big-addr">${esc(urls[0].replace('http://', ''))}</b></p>
           <p class="muted small">If that name doesn't open (some Android phones don't support it), scan a code instead — point the camera at it.</p>
           <div class="qr-list">${codes.slice(1).join('')}</div>
`
         : '<p>Phone access is on, but this computer doesn’t seem to be on a home network right now.</p>'}`
      : '<p>Right now Stream only opens on this computer. Turn on phone access to watch on your phone, tablet or TV browser. Only devices on your home network can connect; the internet can’t.</p>'}
    ${fixed
      ? `<p class="muted">Phone access is set by the HOST setting when Stream starts (HOST=${esc(ENV_HOST)}).</p>`
      : here
        ? `<form method="post" action="/phone" class="panel phone-form">${csrfField}
            ${lanOn()
              ? `<input type="hidden" name="lan" value="0"><button class="ghost">Turn phone access off</button>`
              : `<input type="hidden" name="lan" value="1"><button class="primary">Turn on phone access</button>`}
          </form>`
        : `<p class="muted">Change these settings on the computer Stream runs on.</p>
           ${hasPassword() ? `<form method="post" action="/logout">${csrfField}<button class="ghost">Log out on this device</button></form>` : ''}`}
    ${installHelp}
    ${here && !ENV_PASSWORD ? `<details class="panel"><summary>${hasPassword() ? 'Password: on' : 'Password (optional, off)'}</summary>
        <p class="muted small">Without one, anyone on your Wi-Fi can open Stream. With one, other devices ask for it once; this computer never does.</p>
        <form method="post" action="/phone/password">${csrfField}<label>${hasPassword() ? 'New password' : 'Password'}<input type="password" name="password" minlength="4" required autocomplete="new-password"></label>
        <button class="ghost small">Save</button></form>
        ${hasPassword() ? `<form method="post" action="/phone/password">${csrfField}<input type="hidden" name="remove" value="1"><button class="ghost small">Remove password</button></form>` : ''}</details>` : ''}
    ${lanOn() && here ? `<h2>Phone can’t open it?</h2><ul class="help">
      <li>Make sure the phone is on the same Wi-Fi, not mobile data.</li>
      ${process.env.STREAM_APP === 'windows' ? '<li><b>Windows:</b> run the Stream installer again (download it from the Releases page) and tick <b>Let phones and tablets on my Wi-Fi use Stream</b>.</li>' : ''}
      <li><b>Windows:</b> when it asked “Allow Node.js through the firewall?”, it needed <b>Allow</b> with <b>Private networks</b> ticked.
        If you missed that, open PowerShell <b>as administrator</b> and run:
        <pre class="copy">New-NetFirewallRule -DisplayName "Stream" -Direction Inbound -Protocol TCP -LocalPort ${PORT} -Action Allow -Profile Private</pre></li>
      <li><b>Windows:</b> your Wi-Fi must be a <b>Private</b> network: Settings → Network &amp; internet → Wi-Fi → your network → Private network.</li>
      <li><b>Mac:</b> if it asks whether node may accept incoming connections, choose Allow.</li>
      <li>Some routers keep devices apart (“guest network” or “AP/client isolation”). Use the main Wi-Fi.</li></ul>` : ''}
    ${away}${httpsPart}
  </div>`, { nav: 'phone' }))
})
const onlyHere = (req, res, next) => (fromHere(req) ? next() : res.status(403).send(errorPage('Change this on the computer Stream runs on.', '/phone')))
app.post('/phone', checkCsrf, onlyHere, (req, res) => {
  if (ENV_HOST) return res.redirect('/phone')
  const on = req.body.lan === '1'
  network.lan = on
  saveNetwork()
  res.set('Connection', 'close').redirect(303, '/phone?done=' + (on ? 'on' : 'off'))
  res.on('finish', () => setTimeout(listen, 200))
})
app.post('/phone/https', checkCsrf, onlyHere, async (req, res) => {
  try {
    if (req.body.on === '1') await tailscale.serveOn(PORT)
    else await tailscale.serveOff()
    res.redirect(303, '/phone?done=' + (req.body.on === '1' ? 'https' : 'nohttps') + '#https')
  } catch (err) {
    res.redirect(303, `/phone?err=${encodeURIComponent(err.message)}${err.link ? '&link=' + encodeURIComponent(err.link) : ''}#https`)
  }
})
app.post('/phone/password', checkCsrf, onlyHere, (req, res) => {
  if (ENV_PASSWORD) return res.redirect(303, '/phone')
  const pw = String(req.body.password || '')
  if (req.body.remove === '1') delete network.hash
  else if (pw.length < 4) return res.status(400).send(errorPage('Pick a password of at least 4 characters.', '/phone'))
  else network.hash = hashPassword(pw)
  saveNetwork()
  sessions.clear(); saveSessions()
  res.redirect(303, '/phone?done=pw')
})

// ------------------------------------------------------------------ start
// The subtitle maker reads local files directly and everything else through our own stream URL
const selfHost = !ENV_HOST || ['0.0.0.0', '::', '127.0.0.1', 'localhost'].includes(ENV_HOST) ? '127.0.0.1' : ENV_HOST
transcode.init(DATA)
subs.init(DATA, {
  async resolve (id) {
    const item = await getItem(id).catch(() => null)
    if (!item) return null
    const files = await getFiles(item)
    const local = item.origin === 'folder' || item.origin === 'upload'
    return {
      title: item.title,
      files: indexed(files).filter(r => r.k === 'video' && !r.f.missing).sort(byPath).map(r => ({
        idx: r.idx, name: r.f.name, hasSubs: hasSubs(item, files, r.idx),
        input: local ? path.join(item.dir, r.f.path) : `http://${selfHost.includes(':') ? `[${selfHost}]` : selfHost}:${PORT}/stream/${encodeURIComponent(item.id)}/${r.idx}`,
        headers: local ? null : { 'X-Internal': INTERNAL }
      }))
    }
  }
})
// Pick up new files in your folders on startup
for (const f of folders) scanFolder(f)

// Addresses other devices on your network can use, home Wi-Fi ones (192.168…) first
function lanUrls () {
  const out = []
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (/vethernet|wsl|docker|virtualbox|vmware|hyper-v|loopback|tailscale|zerotier/i.test(name)) continue
    for (const a of addrs || []) if (a.family === 'IPv4' && !a.internal && isPrivate(a.address) && !tailscale.isTailscaleIp(a.address) && !a.address.startsWith('169.254.')) out.push(`http://${a.address}:${PORT}`)
  }
  return out.sort((a, b) => (b.includes('//192.168.') - a.includes('//192.168.')))
}

let server = null
function listen () {
  const host = listenHost()
  const start = () => {
    server = app.listen(PORT, host, () => {
      console.log(`Stream running at http://127.0.0.1:${PORT}`)
      if (lanOn()) {
        localname.start(process.env.NAME || 'stream')
        console.log(`  On your phone (same Wi-Fi): http://${localname.hostName()}:${PORT}`)
        for (const u of lanUrls()) console.log(`  or: ${u}`)
        tailscale.info().then(async t => {
          if (!t.running) return
          console.log(`  Away from home (Tailscale): http://${t.name || t.ips[0]}:${PORT}`)
          const h = await tailscale.serveStatus(PORT).catch(() => ({}))
          if (h.on) console.log(`  Secure address (Tailscale): ${h.url}`)
        })
      } else {
        localname.stop()
        console.log('  To use it on your phone, open the Phone page.')
      }
    })
    server.on('error', e => {
      if (e.code !== 'EADDRINUSE') return console.log(`Couldn't start on port ${PORT}: ${e.message}`)
      console.log(`\nStream is already running (in another window, or it started with Windows).`)
      console.log(`Open http://localhost:${PORT} in your browser. To restart it, close the other window first`)
      console.log(`(or end "Node.js JavaScript Runtime" in Task Manager), then start Stream again.`)
      console.log(`If Stream isn't running, another program is using port ${PORT}: start Stream with PORT=8091.\n`)
      process.exit(1)
    })
  }
  if (!server) return start()
  // Switching phone access on/off: stop listening and start again on the new address.
  // Playing videos are cut off briefly; the player picks up again.
  server.close()
  server.closeAllConnections()
  server.once('close', start)
}
if (!CLOUD) listen()
export default app // the web version: Vercel runs the app itself

// Windows app: the tray app started this server. If the tray app is gone (ended in Task Manager,
// or an update closed it), stop too, so nothing keeps running unseen.
if (process.env.STREAM_PARENT_PID) {
  const parent = Number(process.env.STREAM_PARENT_PID)
  setInterval(() => { try { process.kill(parent, 0) } catch { process.exit(0) } }, 3000).unref()
}

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => client.destroy(() => process.exit(0)))
