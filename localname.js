// Answers "stream.local" on your home network (multicast DNS, the same thing printers and
// AirPlay use), so phones can open http://stream.local:8090 instead of a 192.168… number.
import os from 'node:os'
import makeMdns from 'multicast-dns'

let mdns = null
let name = 'stream.local'

const ipv4s = () => Object.values(os.networkInterfaces()).flat()
  .filter(a => a && a.family === 'IPv4' && !a.internal && /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address))
  .map(a => a.address)

export function start (host = 'stream') {
  if (mdns) return
  name = host.replace(/[^a-z0-9-]/gi, '').toLowerCase() + '.local'
  try {
    mdns = makeMdns({ reuseAddr: true })
  } catch (e) { console.log(`  (${name} isn't available: ${e.message})`); return }
  mdns.on('error', e => { console.log(`  (${name} stopped working: ${e.message})`); stop() })
  mdns.on('query', q => {
    const asked = q.questions.some(x => x.name.toLowerCase() === name && (x.type === 'A' || x.type === 'ANY'))
    if (!asked) return
    const answers = ipv4s().map(ip => ({ name, type: 'A', ttl: 120, data: ip, flush: true }))
    if (answers.length) mdns.respond({ answers })
  })
}

export function stop () { try { mdns?.destroy() } catch {} mdns = null }
export const hostName = () => name
