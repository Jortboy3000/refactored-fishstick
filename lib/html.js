// Building pages: the page frame, cards, rows, and ranking and filtering what they show.
// Part of Stream's server (../server.js).
import crypto from 'node:crypto'
import { SOURCE } from '../sources.js'
import * as imdb from '../imdb.js'
import * as art from '../artwork.js'
import { CLOUD, sign } from './config.js'
import { P, TYPES, active, allowed, kidsMode, meProfile, onList, profiles } from './storage.js'
import { avatar } from './access.js'
import { filePct } from './library.js'
import { seriesHref } from './series.js'

// ------------------------------------------------------------------ html
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
export const fmtBytes = n => { const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (n >= 1024 && i < 4) { n /= 1024; i++ } return `${n.toFixed(i ? 1 : 0)} ${u[i]}` }
export const fmtTime = s => { s = Math.floor(s || 0); const h = Math.floor(s / 3600); const m = Math.floor(s / 60) % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0') }
const cap = s => s[0].toUpperCase() + s.slice(1)
// Which picture to show: your own cover.jpg first, then a found poster (which also replaces the
// Archive's title-card frames), then whatever the source gave us.
export const coverUrl = i => {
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
export const backdropUrl = i => art.get(i.id)?.backdrop || coverUrl(i)
const originLabel = { torrent: 'Torrent', folder: 'Your files', upload: 'Uploaded', remote: 'Online' }
export const originName = i => (i.origin === 'remote' ? SOURCE[i.src]?.name || 'Online' : originLabel[i.origin])
export const TYPE_LABEL = { video: 'Movies & TV', audio: 'Music', book: 'Books', other: 'Other', auto: 'Not opened yet' }
const SOURCE_TYPE = { librivox: 'Audiobook', podcasts: 'Podcast', radio: 'Radio' }
export const typeLabel = i => SOURCE_TYPE[i.src] || TYPE_LABEL[i.type]
export const hue = s => [...String(s)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % 360

export const ICON = {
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
export const NO_IMDB = new Set(['nasa', 'commons-video', 'loc-films', 'peertube'])
export const ratingFor = i => (i.type === 'video' || i.type === 'auto') && !NO_IMDB.has(i.src || String(i.id).split('.')[1]) ? imdb.lookup(i) : null
export const fmtVotes = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? Math.round(n / 1000) + 'k' : String(n)

// ------------------------------------------------------------------ ranking & filters
// IMDb-style weighted score: pulls ratings with few votes towards an average,
// so a 9.0 with 40 votes doesn't outrank an 8.3 with 500k.
const PRIOR = 6.4
const PRIOR_VOTES = 3000
const score = r => r ? (r.votes * r.rating + PRIOR_VOTES * PRIOR) / (r.votes + PRIOR_VOTES) : null
export const yearOf = (i, r) => Number(String(i.year || '').slice(0, 4)) || imdb.parseRelease(i.title).year || r?.year || null
// How far into an item you are, for the bar on its poster (nothing once finished)
export const progressPct = i => { const p = P()[i.id]; const v = p ? filePct(p.files?.[p.idx]) : 0; return v > 0 && v < 0.95 ? v : undefined }
export const watched = i => Object.values(P()[i.id]?.files || {}).some(f => filePct(f) >= 0.95)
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
export function rankItems (raw, query, { sorts, defaultSort, toItem = x => x, rated = true, dedupe = false, library = false, ratedOnly = false }) {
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
export function filterBar (action, hidden, rk) {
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
export const VIDEO_SORTS_LIB = ['best', 'rating', 'popular', 'added', 'newest', 'oldest', 'title']
export const OTHER_SORTS_LIB = ['added', 'newest', 'oldest', 'title']
export const VIDEO_SORTS_DISC = ['best', 'rating', 'popular', 'source', 'newest', 'oldest', 'title']
export const OTHER_SORTS_DISC = ['source', 'newest', 'oldest', 'title']

// Poster card. A coloured placeholder with the title is drawn when there's no cover.
export function card (i, { pct, sub, square, href, drop, nope } = {}) {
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
export const allSquare = items => items.every(i => i.type === 'audio' || i.type === 'book')
export const row = (title, items, more, opts = () => ({})) => items.length
  ? `<section class="shelf"><div class="shelf-head"><h2>${esc(title)}</h2>${more ? `<a href="${more}">See all</a>` : ''}</div>
     <div class="rail">${items.map(i => card(i, { square: allSquare(items), ...opts(i) })).join('')}</div></section>`
  : ''

export const page = (title, body, { refresh, scripts = [], bare = false, nav = '', cls = '' } = {}) => `<!doctype html>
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

export const csrf = CLOUD ? sign('csrf') : crypto.randomBytes(16).toString('hex') // one token per server run; blocks cross-site form posts
export const csrfField = `<input type="hidden" name="csrf" value="${csrf}">`
export const typeOptions = sel => ['auto', ...TYPES].map(t => `<option value="${t}"${t === sel ? ' selected' : ''}>${t === 'auto' ? 'Detect automatically' : cap(t)}</option>`).join('')
export const errorPage = (msg, back = '/add') => page('Error', `<div class="narrow-page"><p class="error">${esc(msg)}</p><p><a href="${back}">← Back</a></p></div>`)
