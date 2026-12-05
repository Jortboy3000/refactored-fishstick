// Playing on a TV (see ../cast.js).
// Part of Stream's server (../server.js).
import express from 'express'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { seriesOf } from '../shows.js'
import * as transcode from '../transcode.js'
import * as cast from '../cast.js'
import { DATA, PORT, app, readJson } from './config.js'
import { MIME, P, allowed, ext, find, getFiles, getItem, kind, loadItem } from './storage.js'
import { coverUrl, csrf } from './html.js'
import { CAST_TOKEN, inProfile } from './access.js'
import { byPath, indexed } from './viewing.js'
import { ffInput, markOpened, playCompat, playInfo, playMedia } from './stats-pages.js'
import { memberOf, seriesData, withTimeout } from './series.js'
import { lanUrls } from './network.js'

// ------------------------------------------------------------------ cast to TV (see cast.js)
const CAST_FILE = path.join(DATA, 'cast.json')

// The address a TV uses to reach us: ours on the same home network as the TV
function addressFor (host) {
  const nets = Object.values(os.networkInterfaces()).flat().filter(a => a && a.family === 'IPv4' && !a.internal)
  const toNum = ip => ip.split('.').reduce((n, x) => (n << 8) + Number(x), 0) >>> 0
  const same = nets.find(a => a.netmask && ((toNum(a.address) & toNum(a.netmask)) >>> 0) === ((toNum(host) & toNum(a.netmask)) >>> 0))
  const ip = same?.address || lanUrls()[0]?.replace(/^https?:\/\/|:\d+.*$/g, '') || '127.0.0.1'
  return `http://${ip}:${PORT}/c/${CAST_TOKEN}`
}
const castCsrf = (req, res, next) => (req.get('x-csrf') === csrf ? next() : res.sendStatus(403))

// Connection check for picking a quality: random bytes (so nothing can compress them)
const SPEED_BYTES = crypto.randomBytes(1 << 20)

// The episode after this one in its series, wherever it is: the next season, your copy or a free one
// online. Asked for by the player when the download itself has nothing after this file.
async function seriesNext (item, idx) {
  const s = memberOf(item) || seriesOf(item.title)
  if (!s) return null
  const d = await withTimeout(seriesData(s.key, s.name, { guideWait: 1500 }), 15000, null)
  if (!d) return null
  const at = d.ordered.findIndex(e => e.id === item.id && (e.idx == null || e.idx === idx))
  const e = at >= 0 ? d.ordered[at + 1] : null
  if (!e) return null
  const target = find(e.id)
  return { id: e.id, idx: e.idx ?? 'first', title: e.title, label: e.episode != null ? `${e.season ? `S${e.season} ` : ''}E${e.episode}` : '', url: e.idx != null ? `/item/${e.id}/view/${e.idx}` : `/item/${e.id}/start`, art: (target && coverUrl(target)) || '' }
}

// Routes and everything else that runs when Stream starts (server.js calls these in order)
export function setup () {
  cast.setManual(readJson(CAST_FILE, { manual: [] }).manual)

  app.get('/api/cast/devices', async (req, res) => {
    const list = await cast.discover({ fresh: req.query.fresh === '1' })
    res.json({ devices: list.map(d => ({ id: d.id, name: d.name, kind: d.kind, model: d.model })) })
  })
  app.post('/api/cast/add', express.json({ limit: '2kb' }), inProfile, castCsrf, async (req, res) => {
    try {
      const d = await cast.addManual(req.body?.addr)
      fs.writeFileSync(CAST_FILE, JSON.stringify({ manual: cast.manualList() }))
      res.json({ device: { id: d.id, name: d.name, kind: d.kind, model: d.model } })
    } catch (err) { res.status(400).json({ error: err.message }) }
  })
  app.post('/api/cast/play', express.json({ limit: '2kb' }), inProfile, castCsrf, async (req, res) => {
    const { device, id } = req.body || {}
    const idx = Number(req.body?.idx)
    const item = find(id)
    const dev = (await cast.discover()).find(d => d.id === device)
    if (!item || !dev) return res.status(404).json({ error: dev ? 'Not found' : 'That TV isn’t around any more. Search again.' })
    let files
    try { files = await getFiles(item) } catch { return res.status(504).json({ error: 'Couldn’t open the file' }) }
    const f = files[idx]
    if (!f || !['video', 'audio'].includes(kind(f.name))) return res.status(404).json({ error: 'Not found' })
    const base = addressFor(dev.host)
    const info = playInfo(item, files, idx)
    const compat = await playCompat(item, files, idx)
    const cover = coverUrl(item)
    try {
      markOpened(item, idx)
      await cast.play(device, {
        ref: { id: item.id, idx },
        url: base + info.src,
        hlsUrl: kind(f.name) === 'video' ? base + `/hls/${item.id}/${idx}/index.m3u8` : '',
        contentType: MIME[ext(f.name)] || 'video/mp4',
        compat: kind(f.name) === 'audio' ? 'yes' : compat,
        title: info.heading,
        subtitle: item.title,
        image: cover ? (cover.startsWith('/') ? base + cover : cover) : '',
        subtitles: info.tracks.map(t => ({ url: base + t.src, label: t.label, lang: t.lang })),
        duration: P()[item.id]?.files?.[idx]?.dur || 0,
        at: Number(req.body?.at) || 0
      })
      res.json(await cast.status(device))
    } catch (err) {
      res.status(502).json({ error: err.message || 'Couldn’t reach the TV' })
    }
  })
  app.post('/api/cast/control', express.json({ limit: '2kb' }), inProfile, castCsrf, async (req, res) => {
    try { res.json(await cast.control(req.body?.device, req.body?.action, req.body?.value)) } catch (err) { res.status(502).json({ error: err.message }) }
  })
  app.post('/api/cast/stop', express.json({ limit: '2kb' }), inProfile, castCsrf, async (req, res) => {
    const st = await cast.status(req.body?.device).catch(() => ({}))
    await cast.stop(req.body?.device).catch(() => {})
    res.json(st)
  })
  app.get('/api/cast/status', async (req, res) => res.json(await cast.status(String(req.query.device || ''))))
  app.get('/api/speed', (req, res) => {
    const kb = Math.min(Math.max(parseInt(req.query.kb, 10) || 512, 16), 8192)
    res.set({ 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'Content-Length': kb * 1024 })
    let left = kb * 1024
    const more = () => {
      while (left > 0) {
        const n = Math.min(left, SPEED_BYTES.length); left -= n
        if (!res.write(n === SPEED_BYTES.length ? SPEED_BYTES : SPEED_BYTES.subarray(0, n))) return res.once('drain', more)
      }
      res.end()
    }
    more()
  })

  // Converted playback (see transcode.js): a playlist, then 6-second pieces made as they're asked for
  app.get('/hls/:id/:idx/index.m3u8', async (req, res) => {
    const item = await loadItem(req, res, false)
    if (!item) return
    let files
    try { files = await getFiles(item) } catch { return res.sendStatus(504) }
    const idx = Number(req.params.idx)
    if (!files[idx] || files[idx].missing || kind(files[idx].name) !== 'video') return res.sendStatus(404)
    try {
      const q = transcode.QUALITIES.includes(req.query.q) ? req.query.q : 'orig'
      const s = await transcode.session(ffInput(item, files, idx), q)
      res.set({ 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store', 'X-Convert': transcode.describe(s) }).send(transcode.playlist(s, q === 'orig' ? '' : `?q=${q}`))
    } catch (err) {
      res.status(500).type('text').send(err.message)
    }
  })
  app.get('/hls/:id/:idx/:k.ts', async (req, res) => {
    const item = find(req.params.id)
    if (!item) return res.sendStatus(404)
    let files
    try { files = await getFiles(item) } catch { return res.sendStatus(504) }
    const idx = Number(req.params.idx); const k = Number(req.params.k)
    if (!files[idx] || !Number.isInteger(k) || k < 0) return res.sendStatus(404)
    try {
      const s = await transcode.session(ffInput(item, files, idx), transcode.QUALITIES.includes(req.query.q) ? req.query.q : 'orig')
      if (k >= s.bounds.length - 1) return res.sendStatus(404)
      const file = await transcode.segment(s, k)
      res.set({ 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store' }).sendFile(file)
    } catch (err) {
      res.status(500).type('text').send(err.message)
    }
  })

  app.get('/api/play/:id/:idx', async (req, res) => {
    let item
    try { item = await getItem(req.params.id) } catch { return res.sendStatus(502) }
    if (!item || !allowed(item)) return res.sendStatus(404)
    let files
    try { files = await getFiles(item) } catch { return res.sendStatus(504) }
    // "first": an online episode whose files weren't known yet: its first video
    const idx = req.params.idx === 'first' ? indexed(files).filter(r => r.k === 'video').sort(byPath)[0]?.idx ?? -1 : Number(req.params.idx)
    if (!files[idx] || !['video', 'audio'].includes(kind(files[idx].name))) return res.sendStatus(404)
    markOpened(item, idx)
    res.json({ ...playInfo(item, files, idx), ...await playMedia(item, files, idx, req) })
  })
  app.get('/api/next/:id/:idx', async (req, res) => {
    const item = find(req.params.id)
    if (!item) return res.json(null)
    res.json(await seriesNext(item, Number(req.params.idx)).catch(() => null))
  })
}
