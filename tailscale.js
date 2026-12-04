// Tailscale: a free app that links your own devices into a private network, so your phone can reach
// Stream from anywhere (mobile data, work, a hotel) without opening anything on your router.
// This just finds this computer's Tailscale name/address to show on the Phone page.
import os from 'node:os'
import fs from 'node:fs'
import { execFile } from 'node:child_process'

const CLI = [
  process.env.TAILSCALE,
  process.platform === 'win32' && 'C:\\Program Files\\Tailscale\\tailscale.exe',
  process.platform === 'darwin' && '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  'tailscale'
].filter(Boolean)

// 100.64.0.0/10 is the range Tailscale hands out
export const isTailscaleIp = ip => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(String(ip).replace(/^::ffff:/, ''))

const fromInterfaces = () => Object.values(os.networkInterfaces()).flat()
  .filter(a => a && a.family === 'IPv4' && isTailscaleIp(a.address)).map(a => a.address)

function run (bin) {
  return new Promise(resolve => {
    if (bin.includes('\\') || bin.includes('/')) { try { fs.accessSync(bin) } catch { return resolve(null) } }
    execFile(bin, ['status', '--json'], { timeout: 5000, windowsHide: true, maxBuffer: 8e6 }, (err, out) => {
      if (err && !out) return resolve(null)
      try { resolve(JSON.parse(out)) } catch { resolve(null) }
    })
  })
}

let cache = null
let cachedAt = 0
// { installed, running, name, ips }  — name is like "my-pc.tail1234.ts.net"
export async function info () {
  if (cache && Date.now() - cachedAt < 30_000) return cache
  let s = null
  let installed = false
  for (const bin of CLI) { s = await run(bin); if (s) { installed = true; break } }
  const ips = (s?.Self?.TailscaleIPs || []).filter(ip => ip.includes('.'))
  cache = {
    installed: installed || fromInterfaces().length > 0,
    running: s ? s.BackendState === 'Running' : fromInterfaces().length > 0,
    name: s?.CurrentTailnet?.MagicDNSEnabled !== false ? String(s?.Self?.DNSName || '').replace(/\.$/, '') : '',
    ips: ips.length ? ips : fromInterfaces()
  }
  cachedAt = Date.now()
  return cache
}

// ------------------------------------------------------------------ HTTPS through Tailscale
// "tailscale serve" gives this computer a real https:// address (my-pc.tail1234.ts.net) that only
// your own Tailscale devices can open. Phones need https to install Stream as a proper app.
async function cli () {
  for (const bin of CLI) {
    if (bin.includes('\\') || bin.includes('/')) { try { fs.accessSync(bin) } catch { continue } }
    const ok = await new Promise(resolve => execFile(bin, ['version'], { timeout: 5000, windowsHide: true }, err => resolve(!err)))
    if (ok) return bin
  }
  return null
}
function exec (bin, args, timeout = 20_000) {
  return new Promise(resolve => execFile(bin, args, { timeout, windowsHide: true, maxBuffer: 4e6 }, (err, out, errOut) => resolve({ err, out: String(out || ''), errOut: String(errOut || '') })))
}

// { on, url } — on when https :443 on this machine is passed to Stream's port
export async function serveStatus (port) {
  const bin = await cli()
  if (!bin) return { on: false, url: '' }
  const r = await exec(bin, ['serve', 'status', '--json'], 8000)
  let j = {}
  try { j = JSON.parse(r.out || '{}') } catch {}
  for (const [hostPort, cfg] of Object.entries(j.Web || {})) {
    const proxy = cfg?.Handlers?.['/']?.Proxy || ''
    if (hostPort.endsWith(':443') && new RegExp(`(127\\.0\\.0\\.1|localhost):${port}/?$`).test(proxy)) return { on: true, url: 'https://' + hostPort.replace(/:443$/, '') }
  }
  return { on: false, url: '' }
}

// Turn it on. If HTTPS isn't enabled for the tailnet yet, Tailscale answers with a link to
// enable it; that link is passed back so the Phone page can show it.
export async function serveOn (port) {
  const bin = await cli()
  if (!bin) throw new Error('Tailscale isn’t installed on this computer')
  let r = await exec(bin, ['serve', '--bg', '--yes', '--https=443', `http://127.0.0.1:${port}`], 25_000)
  if (/flag provided but not defined/i.test(r.errOut + r.out)) r = await exec(bin, ['serve', '--bg', '--https=443', `http://127.0.0.1:${port}`], 25_000) // older Tailscale
  const text = r.out + '\n' + r.errOut
  const link = /https:\/\/login\.tailscale\.com\/\S+/.exec(text)?.[0]
  const st = await serveStatus(port)
  if (st.on) return st
  if (link) { const e = new Error('Turn on HTTPS for your Tailscale network first.'); e.link = link; throw e }
  throw new Error((text.trim().split('\n').filter(Boolean).pop() || 'Tailscale didn’t accept that').slice(0, 300))
}
export async function serveOff () {
  const bin = await cli()
  if (!bin) return
  await exec(bin, ['serve', '--https=443', 'off'], 15_000)
}
