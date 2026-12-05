// Series pages: every season and episode in one place, following shows, filling the gaps.
// Part of Stream's server (../server.js).
import express from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { SOURCE, VISIBLE } from '../sources.js'
import * as art from '../artwork.js'
import { parseEp } from '../episodes.js'
import { seriesOf, seriesKey, inShow, looseEp } from '../shows.js'
import { DATA, app, readJson } from './config.js'
import { P, allowed, getItem, kidsMode, kind, me, meProfile, onList, remoteId, shown, writeProfileFile } from './storage.js'
import { ICON, card, coverUrl, csrf, csrfField, esc, originName, page } from './html.js'
import { checkCsrf, inProfile } from './access.js'
import { epOf, filePct, knownPaths } from './library.js'
import { epTitle, itemHero } from './viewing.js'
import { asItem, searchSource } from './online.js'

// ------------------------------------------------------------------ series
// One page per series with every season together: episodes from your library (season packs,
// single-episode downloads, folders) and from free online sources, numbered, with gaps shown.
export const seriesHref = (name, k = seriesKey(name)) => `/series/${encodeURIComponent(k)}?name=${encodeURIComponent(name)}`
export const memberOf = i => (i.type === 'video' || i.type === 'auto') ? seriesOf(i.name || i.title) : null

// Library items -> the same list with each series that has two or more items folded into one card item
export function foldSeries (items) {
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
export const seriesCardOpts = i => i.series ? { href: seriesHref(i.series.name, i.series.key), sub: 'Series' } : {}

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
export const withTimeout = (p, ms, fallback) => Promise.race([p, new Promise(resolve => setTimeout(() => resolve(fallback), ms))])
// How far into an episode you are (an online upload with one video: wherever you were in it)
const epPct = e => { const p = P()[e.id]; return p ? filePct(p.files?.[e.idx ?? p.idx]) : 0 }

// Everything known about one series: your copies first, then free online uploads and season packs,
// arranged as season -> episode, with names and episode counts from TVmaze when it knows the show.
// Entries: { season, episode, title, id, idx (null: the upload's only video), href, local, sub }
const seriesMemo = new Map() // profile:key -> { at, data }, so Home and the player don't search again straight away
export async function seriesData (k, name, { fresh = false, guideWait = 4000 } = {}) {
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
// "Fill the gaps": look for one missing episode on every free video source, by its number
// ("Bonanza S01E05", "season 1 episode 5") and by its name when TVmaze knows it.
// What's found is kept with the series, so it's there next time (for everyone).
const normS = s => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim()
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

// Routes and everything else that runs when Stream starts (server.js calls these in order)
export function setup () {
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
}
