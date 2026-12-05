// Collections: your own groups of titles.
// Part of Stream's server (../server.js).
import express from 'express'
import * as collections from '../collections.js'
import * as watchLog from '../stats.js'
import { app } from './config.js'
import { P, allowed, find, meProfile, saveProgress, shown } from './storage.js'
import { ICON, allSquare, card, coverUrl, csrf, csrfField, errorPage, esc, hue, page, progressPct, ratingFor, typeLabel, watched, yearOf } from './html.js'
import { checkCsrf, inProfile, timeUp } from './access.js'
import { filePct } from './library.js'
import { artworkSoon } from './settings.js'

// ------------------------------------------------------------------ collections
// Your own groups ("Marvel", "Christmas films"). Shared by everyone; see collections.js.
// An entry is the live item when it's in the library or known online, or its saved snapshot.
const collItem = e => find(e.id) || (e.id.startsWith('r.') ? { ...e, origin: 'remote' } : null)
export function collItems (c) {
  const list = c.items.map(e => ({ e, i: collItem(e) })).filter(x => x.i && allowed(x.i))
  const yr = i => yearOf(i, ratingFor(i)) || 9999
  if (c.sort === 'year') list.sort((a, b) => yr(a.i) - yr(b.i) || a.i.title.localeCompare(b.i.title, undefined, { numeric: true }))
  else if (c.sort === 'title') list.sort((a, b) => a.i.title.localeCompare(b.i.title, undefined, { numeric: true }))
  else if (c.sort === 'added') list.sort((a, b) => b.e.at - a.e.at)
  else if (c.sort === 'rating') list.sort((a, b) => (ratingFor(b.i)?.rating || 0) - (ratingFor(a.i)?.rating || 0))
  return list
}
export const collLink = c => `/collections/${c.id}`
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`

// A tile: up to four posters, then the name
function collTile (c, items = collItems(c).map(x => x.i)) {
  const covers = items.map(coverUrl).filter(Boolean).slice(0, 4)
  const art = covers.length >= 4
    ? `<div class="coll-art four">${covers.map(u => `<img src="${esc(u)}" alt="" loading="lazy">`).join('')}</div>`
    : covers.length ? `<div class="coll-art"><img src="${esc(covers[0])}" alt="" loading="lazy"></div>`
      : `<div class="coll-art"><div class="ph" style="--h:${hue(c.name)}"><span>${esc(c.name)}</span></div></div>`
  return `<a class="coll-tile" href="${collLink(c)}">${art}<div class="card-title">${esc(c.name)}</div><div class="card-sub">${plural(items.length, 'title')}</div></a>`
}

// The next thing to play in a collection: the first one not finished, in its order
function collNext (list) {
  return list.find(x => progressPct(x.i) != null)?.i || list.find(x => !watched(x.i))?.i || null
}

function seriesSuggestions () {
  const films = shown().filter(i => i.type === 'video' || i.type === 'auto')
  return collections.suggest(films)
}

const collOr404 = (req, res) => { const c = collections.get(req.params.id); if (!c) res.redirect('/collections'); return c }

// The "Collection" button on a title's page
export function collPicker (item, openId) {
  if (item.live) return ''
  const list = collections.all()
  const inIt = collections.of(item.id)
  const rowsC = list.map(c => {
    const on = collections.has(c, item.id)
    return `<form method="post" action="/collections/toggle">${csrfField}<input type="hidden" name="c" value="${c.id}"><input type="hidden" name="item" value="${esc(item.id)}"><button class="ghost coll-opt${on ? ' on' : ''}" aria-pressed="${on}"><span class="tick">${on ? '✓' : ''}</span>${esc(c.name)}<span class="muted small">${c.items.length}</span></button></form>`
  }).join('')
  return `<details class="coll-pick"${openId ? ' open' : ''}><summary class="btn">${ICON.plus} Collection${inIt.length ? ` <span class="count">${inIt.length}</span>` : ''}</summary>
    <div class="coll-menu">${rowsC}<form method="post" action="/collections/new" class="coll-new-mini">${csrfField}<input type="hidden" name="item" value="${esc(item.id)}"><input name="name" placeholder="New collection" aria-label="New collection name" maxlength="80" required><button class="small">Add</button></form></div></details>`
}
export const collChips = item => { const l = collections.of(item.id); return l.length ? `<p class="coll-in muted small">In ${l.map(c => `<a href="${collLink(c)}">${esc(c.name)}</a>`).join(', ')}</p>` : '' }

// Routes and everything else that runs when Stream starts (server.js calls these in order)
export function setup () {
  app.get('/collections', (req, res) => {
    const list = collections.all()
    const sugg = seriesSuggestions().slice(0, 12)
    const notice = req.query.done ? `<p class="notice">${esc(String(req.query.done).slice(0, 200))}</p>` : ''
    const newForm = `<form method="post" action="/collections/new" class="inline-form coll-new">${csrfField}<input name="name" placeholder="New collection, e.g. Christmas films" aria-label="Name of the new collection" maxlength="80" required><button class="small">${ICON.plus} Create</button></form>`
    const suggHtml = sugg.length ? `<section class="coll-sugg"><h2>Film series in your library</h2><p class="muted small">Found by their titles. Make one a collection and it plays in release order.</p>
    <ul class="t-list">${sugg.map(g => `<li><div class="t-file"><b>${esc(g.name)}</b><span class="muted small">${g.items.slice(0, 6).map(i => esc(i.title)).join(' · ')}${g.items.length > 6 ? ` · and ${g.items.length - 6} more` : ''}</span></div>
      <div class="t-act"><form method="post" action="/collections/suggested">${csrfField}<input type="hidden" name="name" value="${esc(g.name)}"><input type="hidden" name="ids" value="${esc(g.items.map(i => i.id).join(','))}"><button class="small">Make collection</button></form>
      <form method="post" action="/collections/dismiss">${csrfField}<input type="hidden" name="key" value="${esc(g.key)}"><button class="ghost small">Not a series</button></form></div></li>`).join('')}</ul></section>` : ''
    res.send(page('Collections', `<div class="browse"><h1>Collections</h1>
    <p class="muted">Your own groups of films, shows, music and books. Everyone in the house sees them. Add things from a title’s page with <b>${ICON.plus.replace('<svg', '<svg class="inline-icon"')} Collection</b>.</p>${notice}
    ${newForm}
    ${list.length ? `<div class="grid coll-grid">${list.map(c => collTile(c)).join('')}</div>` : '<p class="empty">No collections yet.</p>'}
    ${suggHtml}</div>`, { nav: 'collections' }))
  })

  app.get('/collections/:id', (req, res) => {
    const c = collections.get(req.params.id)
    if (!c) return res.status(404).send(errorPage('That collection doesn’t exist any more.', '/collections'))
    const list = collItems(c)
    const items = list.map(x => x.i)
    const editing = req.query.edit === '1'
    const next = collNext(list)
    const nextLabel = next ? (progressPct(next) != null ? `Resume ${next.title}` : list[0]?.i === next ? 'Play' : `Play ${next.title}`) : ''
    const sortForm = `<form method="post" action="${collLink(c)}/edit" class="coll-sort" data-auto>${csrfField}<label class="muted small">Order <select name="sort">${Object.entries(collections.SORTS).map(([k, l]) => `<option value="${k}"${c.sort === k ? ' selected' : ''}>${l}</option>`).join('')}</select></label><button class="ghost small apply">Apply</button></form>`
    const sub = i => [yearOf(i, ratingFor(i)) || '', watched(i) ? 'Watched' : ''].filter(Boolean).join(' · ')
    const head = `<div class="coll-head"><div><p class="kicker">Collection</p><h1>${esc(c.name)}</h1><p class="muted">${plural(items.length, 'title')}${c.home ? ' · on Home' : ''}</p></div>
    <div class="btns">${next ? `<a class="btn primary" href="/item/${next.id}/start">${ICON.play} ${esc(nextLabel)}</a>` : ''}<a class="btn" href="${collLink(c)}${editing ? '' : '?edit=1'}">${editing ? 'Done' : 'Edit'}</a></div></div>`
    if (!editing) {
      return res.send(page(c.name, `<div class="browse">${head}${items.length > 1 ? sortForm : ''}
      ${items.length ? `<div class="grid">${items.map(i => card(i, { square: allSquare(items), sub: sub(i), pct: progressPct(i) })).join('')}</div>`
        : `<div class="empty-hero small"><p>Nothing in it yet.</p><p class="muted">Open any title and press <b>Collection</b> to add it here.</p><div class="btns" style="justify-content:center"><a class="btn" href="/">Browse your library</a><a class="btn" href="/discover">${ICON.search} Discover</a></div></div>`}</div>`,
      { nav: 'collections', scripts: ['/static/progress.js'] }))
    }
    const post = (action, fields, label, cls = 'ghost small', confirm = '') => `<form method="post" action="${action}"${confirm ? ` onsubmit="return confirm(${esc(JSON.stringify(confirm))})"` : ''}>${csrfField}${Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(String(v))}">`).join('')}<button class="${cls}">${label}</button></form>`
    const order = items.map(i => i.id).join(',')
    const rows = list.map(({ i }, n) => `<li><div class="t-file"><a href="/item/${i.id}"><b>${esc(i.title)}</b></a><span class="muted small">${esc([yearOf(i, ratingFor(i)) || '', i.origin === 'remote' ? 'online' : typeLabel(i)].filter(Boolean).join(' · '))}</span></div>
    <div class="t-act">${post(`${collLink(c)}/move`, { item: i.id, dir: -1, order }, '↑', 'ghost small icon-only' + (n === 0 ? ' hide' : ''))}${post(`${collLink(c)}/move`, { item: i.id, dir: 1, order }, '↓', 'ghost small icon-only' + (n === list.length - 1 ? ' hide' : ''))}${post(`${collLink(c)}/take`, { item: i.id, back: 'edit' }, 'Remove')}</div></li>`).join('')
    res.send(page(c.name, `<div class="browse narrow-browse">${head}
    <form method="post" action="${collLink(c)}/edit" class="coll-edit">${csrfField}
      <label>Name <input name="name" value="${esc(c.name)}" maxlength="80" required></label>
      <label class="check"><input type="checkbox" name="home" value="1"${c.home ? ' checked' : ''}> Show as a row on Home</label>
      <input type="hidden" name="homeField" value="1"><button class="small">Save</button></form>
    ${rows ? `<h2 class="small-h">In this collection <span class="muted small">moving one switches the order to “Your order”</span></h2><ul class="t-list">${rows}</ul>` : '<p class="muted">Nothing in it yet.</p>'}
    <div class="item-actions">${post(`${collLink(c)}/delete`, {}, 'Delete collection', 'ghost small danger', `Delete the collection “${c.name}”? The titles in it stay in your library.`)}<span class="muted small">Deleting only removes the group. Nothing is taken out of your library.</span></div></div>`, { nav: 'collections' }))
  })

  app.post('/collections/new', checkCsrf, (req, res) => {
    const item = req.body.item ? find(String(req.body.item)) : null
    const c = collections.create(req.body.name, { items: item ? [item] : [] })
    if (!c) return res.redirect(item ? `/item/${item.id}` : '/collections')
    res.redirect(item ? `/item/${item.id}?coll=${encodeURIComponent(c.id)}` : collLink(c))
  })
  app.post('/collections/suggested', checkCsrf, (req, res) => {
    const items = String(req.body.ids || '').split(',').map(find).filter(Boolean)
    const c = items.length ? collections.create(req.body.name, { sort: 'year', items }) : null
    artworkSoon()
    res.redirect(c ? collLink(c) : '/collections')
  })
  app.post('/collections/dismiss', checkCsrf, (req, res) => { collections.dismiss(String(req.body.key || '')); res.redirect('/collections') })

  // Add to / take out of a collection from a title's page
  app.post('/collections/toggle', checkCsrf, async (req, res) => {
    const c = collections.get(String(req.body.c || ''))
    const item = find(String(req.body.item || ''))
    if (!c || !item) return res.redirect(item ? `/item/${item.id}` : '/collections')
    if (collections.has(c, item.id)) collections.take(c, item.id)
    else collections.add(c, item)
    res.redirect(`/item/${item.id}?manage=1&coll=${encodeURIComponent(c.id)}`)
  })
  app.post('/collections/:id/edit', checkCsrf, (req, res) => {
    const c = collOr404(req, res); if (!c) return
    collections.update(c, { name: req.body.name, sort: req.body.sort, home: req.body.homeField ? req.body.home === '1' : null })
    res.redirect(collLink(c) + (req.body.sort ? '' : '?edit=1'))
  })
  app.post('/collections/:id/take', checkCsrf, (req, res) => {
    const c = collOr404(req, res); if (!c) return
    collections.take(c, String(req.body.item || ''))
    res.redirect(collLink(c) + (req.body.back === 'edit' ? '?edit=1' : ''))
  })
  app.post('/collections/:id/move', checkCsrf, (req, res) => {
    const c = collOr404(req, res); if (!c) return
    // the order on screen (it may be sorted by year), so moving works from what you see
    const order = String(req.body.order || '').split(',').filter(id => collections.has(c, id))
    collections.move(c, String(req.body.item || ''), Number(req.body.dir), order.length ? order : null)
    res.redirect(collLink(c) + '?edit=1')
  })
  app.post('/collections/:id/delete', checkCsrf, (req, res) => {
    const c = collOr404(req, res); if (!c) return
    collections.remove(c)
    res.redirect(`/collections?done=${encodeURIComponent(`Deleted the collection “${c.name}”.`)}`)
  })

  app.post('/api/progress', express.json({ limit: '4kb' }), inProfile, (req, res) => {
    if (req.get('x-csrf') !== csrf) return res.sendStatus(403)
    const { id, idx, pos, dur, cfi, pct } = req.body || {}
    if (!find(id) || !Number.isInteger(idx) || idx < 0) return res.sendStatus(400)
    const entry = {}
    if (Number.isFinite(pos) && Number.isFinite(dur) && dur > 0) { entry.pos = Math.max(0, pos); entry.dur = dur }
    if (typeof cfi === 'string' && cfi.length < 500) entry.cfi = cfi
    if (Number.isFinite(pct)) entry.pct = Math.min(Math.max(pct, 0), 1)
    const prev = P()[id] || { files: {} }
    const prevPct = filePct(prev.files?.[idx])
    P()[id] = { idx, at: Date.now(), files: { ...prev.files, [idx]: { ...prev.files[idx], ...entry } } } // watching again brings it back to Continue
    saveProgress()
    if (entry.pos != null || entry.pct != null) watchLog.heard(meProfile().id, find(id), idx, entry, prevPct)
    if (timeUp()) return res.json({ over: true, name: meProfile().name })
    res.sendStatus(204)
  })

  // Take something off Continue (it comes back when you watch it again). Your place is kept.
  app.post('/api/continue', express.json({ limit: '1kb' }), inProfile, (req, res) => {
    if (req.get('x-csrf') !== csrf) return res.sendStatus(403)
    const p = P()[String(req.body?.id || '')]
    if (!p) return res.sendStatus(404)
    if (req.body.hide === false) delete p.hidden
    else p.hidden = true
    saveProgress()
    res.json({ hidden: !!p.hidden })
  })
  app.post('/item/:id/continue', checkCsrf, inProfile, (req, res) => {
    const id = req.params.id
    const p = P()[id]
    if (p) { if (req.body.forget === '1') delete P()[id]; else p.hidden = true; saveProgress() }
    res.redirect(`/item/${encodeURIComponent(id)}`)
  })
}
