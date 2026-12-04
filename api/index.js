// The web version on Vercel: every request goes to Stream's server (see vercel.json).
// Its data is copied in from the Blob store before Stream starts, and saved after each request.
import { waitUntil } from '@vercel/functions'
import * as store from '../cloudstore.js'

process.env.DATA_DIR = process.env.DATA_DIR || '/tmp/stream-data'
await store.init(process.env.DATA_DIR)
const { default: app } = await import('../server.js')

export default function handler (req, res) {
  res.on('finish', () => waitUntil(store.soon()))
  return app(req, res)
}
