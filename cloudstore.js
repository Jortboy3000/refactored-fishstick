// Saving for the web version: Vercel doesn't keep files, so Stream's data (people, library,
// progress, My List, collections, stats… the .json files in the data folder) is kept in a
// private Vercel Blob store and copied back each time Vercel starts Stream up.
//
// Stream itself still reads and writes its files as usual. This copies them in at start-up,
// notices when one changes, and sends the changes to the store a moment after each request.
// Only used on Vercel (see api/index.js); Stream on your computer never loads it.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const PREFIX = 'data/'
const SKIP = /^(cache|torrents|uploads|art|subs)\//
let blob = null
let dir = ''
const dirty = new Set() // relative paths changed since the last save
const gone = new Set() // relative paths deleted since the last save
let timer = null
let saving = Promise.resolve()

const rel = f => { const r = path.relative(dir, path.resolve(String(f))).split(path.sep).join('/'); return r.startsWith('..') ? null : r }
const kept = r => r && r.endsWith('.json') && !SKIP.test(r) && !r.endsWith('.tmp')

// Watch Stream's own file writes (everything goes through these)
function watch () {
  const orig = { writeFileSync: fs.writeFileSync, writeFile: fs.writeFile, rmSync: fs.rmSync, unlinkSync: fs.unlinkSync, renameSync: fs.renameSync }
  const changed = f => { const r = rel(f); if (kept(r)) { dirty.add(r); gone.delete(r) } }
  const removed = f => {
    const r = rel(f)
    if (r == null) return
    if (kept(r)) { gone.add(r); dirty.delete(r) }
    // a whole folder (a person removed): everything saved under it
    for (const d of [...dirty]) if (d.startsWith(r + '/')) dirty.delete(d)
    if (!r.endsWith('.json')) gone.add(r + '/')
  }
  fs.writeFileSync = function (f, ...a) { const out = orig.writeFileSync.call(this, f, ...a); changed(f); return out }
  fs.writeFile = function (f, data, ...a) {
    const cb = typeof a[a.length - 1] === 'function' ? a.pop() : () => {}
    return orig.writeFile.call(this, f, data, ...a, err => { if (!err) changed(f); cb(err) })
  }
  fs.rmSync = function (f, ...a) { removed(f); return orig.rmSync.call(this, f, ...a) }
  fs.unlinkSync = function (f, ...a) { removed(f); return orig.unlinkSync.call(this, f, ...a) }
  fs.renameSync = function (a, b) { const out = orig.renameSync.call(this, a, b); removed(a); changed(b); return out }
  return orig
}

async function readAll (store) {
  const all = []
  let cursor
  do {
    const r = await store.list({ prefix: PREFIX, cursor, limit: 1000 })
    all.push(...r.blobs)
    cursor = r.hasMore ? r.cursor : undefined
  } while (cursor)
  return all
}

// Copy everything from the store into the data folder. Call before Stream starts.
export async function init (dataDir, impl) { // impl: a stand-in store, for testing
  dir = path.resolve(dataDir)
  fs.mkdirSync(dir, { recursive: true })
  if (!impl && !process.env.BLOB_READ_WRITE_TOKEN) { console.log('Saving: no Blob store connected, so nothing is kept between restarts'); return false }
  blob = impl || await import('@vercel/blob')
  const t = Date.now()
  const all = await readAll(blob)
  await Promise.all(all.map(async b => {
    const r = rel(path.join(dir, b.pathname.slice(PREFIX.length)))
    if (!kept(r)) return
    const got = await blob.get(b.pathname, { access: 'private', useCache: false })
    if (!got?.stream) return
    const f = path.join(dir, r)
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.writeFileSync(f, Buffer.from(await new Response(got.stream).arrayBuffer()))
  }))
  watch()
  console.log(`Saving: loaded ${all.length} file(s) in ${Date.now() - t} ms`)
  return true
}

// Send what changed to the store
export function save () {
  saving = saving.then(async () => {
    if (!blob || (!dirty.size && !gone.size)) return
    const up = [...dirty]; dirty.clear()
    const del = [...gone]; gone.clear()
    await Promise.all(up.map(async r => {
      let body
      try { body = fs.readFileSync(path.join(dir, r)) } catch { return } // deleted meanwhile
      try {
        await blob.put(PREFIX + r, body, { access: 'private', allowOverwrite: true, addRandomSuffix: false, contentType: 'application/json', cacheControlMaxAge: 60 })
      } catch (e) { dirty.add(r); console.error('Saving failed:', r, e.message) }
    }))
    for (const r of del) {
      try {
        if (r.endsWith('/')) { const list = await blob.list({ prefix: PREFIX + r, limit: 1000 }); if (list.blobs.length) await blob.del(list.blobs.map(b => b.url)) } else await blob.del(PREFIX + r)
      } catch (e) { console.error('Removing failed:', r, e.message) }
    }
  })
  return saving
}

// After a request: give Stream's own delayed writes (progress, stats…) a moment, then save.
// Returns a promise to hand to waitUntil, so Vercel keeps running until it's done.
export function soon (ms = 2500) {
  if (!timer) timer = new Promise(resolve => setTimeout(() => { timer = null; save().then(resolve, resolve) }, ms))
  return timer
}

// Whole files kept in the store outside the data folder (the IMDb index)
const store = async () => blob || (process.env.BLOB_READ_WRITE_TOKEN ? (blob = await import('@vercel/blob')) : null)
export async function getFile (pathname) {
  const b = await store()
  if (!b) return null
  const got = await b.get(pathname, { access: 'private', useCache: false }).catch(() => null)
  return got?.stream ? Buffer.from(await new Response(got.stream).arrayBuffer()) : null
}
export async function putFile (pathname, body, contentType = 'application/octet-stream') {
  const b = await store()
  if (!b) throw new Error('No Blob store connected')
  await b.put(pathname, body, { access: 'private', allowOverwrite: true, addRandomSuffix: false, contentType, cacheControlMaxAge: 60 })
}
// A key only this deployment can make (from its secrets, as in server.js), for its own background jobs
const webSecret = () => process.env.PASSWORD || process.env.CRON_SECRET || process.env.BLOB_READ_WRITE_TOKEN || ''
export const jobKey = name => crypto.createHmac('sha256', crypto.createHash('sha256').update('stream-web:' + webSecret()).digest()).update('job:' + name).digest('hex').slice(0, 32)
