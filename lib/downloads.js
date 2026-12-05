// Download for later: keeping online titles on this computer.
// Part of Stream's server (../server.js).
import express from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { CLOUD, DATA, UPLOADS, app, readJson } from './config.js'
import { addItem, allStores, allowed, fasterVersion, find, getFiles, getTorrent, inLibrary, kind, loadItem, loaded, me, newId, onList, saveProgress, saveWatchlist } from './storage.js'
import { csrf, csrfField, errorPage, esc, fmtBytes } from './html.js'
import { checkCsrf, inProfile } from './access.js'
import { indexed, startTarget } from './viewing.js'
import { artworkSoon } from './settings.js'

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
// The button on an online title's page
export function downloadBtn (item, files) {
  if (CLOUD || item.origin !== 'remote' || item.live || !files.some(f => f.url && ['video', 'audio', 'epub', 'pdf'].includes(kind(f.name)))) return ''
  const have = downloadedAs(item.id)
  if (have) return `<a class="btn" href="/item/${have}" title="Saved on this computer: plays without the internet">✓ On this PC</a>`
  const st = downloads.get(item.id)
  if (st?.state === 'downloading') return `<span class="btn dl-progress" data-dl="${esc(item.id)}">↓ Downloading… <b>${Math.round((dlJson(st).pct) * 100)}%</b></span>`
  const size = files.filter(f => f.url).reduce((n, f) => n + (f.length || f.size || 0), 0)
  return `<form method="post" action="/item/${item.id}/download" class="inline">${csrfField}<button class="btn follow-btn" title="Save it on this computer, so it plays without the internet${size ? ` (${fmtBytes(size)})` : ''}">↓ Download${st?.state === 'failed' ? ' again' : ''}</button></form>`
}
export function downloadsStatus () {
  const list = [...downloads.entries()].sort((a, b) => b[1].at - a[1].at).slice(0, 20)
  if (!list.length) return '<p class="muted">Nothing downloaded this session. Press ↓ Download on a free film or episode to keep it on this computer.</p>'
  return `<ol class="eps">${list.map(([id, st]) => { const j = dlJson(st); return `<li><a href="/item/${st.libId || id}"><span class="ep"><span class="ep-title">${esc(st.title)}</span>
    <span class="muted small">${st.state === 'downloading' ? `${Math.round(j.pct * 100)}% · ${fmtBytes(st.got)}${st.files > 1 ? ` · file ${st.done + 1} of ${st.files}` : ''}` : st.state === 'done' ? 'Done: in your library' : st.state === 'cancelled' ? 'Cancelled' : `Failed: ${esc(st.error || '')}`}</span>
    ${st.state === 'downloading' ? `<span class="bar thin"><i style="width:${Math.round(j.pct * 100)}%"></i></span>` : ''}</span></a>
    ${st.state === 'downloading' ? `<form method="post" action="/item/${id}/download/cancel">${csrfField}<button class="ghost small">Cancel</button></form>` : ''}</li>` }).join('')}</ol>`
}

// The list itself. Entries for library items use the live item, so titles and covers stay current.
// A whole series is kept as "series:<key>" and opens the series page.
export const listItems = () => me().watchlist.map(w => {
  if (w.id.startsWith('series:')) return { ...w, type: 'video', savedAt: w.at, series: { key: w.id.slice(7), name: w.title } }
  const i = find(w.id); return i ? { ...i, savedAt: w.at } : { ...w, origin: 'remote', savedAt: w.at }
}).filter(i => allowed(i))

// Routes and everything else that runs when Stream starts (server.js calls these in order)
export function setup () {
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
}
