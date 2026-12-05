// Search across the library and every free source.
// Part of Stream's server (../server.js).
import { VISIBLE, GENRE, genreSource } from '../sources.js'
import * as imdb from '../imdb.js'
import * as art from '../artwork.js'
import * as finder from '../search.js'
import { app } from './config.js'
import { TYPES, allowed, catalog, find, kidsMode, kind, shown } from './storage.js'
import { ICON, TYPE_LABEL, allSquare, card, coverUrl, esc, filterBar, hue, originName, page, progressPct, rankItems, ratingFor, typeLabel, watched } from './html.js'
import { knownPaths } from './library.js'
import { niceName } from './viewing.js'
import { listItems } from './downloads.js'
import { FILM_SOURCES, asItem, discoverCard, searchSource } from './online.js'
import { kidsTag } from './home.js'

// ------------------------------------------------------------------ search
// Every item as a searchable doc (see search.js), rebuilt only when the item or its info changes
export const docs = new Map() // id -> { sig, doc, year }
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

// Routes and everything else that runs when Stream starts (server.js calls these in order)
export function setup () {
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
}
