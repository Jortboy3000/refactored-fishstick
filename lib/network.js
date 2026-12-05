// Listening for connections: on this computer, and on your Wi-Fi and Tailscale when phone access is on.
// Part of Stream's server (../server.js).
import os from 'node:os'
import * as localname from '../localname.js'
import * as tailscale from '../tailscale.js'
import { ENV_HOST, PORT, app, lanOn, listenHost } from './config.js'
import { isPrivate } from './access.js'

// The subtitle maker reads local files directly and everything else through our own stream URL
export const selfHost = !ENV_HOST || ['0.0.0.0', '::', '127.0.0.1', 'localhost'].includes(ENV_HOST) ? '127.0.0.1' : ENV_HOST

// Addresses other devices on your network can use, home Wi-Fi ones (192.168…) first
export function lanUrls () {
  const out = []
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (/vethernet|wsl|docker|virtualbox|vmware|hyper-v|loopback|tailscale|zerotier/i.test(name)) continue
    for (const a of addrs || []) if (a.family === 'IPv4' && !a.internal && isPrivate(a.address) && !tailscale.isTailscaleIp(a.address) && !a.address.startsWith('169.254.')) out.push(`http://${a.address}:${PORT}`)
  }
  return out.sort((a, b) => (b.includes('//192.168.') - a.includes('//192.168.')))
}

let server = null
export function listen () {
  const host = listenHost()
  const start = () => {
    server = app.listen(PORT, host, () => {
      console.log(`Stream running at http://127.0.0.1:${PORT}`)
      if (lanOn()) {
        localname.start(process.env.NAME || 'stream')
        console.log(`  On your phone (same Wi-Fi): http://${localname.hostName()}:${PORT}`)
        for (const u of lanUrls()) console.log(`  or: ${u}`)
        tailscale.info().then(async t => {
          if (!t.running) return
          console.log(`  Away from home (Tailscale): http://${t.name || t.ips[0]}:${PORT}`)
          const h = await tailscale.serveStatus(PORT).catch(() => ({}))
          if (h.on) console.log(`  Secure address (Tailscale): ${h.url}`)
        })
      } else {
        localname.stop()
        console.log('  To use it on your phone, open the Phone page.')
      }
    })
    server.on('error', e => {
      if (e.code !== 'EADDRINUSE') return console.log(`Couldn't start on port ${PORT}: ${e.message}`)
      console.log(`\nStream is already running (in another window, or it started with Windows).`)
      console.log(`Open http://localhost:${PORT} in your browser. To restart it, close the other window first`)
      console.log(`(or end "Node.js JavaScript Runtime" in Task Manager), then start Stream again.`)
      console.log(`If Stream isn't running, another program is using port ${PORT}: start Stream with PORT=8091.\n`)
      process.exit(1)
    })
  }
  if (!server) return start()
  // Switching phone access on/off: stop listening and start again on the new address.
  // Playing videos are cut off briefly; the player picks up again.
  server.close()
  server.closeAllConnections()
  server.once('close', start)
}
