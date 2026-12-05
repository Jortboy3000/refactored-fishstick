// Torrent Stream: a personal media app. Streams video, audio and books from
// torrents and from your own files. By default it only listens on this
// computer, unless you turn on phone access (Phone page) or set HOST=0.0.0.0.
// The server is split into parts under lib/; each part's setup() adds its pages, in this order.
import path from 'node:path'
import * as subs from './subtitles.js'
import * as transcode from './transcode.js'
import { CLOUD, DATA, PORT, app } from './lib/config.js'
import { client, folders, getFiles, getItem, scanFolder, setup as storage } from './lib/storage.js'
import { INTERNAL, setup as access } from './lib/access.js'
import { setup as library } from './lib/library.js'
import { byPath, hasSubs, indexed, setup as viewing } from './lib/viewing.js'
import { setup as downloads } from './lib/downloads.js'
import { setup as searchPages } from './lib/search-pages.js'
import { setup as collectionPages } from './lib/collection-pages.js'
import { setup as statsPages } from './lib/stats-pages.js'
import { setup as casting } from './lib/casting.js'
import { setup as party } from './lib/party.js'
import { setup as online } from './lib/online.js'
import { setup as series } from './lib/series.js'
import { setup as home } from './lib/home.js'
import { setup as status } from './lib/status.js'
import { setup as settings } from './lib/settings.js'
import { listen, selfHost } from './lib/network.js'

storage()
access()
library()
viewing()
downloads()
searchPages()
collectionPages()
statsPages()
casting()
party()
online()
series()
home()
status()
settings()
export { CLOUD } from './lib/config.js'

transcode.init(DATA)
subs.init(DATA, {
  async resolve (id) {
    const item = await getItem(id).catch(() => null)
    if (!item) return null
    const files = await getFiles(item)
    const local = item.origin === 'folder' || item.origin === 'upload'
    return {
      title: item.title,
      files: indexed(files).filter(r => r.k === 'video' && !r.f.missing).sort(byPath).map(r => ({
        idx: r.idx, name: r.f.name, hasSubs: hasSubs(item, files, r.idx),
        input: local ? path.join(item.dir, r.f.path) : `http://${selfHost.includes(':') ? `[${selfHost}]` : selfHost}:${PORT}/stream/${encodeURIComponent(item.id)}/${r.idx}`,
        headers: local ? null : { 'X-Internal': INTERNAL }
      }))
    }
  }
})
// Pick up new files in your folders on startup
for (const f of folders) scanFolder(f)
if (!CLOUD) listen()
export default app // the web version: Vercel runs the app itself

// Windows app: the tray app started this server. If the tray app is gone (ended in Task Manager,
// or an update closed it), stop too, so nothing keeps running unseen.
if (process.env.STREAM_PARENT_PID) {
  const parent = Number(process.env.STREAM_PARENT_PID)
  setInterval(() => { try { process.kill(parent, 0) } catch { process.exit(0) } }, 3000).unref()
}

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => client.destroy(() => process.exit(0)))
