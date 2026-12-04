// Naming conventions.
//
// 1. Clean titles for the library, from release-style names:
//      Big.Buck.Bunny.2008.1080p.BluRay.x264-GRP      -> Big Buck Bunny (2008)
//      [site.org] the.expanse.s02e05.720p.web.h264    -> The Expanse S02E05
//      The Expanse Season 2 Complete 1080p            -> The Expanse Season 2
//    The original name is kept (item.name) for quality, versions and matching.
//
// 2. A standard file name for your own files, the pattern most media apps understand:
//      Movies:    Title (Year).mkv
//      Episodes:  Show - S02E05.mkv           (in the folder they're already in)
//      Subtitles: next to their video, with the language kept: Title (Year).en.srt
import { parseEp } from './episodes.js'

// Words that mark the start of release details. Only ones that can't be part of a title.
const STRONG = /\b(2160p|1440p|1080[pi]|720p|576p|480p|360p|4k|uhd|hdr10\+?|hdr|dolby ?vision|x26[45]|h[ .]?26[45]|hevc|xvid|divx|av1|10 ?bit|blu[ -]?ray|bd ?rip|br ?rip|bdremux|remux|web[ -]?dl|web[ -]?rip|hd ?rip|dvd ?rip|dvd ?scr|hdtv|pdtv|proper|repack|unrated|extended cut|directors cut|imax|dual ?audio|aac(?:2 0|5 1)?|ac3|eac3|e ac3|dts(?:[ -]?hd)?|truehd|atmos|ddp?5 1|ddp?2 0|complete series)\b/i
const SITE = /^\s*(\[[^\]]*\]|\([^)]*\)|www\.[^\s]+|[a-z0-9-]+\.(com|org|net|to|mx|lol|me|tv|cc|xyz|club))\s*[-–:]?\s*/i
const YEAR = /(?:^|[\s([])((?:19|20)\d\d)(?=$|[\s)\]])/g
const SEASON = /\b(?:s(\d{1,2})(?![e\d])|season[ ._-]?(\d{1,2}))\b/i
const SMALL = new Set(['a', 'an', 'the', 'and', 'but', 'or', 'for', 'nor', 'on', 'at', 'to', 'by', 'of', 'in', 'vs', 'with', 'from'])

const titleCase = s => s.split(' ').map((w, i) => {
  if (!w) return w
  if (i > 0 && SMALL.has(w.toLowerCase())) return w.toLowerCase()
  if (/^[ivxlcdm]+$/i.test(w) && w.length <= 4 && i > 0) return w.toUpperCase() // Rocky II
  return w[0].toUpperCase() + w.slice(1)
}).join(' ')

// Dots/underscores as spaces, keeping dots that belong ("Mr. Robot", "S.H.I.E.L.D", "2.0")
function spaces (s) {
  return s
    .replace(/_/g, ' ')
    .replace(/(\b[A-Za-z])\.(?=[A-Za-z]\b\.?)/g, '$1\u0001') // S.H.I.E.L.D
    .replace(/\b(Mr|Mrs|Ms|Dr|St|Jr|Sr|Vol|No)\.(?=\s)/g, '$1\u0001') // Mr. Robot
    .replace(/(\b\d)\.(\d\b)/g, '$1\u0001$2') // 2.0, 5.1
    .replace(/\./g, ' ')
    .replace(/\u0001/g, '.')
    .replace(/\s+/g, ' ')
    .trim()
}

// Does this look like a release name rather than a title someone typed?
export function looksLikeRelease (t) {
  const s = String(t || '')
  return STRONG.test(spaces(s)) || /[a-z0-9]\.[a-z0-9]+\.[a-z0-9]/i.test(s) || SITE.test(s) || /_/.test(s) || /\bs\d{1,2}e\d{1,3}\b/i.test(s)
}

// "Big.Buck.Bunny.2008.1080p.BluRay.x264-GRP" -> { title: 'Big Buck Bunny', year: 2008, ep, season, clean: 'Big Buck Bunny (2008)' }
export function parseName (raw) {
  let s = String(raw || '').trim().replace(/\.(mkv|mp4|m4v|avi|mov|webm|wmv|ts|torrent)$/i, '')
  for (let i = 0; i < 3; i++) s = s.replace(SITE, '')
  s = spaces(s)
  const ep = parseEp(s.replace(/ /g, '.') + '.mkv')
  const se = /(?:^|[\s.-])(s\d{1,2}[ ._-]?e\d{1,3}(?:[ ._-]?e\d{1,3})?|\d{1,2}x\d{2,3})(?![0-9])/i.exec(s)
  let season = null
  if (se) s = s.slice(0, se.index)
  else {
    const sm = SEASON.exec(s)
    if (sm && sm.index > 0) { season = Number(sm[1] || sm[2]); s = s.slice(0, sm.index) }
  }
  // the last year before the release details is the film's year ("2001 A Space Odyssey 1968")
  const tag = STRONG.exec(s)
  const head = tag && tag.index > 0 ? s.slice(0, tag.index) : s
  let year = null; let cut = head.length
  const maxYear = new Date().getFullYear() + 1 // "Blade Runner 2049" isn't a year
  for (const m of head.matchAll(YEAR)) { if (m.index > 0 && Number(m[1]) <= maxYear) { year = Number(m[1]); cut = m.index } }
  let title = head.slice(0, cut)
  title = title.replace(/[([{]\s*$/, '').replace(/\s[-–]\s*$/, '').replace(/\s+-[a-z0-9]+$/i, '').replace(/[\s.,:;-]+$/, '').trim()
  // trailing "-GROUP" left on a name with no details
  if (!tag && !year) title = title.replace(/-[A-Za-z0-9]{2,12}$/, '')
  if (!title) title = spaces(String(raw || '')).trim()
  if (title === title.toLowerCase() || title === title.toUpperCase()) title = titleCase(title.toLowerCase())
  title = title.replace(/\b(us|uk|nz|au)$/i, m => m.toUpperCase()) // The Office US
  let clean = title
  if (se && ep) clean = `${title} S${String(ep.season ?? 1).padStart(2, '0')}E${String(ep.episode).padStart(2, '0')}`
  else if (season != null) clean = `${title} Season ${season}`
  else if (year) clean = `${title} (${year})`
  return { title, year, ep: se ? ep : null, season, clean }
}

export const cleanTitle = raw => parseName(raw).clean

// Characters Windows, macOS and Linux all accept in file names
export const safeFileName = s => String(s).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').replace(/\s+/g, ' ').replace(/[. ]+$/, '').trim().slice(0, 180)

// Standard name for one file of an item, or null when it's already right or we're unsure.
// rel: path inside the item; info: { title, year, isShow }
const SUB_EXT = /\.(srt|vtt|ass|ssa|sub)$/i
export function standardName (rel, info, videoBase) {
  const parts = rel.split(/[\\/]/)
  const file = parts.pop()
  const dot = file.lastIndexOf('.')
  if (dot <= 0) return null
  const ext = file.slice(dot).toLowerCase()
  let base
  if (SUB_EXT.test(file)) {
    if (!videoBase) return null
    // keep the language / forced / sdh bits: "Movie.2008.en.forced.srt" -> ".en.forced"
    const extra = (file.slice(0, dot).match(/((?:\.(?:[a-z]{2,3}|forced|sdh|cc|hi|default))+)$/i)?.[1] || '').toLowerCase()
    base = videoBase + extra
  } else {
    const ep = parseEp(rel)
    if (info.isShow) {
      if (!ep || ep.season == null) return null
      const tail = ep.episode2 ? `-E${String(ep.episode2).padStart(2, '0')}` : ''
      base = `${info.title} - S${String(ep.season).padStart(2, '0')}E${String(ep.episode).padStart(2, '0')}${tail}`
    } else {
      if (!info.year) return null
      base = `${info.title} (${info.year})`
    }
  }
  const name = safeFileName(base) + ext
  if (!name || name === file) return null
  return [...parts, name].join('/')
}
