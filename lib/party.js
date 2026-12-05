// Watch together: several screens playing in step.
// Part of Stream's server (../server.js).
import express from 'express'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import * as subs from '../subtitles.js'
import * as art from '../artwork.js'
import * as collections from '../collections.js'
import { CLOUD, TORRENTS, UPLOADS, app } from './config.js'
import { INTROS, MIME, P, allStores, catalog, ext, find, getFiles, inLibrary, introKey, intros, kind, loadItem, save, saveProgress, saveWatchlist, setCatalog, stopTorrent, versionsOf } from './storage.js'
import { ICON, coverUrl, csrf, errorPage, esc, hue, page } from './html.js'
import { checkCsrf, inProfile } from './access.js'
import { niceName } from './viewing.js'
import { markOpened, playInfo, playMedia } from './stats-pages.js'
import { relay } from './online.js'
import { artworkSoon } from './settings.js'
import { lanUrls } from './network.js'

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

export const LANG_FIELD = (sel = 'en') => `<select name="lang" aria-label="Spoken language">${Object.entries(subs.LANGS).map(([k, v]) => `<option value="${k}"${k === sel ? ' selected' : ''}>${esc(v)}</option>`).join('')}</select>`
const subsOpts = body => ({ lang: String(body.lang || 'en'), translate: body.translate === '1', redo: body.redo === '1' })

export function jobText (j) {
  const of = j.files > 1 ? ` · video ${j.file} of ${j.files}` : ''
  if (j.state === 'queued') return `Waiting in line (${subs.list().filter(x => x.state === 'queued').findIndex(x => x === j) + 1} of ${subs.list().filter(x => x.state === 'queued').length})`
  if (j.state === 'running') return j.files ? `Making subtitles${of} · ${Math.round(j.pct * 100)}%` : 'Starting…'
  if (j.state === 'done') return j.files ? `Done: ${j.done} of ${j.files} video${j.files === 1 ? '' : 's'} got subtitles` : 'Every video already had subtitles'
  // file paths in errors are just noise here: keep the file name
  if (j.state === 'failed') return `Couldn’t make subtitles: ${String(j.error || '').replace(/(?:[A-Za-z]:)?[\\/][^:]*[\\/]([^\\/:]+)/g, '$1')}`
  return 'Cancelled'
}
export async function removeFromLibrary (item) {
  {
    if (item.origin === 'torrent') {
      await stopTorrent(item.id, true)
      if (item.source.startsWith(TORRENTS)) fs.rmSync(item.source, { force: true })
    }
    // Only files uploaded through this app are deleted. Folder items just leave the library.
    if (item.origin === 'upload' && path.dirname(item.dir) === UPLOADS) fs.rmSync(item.dir, { recursive: true, force: true })
    const alt = item.origin === 'remote' ? null : versionsOf(item).find(v => v !== item && inLibrary(v.id))
    setCatalog(catalog.filter(i => i.id !== item.id))
    if (item.origin !== 'remote') { if (alt) collections.replace(item.id, alt); else collections.forget(item.id) }
    subs.removeItem(item.id)
    for (const st of allStores()) {
      if (item.origin !== 'remote' && st.watchlist.some(w => w.id === item.id)) { st.watchlist = st.watchlist.filter(w => w.id !== item.id); saveWatchlist(st) }
      if (st.progress[item.id]) { delete st.progress[item.id]; saveProgress(st) }
    }
    save()
  }
}

// Routes and everything else that runs when Stream starts (server.js calls these in order)
export function setup () {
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
}
