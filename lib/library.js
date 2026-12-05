// The library pages and adding new things to it.
// Part of Stream's server (../server.js).
import multer from 'multer'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as art from '../artwork.js'
import * as collections from '../collections.js'
import * as watchLog from '../stats.js'
import { parseEp, epLabel, epCompare, showKey } from '../episodes.js'
import { seriesOf } from '../shows.js'
import { CLOUD, TORRENTS, UPLOADS, app } from './config.js'
import { COVER_RE, P, TYPES, addItem, allowed, catalog, find, folders, guessType, importFromUrl, infoHash, kind, knownSources, loaded, magnetName, me, meProfile, newId, save, saveFolders, scanFolder, setCatalog, setFolders, shown, validSource } from './storage.js'
import { ICON, OTHER_SORTS_LIB, TYPE_LABEL, VIDEO_SORTS_LIB, allSquare, backdropUrl, card, coverUrl, csrfField, errorPage, esc, filterBar, fmtTime, hue, originName, page, progressPct, rankItems, ratingFor, row, typeLabel, typeOptions, watched } from './html.js'
import { avatar, checkCsrf, fromHere } from './access.js'
import { niceName } from './viewing.js'
import { listItems } from './downloads.js'
import { collItems, collLink } from './collection-pages.js'
import { fmtDur } from './stats-pages.js'
import { foldSeries, memberOf, seriesCardOpts } from './series.js'
import { genreChips } from './home.js'

// ------------------------------------------------------------------ library
export const filePct = p => (p && p.dur ? Math.min(p.pos / p.dur, 1) : p?.pct ?? 0)
// File paths without waiting on a torrent (its list is remembered from the last time it loaded)
export function knownPaths (item) {
  if (item.origin === 'torrent') return loaded.get(item.id)?.files.map(f => f.path) || item.paths || null
  if (item.origin === 'remote') return item.files.map(f => f.name)
  return item.files
}

// The videos of an item in watching order: season, episode, then name
// Files inside one download: their numbers can only be episodes, so looser names count ("Show - 005", "Part 3")
export const epOf = p => parseEp(p, { loose: true })
export const videoRows = paths => paths.map((p, idx) => ({ path: p, idx, ep: epOf(p) })).filter(r => kind(r.path) === 'video').sort(epCompare)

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
export function episodeAfter (item, idx, paths = knownPaths(item)) {
  const rows = paths ? videoRows(paths) : []
  const at = rows.findIndex(r => r.idx === idx)
  if (at >= 0 && rows[at + 1]) { const r = rows[at + 1]; return { item, idx: r.idx, ep: r.ep, name: niceName(r.path) } }
  if (at >= 0 && at === rows.length - 1) return nextItemEp(item)
  return null
}

// What "Continue" shows: things half-watched, and the next episode of shows you finished an episode of
export function continueItems () {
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

const torrentUpload = multer({ dest: TORRENTS, limits: { fileSize: 5 * 1024 * 1024 } })
const withUpload = mw => (req, res, next) => mw(req, res, err => (err ? res.status(400).send(errorPage(err.message)) : next()))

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

// Routes and everything else that runs when Stream starts (server.js calls these in order)
export function setup () {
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
    setFolders(folders.filter(f => f !== req.body.path))
    setCatalog(catalog.filter(i => !(i.origin === 'folder' && i.folder === req.body.path)))
    saveFolders(); save()
    res.redirect('/add?tab=folders')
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
}
