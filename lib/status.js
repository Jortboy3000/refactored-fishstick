// The Status page and the library check.
// Part of Stream's server (../server.js).
import fs from 'node:fs'
import path from 'node:path'
import * as subs from '../subtitles.js'
import * as art from '../artwork.js'
import * as swarm from '../swarm.js'
import * as names from '../names.js'
import * as tidy from '../tidy.js'
import * as collections from '../collections.js'
import { parseEp, epLabel } from '../episodes.js'
import * as transcode from '../transcode.js'
import { CLOUD, DATA, app, readJson } from './config.js'
import { active, catalog, client, find, folders, healthOf, isMedia, kind, loaded, rawName, save, setFiles, started, vKey, versionGroups } from './storage.js'
import { csrfField, esc, fmtBytes, originName, page, ratingFor } from './html.js'
import { checkCsrf } from './access.js'
import { stats } from './viewing.js'
import { downloadsStatus } from './downloads.js'
import { docs } from './search-pages.js'
import { LANG_FIELD, jobText, removeFromLibrary } from './party.js'
import { auto } from './settings.js'

// ------------------------------------------------------------------ status
function artworkStatus () {
  const s = art.status()
  return `<p class="muted">${s.found} of ${s.checked} titles have posters or details${s.pending ? ` · looking up ${s.pending} more…` : ''}. <a class="link" href="/settings#posters">Poster settings</a></p>`
}
export function artworkSettings () {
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
export function subsSettings () {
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
const LOCAL = i => i.origin === 'folder' || i.origin === 'upload'
const CHECKABLE = ['video', 'audio', 'pdf', 'epub', 'text']
function runCheck () {
  const entries = catalog.filter(LOCAL).map(i => ({ itemId: i.id, title: i.title, files: i.files.map((rel, idx) => ({ idx, rel, full: path.join(i.dir, rel), kind: kind(rel) })).filter(f => CHECKABLE.includes(f.kind)) }))
  return tidy.run(entries, folders, { probe: transcode.probe }).catch(err => console.error('library check:', err.message))
}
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

const backTo = (req, msg) => `/tidy?tab=${['problems', 'duplicates', 'names'].includes(req.body.back) ? req.body.back : 'problems'}${msg ? '&done=' + encodeURIComponent(msg) : ''}`

// Routes and everything else that runs when Stream starts (server.js calls these in order)
export function setup () {
  // ------------------------------------------------------------------ library check
  // Bad files, duplicates and names (see tidy.js and names.js). Nothing changes without a click.
  tidy.init(DATA)
  setTimeout(runCheck, 90_000).unref()
  setInterval(runCheck, 24 * 60 * 60_000).unref()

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
}
