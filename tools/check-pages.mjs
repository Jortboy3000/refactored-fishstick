// Checks Stream's main pages in a real browser, on a computer-sized and a phone-sized screen.
// Fails (exit code 1) on script errors, broken requests to Stream itself, or a page that's wider
// than the screen (the sideways scrolling that makes a phone page look broken).
//
//   npm run check                      starts its own Stream with an empty library
//   npm run check -- --data data       ...with your library instead (it isn't changed, only read)
//   npm run check -- --url http://localhost:8090    checks a Stream that's already running
//   npm run check -- --shots shots     also saves a screenshot of every page into the folder "shots"
//
// Needs Playwright: npm i --no-save playwright && npx playwright install chromium
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const arg = name => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : null }

let playwright
try { playwright = createRequire(import.meta.url)('playwright') } catch {
  console.error('Playwright is needed: npm i --no-save playwright && npx playwright install chromium')
  process.exit(2)
}

const PAGES = ['/', '/discover', '/discover?kind=listen', '/discover?kind=read', '/search?q=night', '/list', '/collections',
  '/genres', '/more', '/settings', '/status', '/stats', '/profiles', '/add', '/phone', '/tidy']
const SCREENS = [
  ['computer', { viewport: { width: 1280, height: 800 } }],
  ['phone', playwright.devices['iPhone 13']]
]

const freePort = () => new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })

async function startStream () {
  const port = await freePort()
  // A copy, so checking never changes your library
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-check-'))
  if (arg('data')) fs.cpSync(path.resolve(arg('data')), data, { recursive: true, filter: f => !/[\\/](cache|torrents)([\\/]|$)/.test(f) })
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: data }, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  child.stdout.on('data', d => { log += d })
  child.stderr.on('data', d => { log += d })
  const ok = await new Promise(resolve => {
    const t = setTimeout(() => resolve(false), 30_000)
    child.stdout.on('data', () => { if (log.includes('Stream running')) { clearTimeout(t); resolve(true) } })
    child.on('exit', () => { clearTimeout(t); resolve(false) })
  })
  if (!ok) { console.error('Stream didn\'t start:\n' + log); child.kill(); process.exit(1) }
  return { url: `http://127.0.0.1:${port}`, stop: () => { child.kill(); fs.rmSync(data, { recursive: true, force: true }) } }
}

const stream = arg('url') ? { url: arg('url').replace(/\/$/, ''), stop () {} } : await startStream()
const shots = arg('shots')
if (shots) fs.mkdirSync(shots, { recursive: true })
const browser = await playwright.chromium.launch()
const problems = []
const origin = new URL(stream.url).origin

// One title and one series page too, if the library has any
async function morePages (ctx) {
  const page = await ctx.newPage()
  await page.goto(stream.url + '/', { timeout: 90_000 }).catch(() => {})
  const hrefs = await page.$$eval('a[href^="/item/"], a[href^="/series/"]', as => as.map(a => a.getAttribute('href'))).catch(() => [])
  await page.close()
  return [hrefs.find(h => /^\/item\/[^/?]+$/.test(h)), hrefs.find(h => h.startsWith('/series/'))].filter(Boolean)
}

for (const [screen, options] of SCREENS) {
  const ctx = await browser.newContext(options)
  const pages = [...PAGES, ...await morePages(ctx)]
  for (const p of pages) {
    const page = await ctx.newPage()
    const found = []
    page.on('pageerror', e => found.push('script error: ' + e.message))
    page.on('console', m => {
      if (m.type() !== 'error') return
      const at = m.location()?.url || ''
      if (at && !at.startsWith(origin)) return // a poster that won't load from another site isn't Stream's fault
      if (/Failed to load resource/.test(m.text()) && !at.startsWith(origin)) return
      found.push('console: ' + m.text())
    })
    page.on('response', r => { if (r.url().startsWith(origin) && r.status() >= 500) found.push(`${r.status()} from ${r.url().slice(origin.length)}`) })
    const t = Date.now()
    try {
      const res = await page.goto(stream.url + p, { timeout: 90_000, waitUntil: 'load' })
      if (res && res.status() >= 400) found.push(`page answered ${res.status()}`)
      await page.waitForTimeout(800) // lazy rows and images settle
      const wide = await page.evaluate(() => {
        const w = document.documentElement.clientWidth
        if (document.documentElement.scrollWidth <= w + 1) return null
        // What sticks out: the outermost elements past the right edge that aren't in a sideways-scrolling row
        const out = []
        for (const el of document.body.querySelectorAll('*')) {
          const r = el.getBoundingClientRect()
          if (r.right <= w + 1 || r.width === 0) continue
          let scroller = false
          for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(a).overflowX)) { scroller = true; break }
          if (scroller) continue
          if (out.some(o => o.el.contains(el))) continue
          out.push({ el, d: `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : ''} (${Math.round(r.right - w)}px)` })
        }
        return { by: document.documentElement.scrollWidth - w, what: out.slice(0, 4).map(o => o.d) }
      })
      if (wide) found.push(`${wide.by}px wider than the screen: ${wide.what.join(', ') || 'unknown'}`)
      if (shots) await page.screenshot({ path: path.join(shots, `${screen}${p.replace(/[^a-z0-9]+/gi, '-').replace(/-$/, '') || '-home'}.png`), fullPage: true })
    } catch (e) { found.push('didn\'t load: ' + e.message.split('\n')[0]) }
    const secs = ((Date.now() - t) / 1000).toFixed(1)
    console.log(`${found.length ? 'FAIL' : ' ok '}  ${screen.padEnd(8)} ${p}  ${secs}s`)
    for (const f of found) { console.log('        ' + f); problems.push(`${screen} ${p}: ${f}`) }
    await page.close()
  }
  await ctx.close()
}
await browser.close()
stream.stop()
console.log(problems.length ? `\n${problems.length} problem(s)` : '\nAll pages look fine')
process.exit(problems.length ? 1 : 0)
