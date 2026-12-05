// Watching stats.
// Part of Stream's server (../server.js).
import path from 'node:path'
import * as subs from '../subtitles.js'
import * as watchLog from '../stats.js'
import * as tailscale from '../tailscale.js'
import { parseEp, epLabel, showKey } from '../episodes.js'
import { seriesOf } from '../shows.js'
import * as transcode from '../transcode.js'
import { CLOUD, PORT, app } from './config.js'
import { P, ext, find, getFiles, introFor, kind, loadItem, meProfile, profileById, profiles, saveProgress, storeOf } from './storage.js'
import { ICON, allSquare, card, coverUrl, esc, hue, page, ratingFor } from './html.js'
import { INTERNAL, avatar, fromHere } from './access.js'
import { epOf, episodeAfter, knownPaths, videoRows } from './library.js'
import { byPath, indexed, niceName, sidecarSubs } from './viewing.js'
import { memberOf } from './series.js'
import { selfHost } from './network.js'

// ------------------------------------------------------------------ stats
export const fmtDur = s => { s = Math.round(s || 0); if (s < 60) return s ? '<1m' : '0m'; const h = Math.floor(s / 3600); const m = Math.round(s / 60) % 60; return h ? `${h}h${m ? ` ${m}m` : ''}` : `${Math.round(s / 60)}m` }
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

export function markOpened (item, idx) {
  const prev = P()[item.id] || { files: {} }
  P()[item.id] = { idx, at: Date.now(), files: { ...prev.files, [idx]: { pct: 0.01, ...prev.files[idx] } } }
  saveProgress()
}

// Where ffmpeg reads a file from: straight off disk, or through our own stream URL
export function ffInput (item, files, idx) {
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
export async function playCompat (item, files, idx) {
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
export async function playMedia (item, files, idx, req) {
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
export function playInfo (item, files, idx) {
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

// Routes and everything else that runs when Stream starts (server.js calls these in order)
export function setup () {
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
}
