// Online sources: Discover and titles from free online libraries.
// Part of Stream's server (../server.js).
import path from 'node:path'
import { Readable } from 'node:stream'
import { SOURCE, VISIBLE, GENRE, genreSource } from '../sources.js'
import * as imdb from '../imdb.js'
import * as art from '../artwork.js'
import { groupShows, seriesKey } from '../shows.js'
import { CLOUD, app } from './config.js'
import { MIME, catalog, ext, find, inLibrary, kidsMode, loadItem, remoteId, save } from './storage.js'
import { ICON, NO_IMDB, OTHER_SORTS_DISC, VIDEO_SORTS_DISC, card, esc, filterBar, page, rankItems } from './html.js'
import { checkCsrf } from './access.js'
import { seriesHref } from './series.js'
import { genreChips, genreLink, kidsTag } from './home.js'

// ------------------------------------------------------------------ online sources
export const licenseLabel = l => {
  const m = /creativecommons\.org\/(licenses|publicdomain)\/([a-z-]+)/i.exec(l)
  if (m) return m[1] === 'publicdomain' || /publicdomain|zero/.test(m[2]) ? 'Public domain' : 'CC ' + m[2].toUpperCase()
  return l.length > 40 ? 'Licensed' : l
}

// Pass an online file through to the player, keeping seeking (Range) working
export async function relay (req, res, f) {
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

// Cache what sources return for a while so browsing stays quick
const found = new Map() // key -> { at, results, error }
export async function searchSource (src, q) {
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

export const asItem = r => ({ id: remoteId(r.src, r.rid), src: r.src, title: r.title, type: r.type, poster: r.poster, year: String(r.sub || '').match(/\b(1[89]|20)\d\d\b/)?.[0], ...(r.adult ? { adult: true } : {}) })
const showLink = r => seriesHref(r.show.name)
export const discoverCard = (r, square) => card(r.show ? { ...asItem(r), series: { key: seriesKey(r.show.name), name: r.show.name } } : asItem(r), { sub: r.sub, square, href: r.show ? showLink(r) : undefined })
// A show's episodes are often separate uploads: fold them into one card that opens the show
const folded = (s, results) => s.type === 'video' ? groupShows(results) : results
const rateable = s => s.type === 'video' && !NO_IMDB.has(s.key)
export const FILM_SOURCES = () => VISIBLE.filter(rateable)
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

// Routes and everything else that runs when Stream starts (server.js calls these in order)
export function setup () {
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
}
