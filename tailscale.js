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
