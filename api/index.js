// The web version on Vercel: every request goes to Stream's server (see vercel.json).
// Its data is copied in from the Blob store before Stream starts, and saved after each request.
// IMDb ratings come from an index in the same store, built once a week by api/imdb-build.js.
import zlib from 'node:zlib'
import { waitUntil } from '@vercel/functions'
import * as store from '../cloudstore.js'
import * as imdb from '../imdb.js'

process.env.DATA_DIR = process.env.DATA_DIR || '/tmp/stream-data'
const [, ratings] = await Promise.all([store.init(process.env.DATA_DIR), store.getFile('imdb/index.json.gz').catch(() => null)])
const { default: app } = await import('../server.js')
const fresh = () => imdb.status().count > 0 && imdb.status().builtAt > 0 // builtAt is 0 for an index from an older Stream
function loadRatings (buf) {
  if (!buf) return
  const t = Date.now()
  imdb.load(JSON.parse(zlib.gunzipSync(buf)))
  console.log(`IMDb: ${imdb.status().count} titles loaded in ${Date.now() - t} ms${fresh() ? '' : ' (from an older Stream)'}`)
}
loadRatings(ratings)

// No index yet, or an old one: ask for one to be built (on its own, so this visit doesn't wait for
// it), and look again each minute, so copies of Stream that are already running pick up the new one
let asked = false
let looked = Date.now()
function buildRatings () {
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL
  if (fresh() || !host) return
  if (!asked) {
    asked = true
    console.log(ratings ? 'IMDb: ratings are from an older Stream, rebuilding them' : 'IMDb: no ratings yet, building them')
    waitUntil(fetch(`https://${host}/api/imdb-build?key=${store.jobKey('imdb-build')}`).then(r => r.text()).then(t => console.log('IMDb build:', t)).catch(e => console.error('IMDb build:', e.message)))
  } else if (Date.now() - looked > 60_000) {
    looked = Date.now()
    waitUntil(store.getFile('imdb/index.json.gz').then(loadRatings).catch(e => console.error('IMDb:', e.message)))
  }
}

export default function handler (req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') console.log('Form:', req.method, req.url, req.headers['x-matched-path'] || '', req.headers['content-type'] || '')
  buildRatings()
  res.on('finish', () => waitUntil(store.soon()))
  return app(req, res)
}
