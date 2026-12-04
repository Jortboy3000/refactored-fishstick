// Collections: your own groups of things ("Marvel", "Christmas films", "Kids").
// Shared by everyone in the house. Each entry keeps a small snapshot (title, poster…) so
// online titles you haven't added to the library still show up.
//
// Also suggests collections for film series already in your library:
//   Toy Story (1995), Toy Story 2 (1999), Toy Story 3 (2010)          -> "Toy Story"
//   Harry Potter and the Philosopher's Stone, … and the Chamber of…   -> "Harry Potter"
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

let FILE = ''
let data = { list: [], dismissed: [] }
const save = () => fs.writeFileSync(FILE, JSON.stringify(data, null, 2))

export function init (dataDir) {
  FILE = path.join(dataDir, 'collections.json')
  try { data = { list: [], dismissed: [], ...JSON.parse(fs.readFileSync(FILE, 'utf8')) } } catch {}
}

export const SORTS = { manual: 'Your order', year: 'Release order', title: 'A–Z', added: 'Recently added', rating: 'Rating' }
export const all = () => data.list
export const get = id => data.list.find(c => c.id === id) || null
export const has = (c, itemId) => c.items.some(e => e.id === itemId)
export const of = itemId => data.list.filter(c => has(c, itemId))

const cleanName = n => String(n || '').replace(/\s+/g, ' ').trim().slice(0, 80)
const str = (v, n) => String(v ?? '').slice(0, n)
const snapOf = s => ({
  title: str(s.title, 300) || 'Untitled',
  type: ['video', 'audio', 'book', 'other', 'auto'].includes(s.type) ? s.type : 'other',
  poster: /^(https?:\/\/|\/cover\/)/.test(s.poster || '') ? str(s.poster, 1000) : '',
  src: str(s.src, 40),
  year: str(s.year, 10)
})

export function create (name, { sort = 'manual', items = [] } = {}) {
  name = cleanName(name)
  if (!name) return null
  const c = { id: crypto.randomBytes(5).toString('hex'), name, sort: SORTS[sort] ? sort : 'manual', home: true, at: Date.now(), items: [] }
  for (const i of items) c.items.push({ id: i.id, at: Date.now(), ...snapOf(i) })
  data.list.push(c)
  save()
  return c
}

export function update (c, { name, sort, home }) {
  if (name != null && cleanName(name)) c.name = cleanName(name)
  if (sort && SORTS[sort]) c.sort = sort
  if (home != null) c.home = !!home
  save()
}

export function remove (c) { data.list = data.list.filter(x => x !== c); save() }

export function add (c, item) {
  if (has(c, item.id)) return false
  c.items.push({ id: item.id, at: Date.now(), ...snapOf(item) })
  save()
  return true
}

export function take (c, itemId) {
  const before = c.items.length
  c.items = c.items.filter(e => e.id !== itemId)
  if (c.items.length !== before) save()
}

// Take an item out of every collection (it was removed from the library)
export function forget (itemId) {
  let changed = false
  for (const c of data.list) { const n = c.items.length; c.items = c.items.filter(e => e.id !== itemId); if (c.items.length !== n) changed = true }
  if (changed) save()
}

// Another copy took this one's place (a better version, or the one kept in Library check)
export function replace (oldId, item) {
  let changed = false
  for (const c of data.list) {
    const at = c.items.findIndex(e => e.id === oldId)
    if (at < 0) continue
    if (has(c, item.id)) c.items.splice(at, 1)
    else c.items[at] = { ...c.items[at], id: item.id, ...snapOf(item) }
    changed = true
  }
  if (changed) save()
}

// Move one entry up (-1) or down (+1); switches the collection to "your order"
export function move (c, itemId, dir, order) {
  const ids = order || c.items.map(e => e.id)
  const at = ids.indexOf(itemId)
  const to = at + (dir < 0 ? -1 : 1)
  if (at < 0 || to < 0 || to >= ids.length) return
  ;[ids[at], ids[to]] = [ids[to], ids[at]]
  const byId = new Map(c.items.map(e => [e.id, e]))
  c.items = [...ids.map(id => byId.get(id)).filter(Boolean), ...c.items.filter(e => !ids.includes(e.id))]
  c.sort = 'manual'
  save()
}

// ---------------------------------------------------------------- suggestions
const SMALL = new Set(['a', 'an', 'the', 'and', 'of', 'in', 'on', 'at', 'to', 'for', 'or', 'with', 'from', 'by', 'is', 'it', 'my', 'your', 'who', 'what', 'how', 'when', 'where', 'i', 'you', 'we', 'me', 'man', 'woman', 'girl', 'boy', 'day', 'night', 'love', 'life', 'last', 'first', 'big', 'little', 'great', 'good', 'bad', 'new', 'old', 'one', 'two', 'all'])
const SEQUEL = /(\s+(part|chapter|vol(ume)?|episode|season|book)\.?\s*([0-9]+|[ivx]+|one|two|three|four|five))?\s*(\b([2-9]|1[0-9])\b|\b(ii|iii|iv|v|vi|vii|viii|ix|x)\b)?\s*$/i

// "Toy Story 2 (1999)" -> "Toy Story"; "The Lord of the Rings: The Two Towers" -> "The Lord of the Rings"
export function stemOf (title) {
  let t = String(title || '').replace(/\s*\((19|20)\d\d\)\s*$/, '').replace(/\s+(19|20)\d\d$/, '').trim()
  t = t.split(/\s[-–—]\s/)[0]
  const colon = t.indexOf(':')
  if (colon > 0 && t.slice(0, colon).trim().split(/\s+/).length >= 2) t = t.slice(0, colon) // "Mission: Impossible" stays whole
  t = t.replace(SEQUEL, '').replace(/[\s,.&-]+$/, '').trim()
  return t
}
const words = s => s.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean)

// items: library films [{ id, title, year, ... }]. Returns [{ key, name, items }], biggest first.
export function suggest (items, { min = 2 } = {}) {
  const groups = new Map()
  const put = (key, name, i) => {
    if (!groups.has(key)) groups.set(key, { key, name, items: [] })
    const g = groups.get(key)
    if (!g.items.includes(i)) g.items.push(i)
  }
  for (const i of items) {
    const stem = stemOf(i.title)
    const w = words(stem)
    if (w.join('').length < 3) continue
    // a single common word ("Up", "It") is not a series
    if (w.length === 1 && (SMALL.has(w[0]) || w[0].length < 4)) continue
    put('s:' + w.join(' '), stem, i)
    // long titles: the first three words ("harry potter and…"), when two of them say something
    const full = words(i.title.replace(/\s*\((19|20)\d\d\)\s*$/, ''))
    if (full.length >= 4) {
      const head = full.slice(0, 3)
      if (head.filter(x => !SMALL.has(x)).length >= 2) {
        let name = i.title.split(/\s+/).slice(0, 3)
        while (name.length > 1 && SMALL.has(name[name.length - 1].toLowerCase())) name = name.slice(0, -1)
        put('p:' + head.join(' '), name.join(' '), i)
      }
    }
  }
  const out = []
  const seen = new Set()
  const taken = new Set(data.list.map(c => c.name.toLowerCase()))
  for (const g of [...groups.values()].sort((a, b) => b.items.length - a.items.length)) {
    if (g.items.length < min) continue
    // two copies of one film with the same title aren't a series
    if (new Set(g.items.map(i => i.title.toLowerCase())).size < 2) continue
    const sig = g.items.map(i => i.id).sort().join(',')
    if (seen.has(sig) || data.dismissed.includes(g.key) || taken.has(g.name.toLowerCase())) continue
    seen.add(sig)
    // already a collection with all of these in it
    if (data.list.some(c => g.items.every(i => has(c, i.id)))) continue
    out.push(g)
  }
  return out
}

export function dismiss (key) {
  if (!data.dismissed.includes(key)) { data.dismissed.push(String(key).slice(0, 200)); data.dismissed = data.dismissed.slice(-500); save() }
}
