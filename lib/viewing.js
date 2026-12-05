// Title pages and the player.
// Part of Stream's server (../server.js).
import path from 'node:path'
import { SOURCE } from '../sources.js'
import * as imdb from '../imdb.js'
import * as subs from '../subtitles.js'
import * as art from '../artwork.js'
import * as swarm from '../swarm.js'
import { epLabel, epCompare } from '../episodes.js'
import { seriesOf } from '../shows.js'
import { CLOUD, app } from './config.js'
import { P, adultOk, bestOf, checkHealth, fasterVersion, forKids, getFiles, getTorrent, healthChip, healthOf, inLibrary, isAdult, kidsMode, kind, loadItem, loaded, onList, profiles, rawName, versionsOf } from './storage.js'
import { ICON, backdropUrl, coverUrl, csrfField, esc, fmtBytes, fmtTime, fmtVotes, hue, originName, page, ratingFor, typeLabel } from './html.js'
import { continueItems, epOf, episodeAfter, filePct, knownPaths } from './library.js'
import { downloadBtn } from './downloads.js'
import { collChips, collPicker } from './collection-pages.js'
import { LANG_FIELD, jobText } from './party.js'
import { licenseLabel } from './online.js'
import { memberOf, seriesHref } from './series.js'

// ------------------------------------------------------------------ viewing
export function stats (t) {
  if (!t) return ''
  return `<span class="chip">${t.numPeers} peer${t.numPeers === 1 ? '' : 's'}</span><span class="chip">↓ ${fmtBytes(t.downloadSpeed)}/s</span><span class="chip">↑ ${fmtBytes(t.uploadSpeed)}/s</span>`
}

// .srt/.vtt files named like this video, or all of them if none match
export function sidecarSubs (files, idx) {
  const base = path.basename(files[idx].name, path.extname(files[idx].name)).toLowerCase()
  const all = files.map((s, i) => ({ s, i })).filter(({ s }) => kind(s.name) === 'subtitle' && !s.missing)
  const matching = all.filter(({ s }) => s.name.toLowerCase().startsWith(base))
  if (matching.length) return matching
  // otherwise only ones that aren't clearly for another video (S01E01.srt isn't for S01E02)
  const others = files.filter((f, i) => i !== idx && kind(f.name) === 'video').map(f => path.basename(f.name, path.extname(f.name)).toLowerCase())
  return all.filter(({ s }) => !others.some(o => s.name.toLowerCase().startsWith(o)))
}
export const hasSubs = (item, files, idx) => sidecarSubs(files, idx).length > 0 || subs.tracks(item.id, idx).length > 0

export const niceName = p => path.basename(p, path.extname(p)).replace(/\.ia$/i, '').replace(/[._]+/g, ' ').replace(/^\s*\d{1,3}\s*[-.)]?\s+(?=\S)/, '').trim() || path.basename(p)
// An episode's own title: "Get Smart S01E01 (Mr. Big)" -> "Mr. Big", "Bonanza s01e19" -> "Episode 19"
const EP_MARK = [/s\d{1,2}\s?e\d{1,3}(?![0-9])/i, /\b\d{1,2}x\d{2,3}\b/, /(?:^|\s)-\s*\d{1,3}\s*-\s/, /#\s?\d{1,3}\b/, /\b\d{1,2}\s?of\s?\d{1,2}\b/i, /\b(?:episode|ep)\.?\s?\d{1,3}\b/i]
export function epTitle (p, ep) {
  const name = niceName(p)
  if (!ep) return name
  for (const re of EP_MARK) {
    const m = re.exec(name)
    if (!m) continue
    const after = name.slice(m.index + m[0].length).replace(/\s*-?\s*\((?:tv|dvd|vhs|web)\s?rip\)/gi, '').replace(/^[\s\-–—:.,()[\]]+|[\s()[\]]+$/g, '').trim()
    return after.length > 1 ? after : `Episode ${ep.episode}`
  }
  return name
}
// Videos go in season/episode order; everything else by name (numbers compared as numbers)
export const byPath = (a, b) => a.k === 'video' && b.k === 'video'
  ? epCompare({ ep: epOf(a.f.path), path: a.f.path }, { ep: epOf(b.f.path), path: b.f.path })
  : a.f.path.localeCompare(b.f.path, undefined, { numeric: true })
export const indexed = files => files.map((f, idx) => ({ f, idx, k: kind(f.name) }))
const playable = r => ['video', 'audio', 'pdf', 'epub', 'text'].includes(r.k) && !r.f.missing

// Where "Play" should go: resume, play-all for albums, or the main file
export function startTarget (item, files) {
  const p = P()[item.id]
  if (p && files[p.idx] && filePct(p.files?.[p.idx]) < 0.95) return `/item/${item.id}/view/${p.idx}`
  if (p && files[p.idx]) {
    const n = episodeAfter(item, p.idx, files.map(f => f.path))
    if (n && n.item === item && filePct(p.files?.[n.idx]) < 0.95) return `/item/${item.id}/view/${n.idx}`
  }
  const rows = indexed(files).filter(playable)
  const audio = rows.filter(r => r.k === 'audio')
  if (audio.length > 1 && !rows.some(r => r.k === 'video')) return `/item/${item.id}/play`
  // Next unfinished episode if some are done, else the first one
  const order = { video: 0, audio: 1, epub: 2, pdf: 3, text: 4 }
  const main = rows.sort((a, b) => order[a.k] - order[b.k] || epCompare({ ep: epOf(a.f.path), path: a.f.path }, { ep: epOf(b.f.path), path: b.f.path }))
  const pick = main.find(r => r.k === main[0]?.k && filePct(p?.files?.[r.idx]) < 0.95) || main[0]
  return pick ? `/item/${item.id}/view/${pick.idx}` : `/item/${item.id}`
}

// "⋯" on a title's page: the things you rarely need (remove, forget my place, adult, kids, IMDb match)
const moreMenu = (actions, extra = '') => /<(form|a) /.test(actions + extra) ? `<details class="more-menu"><summary class="btn" aria-label="More actions" title="More">⋯</summary><div class="menu-pop">${actions}${extra}</div></details>` : ''
export function itemHero (item, inner) {
  const [top, rest] = Array.isArray(inner) ? inner : [inner, '']
  const cover = coverUrl(item)
  const bg = backdropUrl(item)
  return `<section class="detail" style="--h:${hue(item.title)}">
    ${bg ? `<div class="hero-bg${bg !== cover ? ' wide' : ''}" style="background-image:url('${esc(bg)}')"></div>` : '<div class="hero-bg ph-bg"></div>'}
    <div class="detail-body"><div class="detail-art">${cover ? `<img src="${esc(cover)}" alt="">` : `<div class="ph" style="--h:${hue(item.title)}"><span>${esc(item.title)}</span></div>`}</div>
    <div class="detail-info"><h1>${esc(item.title)}</h1>${top}</div>${rest ? `<div class="detail-more">${rest}</div>` : ''}</div></section>`
}

// Subtitles box on an item page
function subsPanel (item, files, media) {
  const videos = media.filter(r => r.k === 'video')
  if (!videos.length || item.live) return ''
  const have = videos.filter(r => hasSubs(item, files, r.idx)).length
  const job = subs.jobFor(item.id)
  const busy = job && (job.state === 'queued' || job.state === 'running')
  const summary = videos.length === 1 ? (have ? 'This video has subtitles.' : 'No subtitles yet.') : `${have} of ${videos.length} videos have subtitles.`
  const form = busy
    ? `<form method="post" action="/subs/cancel/${job.id}" class="inline">${csrfField}<input type="hidden" name="back" value="/item/${esc(item.id)}#subtitles"><button class="ghost small">Cancel</button></form>`
    : `<form method="post" action="/item/${item.id}/subs" class="subs-form">${csrfField}
        <label class="sel"><span>Spoken language</span>${LANG_FIELD(job?.lang)}</label>
        <label class="check"><input type="checkbox" name="translate" value="1"${job?.translate ? ' checked' : ''}> Translate to English</label>
        ${have ? '<label class="check"><input type="checkbox" name="redo" value="1"> Redo ones that have subtitles</label>' : ''}
        <button class="small${have < videos.length ? ' primary' : ''}">${have < videos.length ? 'Make subtitles' : 'Make again'}</button></form>`
  // one line until you need it (open while subtitles are being made)
  if (CLOUD) return ''
  return `<details class="subs-panel" id="subtitles"${busy ? ' open' : ''}><summary><b>Subtitles</b> <span class="muted small">${summary}</span></summary><p class="muted small">${have < videos.length ? 'Built-in subtitle tracks are used if the file has them; otherwise the speech is transcribed on this computer with Whisper.' : ''}</p>
    ${job ? `<p class="subs-status ${esc(job.state)}" data-subs-poll="${busy ? item.id : ''}">${esc(jobText(job))}</p>` : ''}${form}</details>`
}

// Routes and everything else that runs when Stream starts (server.js calls these in order)
export function setup () {
  app.get('/item/:id', async (req, res) => {
    const item = await loadItem(req, res)
    if (!item) return
    const faster = fasterVersion(item, req)
    if (faster) return res.redirect(`/item/${faster.id}`)
    // A season or episode of a series opens the series page (one place for every season);
    // ?manage=1 is this copy's own page, for subtitles, removing it and so on
    const sm = req.query.manage ? null : memberOf(item)
    if (sm && knownPaths(item) && (sm.season != null || sm.episode != null || sm.seasons || sm.complete)) return res.redirect(seriesHref(sm.name, sm.key) + (sm.season != null ? `&season=${sm.season}#eps` : ''))
    const isTorrent = item.origin === 'torrent'
    const versions = versionsOf(item)
    if (isTorrent) checkHealth(versions.length ? versions : [item]).catch(() => {})
    const versionList = versions.length ? (() => {
      const best = bestOf(item)
      const rowsV = versions.map(v => ({ v, h: healthOf(v), q: swarm.qualityOf(rawName(v)) }))
        .sort((a, b) => (b.h?.seeds ?? -1) - (a.h?.seeds ?? -1))
      return `<div class="versions"><h2>Versions <span class="muted small">the one with the most seeds plays fastest</span></h2><ul>${rowsV.map(({ v, h, q }) =>
      `<li${v === item ? ' class="current"' : ''}><a href="/item/${v.id}?keep=1"><span class="v-q">${esc(q.label || 'Unknown quality')}</span>
       <span class="v-name muted small">${esc(rawName(v))}</span>
       <span class="v-h">${h ? `<b>${swarm.fmtCount(h.seeds)}</b> seeds · ${swarm.fmtCount(h.peers)} peers` : '<span class="muted">checking…</span>'}</span>
       <span class="v-tags">${v === best ? '<span class="chip fast">Fastest</span>' : ''}${v === item ? '<span class="muted small">this one</span>' : ''}</span></a></li>`).join('')}</ul></div>`
    })() : ''
    const saved = inLibrary(item.id)
    const actions = `<div class="item-actions menu-list">
    ${isTorrent ? `<form method="post" action="/item/${item.id}/stop">${csrfField}<button class="ghost small">Stop &amp; clear cache</button></form>` : ''}
    ${saved ? `<form method="post" action="/item/${item.id}/delete">${csrfField}<button class="ghost small danger">${item.origin === 'upload' ? 'Delete upload' : 'Remove from library'}</button></form>` : ''}
    ${item.link ? `<a class="ghost small btn" href="${esc(item.link)}" target="_blank" rel="noopener noreferrer">View on ${esc(SOURCE[item.src]?.name || 'source site')} ↗</a>` : ''}
    ${P()[item.id] && !P()[item.id].hidden && continueItems().some(c => c.item.id === item.id) ? `<form method="post" action="/item/${item.id}/continue">${csrfField}<button class="ghost small">Remove from Continue</button></form>` : ''}
    ${P()[item.id] ? `<form method="post" action="/item/${item.id}/continue" onsubmit="return confirm('Forget where you are in this? It starts from the beginning next time.')">${csrfField}<input type="hidden" name="forget" value="1"><button class="ghost small">Forget my place</button></form>` : ''}
    ${saved && (item.type === 'video' || item.type === 'auto') ? (isAdult(item) ? (adultOk() ? `<form method="post" action="/item/${item.id}/adult">${csrfField}<input type="hidden" name="adult" value="0"><button class="ghost small">Not adult</button></form>` : '') : `<form method="post" action="/item/${item.id}/adult">${csrfField}<input type="hidden" name="adult" value="1"><button class="ghost small" title="Hide it from people who don’t see adult titles">Mark as adult</button></form>`) : ''}
    ${profiles.some(p => p.kids) && (item.type === 'video' || item.type === 'auto') ? `<form method="post" action="/item/${item.id}/kids">${csrfField}<input type="hidden" name="ok" value="${forKids(item) ? '0' : '1'}"><button class="ghost small" title="${forKids(item) ? 'Kids can see this now. Hide it from them' : 'Kids can’t see this now. Let them'}">${forKids(item) ? 'Not for kids' : 'OK for kids'}</button></form>` : ''}
    ${item.origin === 'folder' ? '<span class="muted small">Removing only takes it out of the library. Your files are not touched.</span>' : ''}</div>`
    const kid = kidsMode()
    // One line of the facts people look for first; the less useful bits go by the file list
    const chips = extra => {
      const year = (item.year || '').slice(0, 4) || (rating?.year ? String(rating.year) : '')
      const runtime = rating?.runtime ? `${rating.runtime >= 60 ? Math.floor(rating.runtime / 60) + 'h ' : ''}${rating.runtime % 60}m` : ''
      const bits = [year, runtime, ...(rating?.genres || []).slice(0, 3), rating ? '' : typeLabel(item)].filter(Boolean)
      const small = `${isTorrent ? healthChip(item) : ''}${item.live ? '<span class="chip live-chip">● LIVE</span>' : ''}${item.license ? `<span class="chip">${esc(licenseLabel(item.license))}</span>` : ''}${extra}`
      return `<div class="facts">${imdbChips}<span>${bits.map(esc).join(' · ')}</span></div>${small.trim() ? `<div class="chips">${small}</div>` : ''}${item.creator ? `<p class="meta">${esc(item.creator)}</p>` : ''}`
    }
    const found = art.get(item.id)
    if (!found) art.request([item.id]) // look it up for next time
    const credits = [found?.director?.length ? `Directed by ${found.director.join(', ')}` : '', found?.cast?.length && item.type !== 'audio' ? `Starring ${found.cast.slice(0, 4).join(', ')}` : ''].filter(Boolean).join(' · ')
    const plot = item.description || found?.description || ''
    const desc = `${credits ? `<p class="meta credits">${esc(credits)}</p>` : ''}${plot ? `<p class="desc">${esc(plot)}</p>` : ''}${!item.description && found?.description && found.source ? `<p class="muted small source-note">Summary from ${esc(found.source)}</p>` : ''}`
    const rating = ratingFor(item)
    const imdbChips = rating ? `<a class="chip imdb" href="https://www.imdb.com/title/${rating.id}/" target="_blank" rel="noopener noreferrer" title="${esc(rating.title)} (${rating.year || '?'}) on IMDb · ${fmtVotes(rating.votes)} votes"><b>IMDb</b> ★ ${rating.rating.toFixed(1)}</a>${rating.age != null ? `<span class="chip" title="The middle of what film rating boards say (from Wikidata)">${rating.age ? `Ages ${rating.age}+` : 'All ages'}</span>` : ''}` : ''
    const canRate = (item.type === 'video' || item.type === 'auto') && imdb.status().state === 'ready'
    const imdbFix = canRate ? `<details class="imdb-fix"><summary>${rating ? `Matched to “${esc(rating.title)}” (${rating.year || '?'}, ${esc(rating.type)}). Wrong?` : 'No IMDb rating found. Set it?'}</summary>
    <form method="post" action="/item/${item.id}/imdb" class="inline-form">${csrfField}<input name="imdb" placeholder="IMDb link or tt1234567, or “none”" aria-label="IMDb link or ID">
    <button class="small">Save</button>${imdb.hasOverride(item.id) ? '<button class="ghost small" name="imdb" value="">Back to automatic</button>' : ''}</form></details>` : ''

    if (isTorrent) {
      // Don't block the page on metadata: show a waiting page that refreshes itself.
      const p = getTorrent(item)
      const ready = await Promise.race([p.then(() => true, () => 'err'), new Promise(r => setTimeout(() => r(false), 4000))])
      if (ready === 'err') {
        const msg = await p.catch(e => e.message)
        return res.send(page(item.title, itemHero(item, [chips(''), `<p class="error">Couldn’t load this torrent: ${esc(msg)}</p>
        <div class="btns"><a class="btn" href="/item/${item.id}">Try again</a></div>${desc}${kid ? '' : actions}`])))
      }
      if (!ready) {
        return res.send(page(item.title, itemHero(item, [chips(''), `<p class="loading"><span class="spinner"></span>Finding peers and fetching the file list…</p>${desc}${kid ? '' : actions}`]) + (versionList ? `<div class="detail-list">${versionList}</div>` : ''), { refresh: 3 }))
      }
    }

    const files = await getFiles(item)
    const prog = P()[item.id]
    const rows = indexed(files).filter(r => playable(r) || (r.k === 'other' && !r.f.missing)).sort((a, b) => (a.k === 'other') - (b.k === 'other') || byPath(a, b))
    const total = files.reduce((n, f) => n + f.length, 0)
    const media = rows.filter(playable)
    const label = item.live ? 'Stream' : media.length === 1 ? 'File' : media.every(r => r.k === 'audio') ? (item.src === 'podcasts' ? 'Episodes' : 'Tracks') : media.every(r => r.k === 'video') ? 'Episodes' : 'Files'
    const resuming = prog && files[prog.idx] && filePct(prog.files?.[prog.idx]) < 0.95
    const audioCount = media.filter(r => r.k === 'audio').length
    // Finished an episode: the button and the list point at the one after it
    const upNext = !resuming && prog && files[prog.idx] ? episodeAfter(item, prog.idx, files.map(f => f.path)) : null
    const nextHere = upNext && upNext.item === item && filePct(prog.files?.[upNext.idx]) < 0.95 ? upNext : null
    const marked = nextHere ? nextHere.idx : prog?.idx

    // Shows with more than one season: one season at a time, with a picker (episodes without a season go under Extras)
    const epAt = new Map(rows.map(r => [r.idx, r.k === 'video' ? epOf(r.f.path) : null]))
    const seasonOf = r => epAt.get(r.idx)?.season ?? 'x'
    const seasons = [...new Set(rows.filter(r => r.k === 'video').map(r => epAt.get(r.idx)?.season).filter(v => v != null))].sort((a, b) => a - b)
    const groups = seasons.length > 1 ? [...seasons, ...(rows.some(r => seasonOf(r) === 'x') ? ['x'] : [])] : []
    const markedRow = rows.find(r => r.idx === marked)
    const want = String(req.query.season ?? (markedRow ? seasonOf(markedRow) : groups[0]))
    const season = groups.find(g => String(g) === want) ?? groups[0]
    const shown = groups.length ? rows.filter(r => seasonOf(r) === season) : rows
    const seasonTabs = groups.length ? `<nav class="season-tabs" aria-label="Seasons">${groups.map(g => `<a href="/item/${item.id}?${req.query.manage ? "manage=1&" : ""}season=${g}#eps"${g === season ? ' class="on" aria-current="true"' : ''}>${g === 'x' ? 'Extras' : `Season ${g}`} <span class="count">${rows.filter(r => seasonOf(r) === g).length}</span></a>`).join('')}</nav>` : ''

    const list = shown.map(({ f, idx, k }, n) => {
      const fp = prog?.files?.[idx]
      const pct = filePct(fp)
      const ep = epAt.get(idx)
      const name = k === 'video' && rows.length > 1 ? epTitle(f.path, ep) : niceName(f.path)
      const folder = path.dirname(f.path) !== '.' ? `<span class="muted small">${esc(path.dirname(f.path))}</span>` : ''
      return `<li${marked === idx ? ' class="current"' : ''}><a href="/item/${item.id}/view/${idx}">
      <span class="num">${pct >= 0.95 ? '✓' : ep ? ep.episode : n + 1}</span>
      <span class="ep"><span class="ep-title">${esc(name)}</span>${folder}${pct > 0 && pct < 0.95 ? `<span class="bar thin"><i style="width:${Math.round(pct * 100)}%"></i></span>` : ''}</span>
      <span class="muted small">${k === 'other' ? 'download · ' : ''}${f.length ? fmtBytes(f.length) : ''}${isTorrent && f.progress > 0 ? ` · ${Math.round(f.progress * 100)}% cached` : ''}</span></a></li>`
    }).join('')

    const resumeLabel = item.live ? 'Listen live' : nextHere ? `Play ${epLabel(nextHere.ep) || 'next episode'}` : resuming && prog.files[prog.idx].dur ? `Resume · ${fmtTime(prog.files[prog.idx].pos)}` : resuming ? 'Continue' : item.type === 'book' ? 'Read' : 'Play'
    const listBtn = item.live ? '' : `<button type="button" class="btn wl-big${onList(item.id) ? ' on' : ''}" data-wl="${esc(item.id)}" data-snap="${esc(JSON.stringify({ title: item.title, poster: item.poster || '', type: item.type, src: item.src || '', year: item.year || '' }))}" aria-pressed="${onList(item.id)}">${onList(item.id) ? ICON.bookmarked + ' On My List' : ICON.bookmark + ' My List'}</button>`
    const saveBtn = item.origin === 'remote' && !saved ? `<form method="post" action="/item/${item.id}/save" class="inline">${csrfField}<button class="ghost">${ICON.plus} Add to library</button></form>` : item.origin === 'remote' ? '<span class="chip">✓ In your library</span>' : ''
    const fileInfo = [originName(item), rows.length > 1 ? `${rows.length} files` : '', total ? fmtBytes(total) : ''].filter(Boolean).join(' · ')
    res.send(page(item.title, itemHero(item, [chips(isTorrent ? stats(loaded.get(item.id)) : ''), `<div class="btns">${media.length ? `<a class="btn primary" href="${startTarget(item, files)}">${ICON.play} ${resumeLabel}</a>` : ''}
    ${audioCount > 1 ? `<a class="btn" href="/item/${item.id}/play">${ICON.play} Play all ${audioCount}</a>` : ''}${listBtn}${kid ? '' : downloadBtn(item, files) + collPicker(item, req.query.coll) + saveBtn + moreMenu(actions, imdbFix)}</div>${kid ? '' : collChips(item)}${desc}`]) +
      `<div class="detail-list" id="eps"><h2>${label} <span class="muted small">${esc(fileInfo)}</span></h2>${(s => s && item.type === 'video' ? `<p class="series-link"><a class="link" href="${esc(seriesHref(s.name, s.key))}">All seasons of ${esc(s.name)} →</a></p>` : '')(seriesOf(item.name || item.title))}${seasonTabs}<ol class="eps">${list || '<li class="muted">No playable files found.</li>'}</ol>${kid ? '' : versionList + subsPanel(item, files, media)}</div>`))
  })
}
