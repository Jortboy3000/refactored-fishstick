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
if (ratings) {
  const t = Date.now()
  imdb.load(JSON.parse(zlib.gunzipSync(ratings)))
  console.log(`IMDb: ${imdb.status().count} titles loaded in ${Date.now() - t} ms`)
}
// No index yet: ask for one to be built (on its own, so this visit doesn't wait for it)
let asked = false
function buildRatings () {
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL
  if (ratings || asked || !host) return
  asked = true
  console.log('IMDb: no ratings yet, building them')
  waitUntil(fetch(`https://${host}/api/imdb-build?key=${store.jobKey('imdb-build')}`).then(r => r.text()).then(t => console.log('IMDb build:', t)).catch(e => console.error('IMDb build:', e.message)))
}

export default function handler (req, res) {
  buildRatings()
  res.on('finish', () => waitUntil(store.soon()))
  return app(req, res)
}
