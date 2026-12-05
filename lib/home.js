// Genres and the Home page.
// Part of Stream's server (../server.js).
import express from 'express'
import { VISIBLE, GENRES, GENRE, genreSource } from '../sources.js'
import * as imdb from '../imdb.js'
import * as watchLog from '../stats.js'
import { groupShows } from '../shows.js'
import { app, readJson } from './config.js'
import { adultOk, allowed, catalog, find, getItem, isAdult, kidsMarks, kidsMode, meProfile, profileById, profileFile, profiles, save, saveKidsMarks, shown, storeOf, writeProfileFile } from './storage.js'
import { ICON, VIDEO_SORTS_DISC, card, coverUrl, csrf, csrfField, esc, filterBar, hue, page, progressPct, rankItems, ratingFor } from './html.js'
import { checkCsrf, inProfile } from './access.js'
import { filePct } from './library.js'
import { FILM_SOURCES, asItem, discoverCard, searchSource } from './online.js'

// ------------------------------------------------------------------ genres
// IMDb genres, from Documentaries to Adult, across your library and the free online sources.
// Adult titles only show for people who switched on "Show adult titles" in their profile.
const KIDS_GENRES = new Set(['Family', 'Animation', 'Comedy', 'Adventure', 'Fantasy', 'Musical', 'Music', 'Sci-Fi'])
const genresFor = () => GENRES.filter(g => kidsMode() ? KIDS_GENRES.has(g.key) : !g.adult || adultOk())
// The free family films: everything there is meant for children, even what IMDb doesn't know
export const kidsTag = results => (results || []).map(x => ({ ...x, kids: true }))
export const genreLink = g => `/genres/${encodeURIComponent(g.key)}`
const inGenre = (i, g) => g.adult ? isAdult(i) : !!ratingFor(i)?.genres?.includes(g.key)
export const genreChips = (cur, label = 'Genres') => `<div class="genre-chips"><span class="muted small">${label}</span>${genresFor().map(g =>
  `<a class="tab${cur === g ? ' on' : ''}" href="${genreLink(g)}">${esc(g.label)}</a>`).join('')}<a class="tab ghost-tab" href="/genres">All genres</a></div>`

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
export const recCache = new Map() // profile id -> { at, sections }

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

// Keep the Discover front page ready, so it opens instantly
function warmDiscover () { for (const s of VISIBLE) searchSource(s, '').catch(() => {}) }

// Routes and everything else that runs when Stream starts (server.js calls these in order)
export function setup () {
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
  setTimeout(warmDiscover, 5000)
  setInterval(warmDiscover, 50 * 60_000).unref()
}
