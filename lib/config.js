// Where Stream keeps its data, phone access and passwords, and the Express app itself.
// Part of Stream's server (../server.js).
import express from 'express'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as imdb from '../imdb.js'
import * as swarm from '../swarm.js'
import * as collections from '../collections.js'

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..') // lib/ is one folder down
// The web version (Vercel): online sources only. No torrents, no files from your computer, no TV
// casting, no IMDb ratings (too big to download there), and what it remembers starts over now and then.
export const CLOUD = !!process.env.VERCEL
export const DATA = process.env.DATA_DIR || (CLOUD ? '/tmp/stream-data' : path.join(ROOT, 'data'))
export const CACHE = path.join(DATA, 'cache')
export const TORRENTS = path.join(DATA, 'torrents')
export const UPLOADS = path.join(DATA, 'uploads')
export const CATALOG = path.join(DATA, 'catalog.json')
export const FOLDERS = path.join(DATA, 'folders.json')
export const PORT = Number(process.env.PORT) || 8090
export const ENV_HOST = process.env.HOST || ''
export const ENV_PASSWORD = process.env.PASSWORD || ''
for (const d of [DATA, CACHE, TORRENTS, UPLOADS]) fs.mkdirSync(d, { recursive: true })
// Phone access: set on the Phone page and kept in data/network.json (HOST / PASSWORD settings win if given)
const NETWORK = path.join(DATA, 'network.json')
export let network = (() => { try { return JSON.parse(fs.readFileSync(NETWORK, 'utf8')) } catch { return {} } })() // { lan, hash }
export const lanOn = () => (ENV_HOST ? !['127.0.0.1', 'localhost', '::1'].includes(ENV_HOST) : network.lan !== false) // on unless switched off
export const listenHost = () => ENV_HOST || (lanOn() ? '0.0.0.0' : '127.0.0.1')
export const hasPassword = () => !!(ENV_PASSWORD || network.hash)
export function hashPassword (pw) {
  const salt = crypto.randomBytes(16)
  return 'scrypt$' + salt.toString('hex') + '$' + crypto.scryptSync(pw, salt, 32).toString('hex')
}
export function checkPassword (pw) {
  if (ENV_PASSWORD) return crypto.timingSafeEqual(crypto.createHash('sha256').update(pw).digest(), crypto.createHash('sha256').update(ENV_PASSWORD).digest())
  const [, salt, hex] = String(network.hash || '').split('$')
  if (!salt || !hex) return false
  return crypto.timingSafeEqual(crypto.scryptSync(pw, Buffer.from(salt, 'hex'), 32), Buffer.from(hex, 'hex'))
}
export const saveNetwork = () => fs.writeFileSync(NETWORK, JSON.stringify(network))
imdb.init(DATA, { build: !CLOUD }) // the web version's index comes from its Blob store (api/index.js)
// Secrets that have to be the same on every copy of the web version (it runs several at once)
// On the web every copy of Stream must agree on its secret: made from the password, or (with no
// password) from a secret Vercel already keeps for the project
const WEB_SECRET = process.env.PASSWORD || process.env.CRON_SECRET || process.env.BLOB_READ_WRITE_TOKEN || ''
const STABLE = CLOUD ? crypto.createHash('sha256').update('stream-web:' + WEB_SECRET).digest() : crypto.randomBytes(32)
export const sign = v => crypto.createHmac('sha256', STABLE).update(String(v)).digest('hex').slice(0, 32)
swarm.init(DATA)
collections.init(DATA)

// ------------------------------------------------------------------ storage
export const readJson = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return fallback } }

// ------------------------------------------------------------------ app + access control
export const app = express()
app.disable('x-powered-by')
app.set('trust proxy', false)
