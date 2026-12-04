// Builds the web version's IMDb ratings index from IMDb's free data files (about 30 seconds) and
// keeps it in the Blob store, where api/index.js loads it. Runs once a week (vercel.json "crons"),
// and on its own the first time the web version finds no index.
import zlib from 'node:zlib'
import * as imdb from '../imdb.js'
import { putFile, jobKey } from '../cloudstore.js'

export const INDEX = 'imdb/index.json.gz'

export default async function handler (req, res) {
  const url = new URL(req.url, 'http://x')
  const cron = process.env.CRON_SECRET && req.headers.authorization === `Bearer ${process.env.CRON_SECRET}`
  if (!cron && url.searchParams.get('key') !== jobKey('imdb-build')) return res.status(401).end('Not allowed')
  const t = Date.now()
  try {
    const data = await imdb.buildData()
    await putFile(INDEX, zlib.gzipSync(JSON.stringify(data)), 'application/gzip')
    res.status(200).json({ ok: true, titles: data.titles.length, secs: Math.round((Date.now() - t) / 1000) })
  } catch (e) {
    console.error('IMDb build failed:', e.message)
    res.status(500).json({ ok: false, error: e.message })
  }
}
