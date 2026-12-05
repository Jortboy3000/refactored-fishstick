# Torrent Stream

A small app that runs on your own computer and streams video, audio and books
straight from torrents, so you can start watching or reading without waiting for
the whole download. It also plays your own music, videos and ebooks.

## Run it

### Windows: the installer (easiest)

Download **Stream-Setup.exe** from the newest release at
https://github.com/Jortboy3000/refactored-fishstick/releases/latest and open it. Nothing else to
install: Node.js and ffmpeg come with it, and it needs no admin rights.

- Windows may say "Windows protected your PC" (the installer isn't signed): click **More info**,
  then **Run anyway**.
- The installer can put Stream on the desktop, start it when you log in, and let phones on your
  Wi-Fi in (that last one asks for permission once).
- Used Stream before from a folder (`start-windows.bat`)? Close it first. The installer asks for
  that folder and brings your people, library, My List and progress over.
- Stream sits in the tray by the clock. Click it to open Stream; right-click for your phone link,
  Start with Windows, the log, and Quit.
- **Updates:** when a new version is out, the tray icon says so. Click it and Stream updates itself.
- Your data is in `%LOCALAPPDATA%\Stream\data` (tray menu: Open data folder). Updating or
  uninstalling (Settings → Apps → Stream) never touches it.

Each push to `main` builds a new installer automatically (`.github/workflows/windows.yml`).

### Get it with Git (Mac, Linux, or Windows without the installer)

With [Git](https://git-scm.com) installed (Windows: `winget install Git.Git`), open a terminal where
you want the app and run:

    git clone https://github.com/Jortboy3000/refactored-fishstick.git stream

Then start it as below. Your library, progress and settings live in the `data` folder, which Git
never touches, so updating is safe.

### Update to the latest version

Close the app, then double-click `update-windows.bat` (or `update-mac.command`), or run
`git pull` and `npm install`. Start it again afterwards.

### Start it

Needs [Node.js](https://nodejs.org) 22 or newer (the LTS download), and [ffmpeg](https://ffmpeg.org) for playing MKV/x265 files and for subtitles
(Windows: `winget install ffmpeg`, Mac: `brew install ffmpeg`).

**Easiest:** double-click `start-windows.bat` (Windows) or `start-mac.command` (Mac). The first
time it installs everything (a few minutes), then opens the app in your browser.

Or from a terminal in this folder:

    npm install
    npm start

Then open http://127.0.0.1:8090 in your browser. Use `PORT=9000 npm start` for a
different port.

**Start with Windows:** double-click `autostart-windows.bat` once. Stream then starts quietly
(minimised, no browser window) every time you log in, so it's always ready for your phone.
Double-click it again to turn that off.

### Use it on your phone, tablet or TV

On your phone, on the same Wi-Fi, open the browser and go to **`stream.local:8090`**.

- The first time you start Stream on Windows, it asks once for admin permission ("Yes") to let phones
  through the firewall. If you said no, run `allow-phone-windows.bat` later.
- Some Android phones don't understand `.local` names. In that case click **Phone** on the PC and scan
  the QR code, or type the number it shows (like `192.168.1.20:8090`).
- Install it as an app: see below.

Only devices on your home network can connect, never the internet. There's no password unless you
add one on the Phone page; you can also switch phone access off there.
Running two copies? Start the second with `NAME=stream2` to get `stream2.local`.

### Away from home (Tailscale)

To watch on mobile data or someone else's Wi-Fi, use **Tailscale**, a free app that privately links
your own devices. You don't need to change anything on your router.

1. On the PC: install it from tailscale.com/download (or `winget install Tailscale.Tailscale`) and sign in.
2. On the phone: install **Tailscale** from the App Store / Play Store and sign in with the **same account**.
3. Click **Phone** in Stream on the PC. The away-from-home address (like `my-pc.tail1234.ts.net:8090`)
   and its QR code appear there. On the phone, keep Tailscale switched on and open that address.

Only devices signed in to your Tailscale account can reach it. Streaming video over mobile data uses
your data plan.

**Secure address (optional):** on the Phone page, on the PC, click **Turn on a secure address**.
It uses `tailscale serve` to give you `https://my-pc.tail1234.ts.net` (no port number). On Android
that gives a proper full-screen app when installed. If Tailscale says HTTPS isn't enabled for your
account yet, the page shows the link to switch it on (one click in the Tailscale admin page).

### Install it as an app

- **iPhone / iPad (Safari):** Share → **Add to Home Screen**. Opens full screen, with its own icon.
- **Android (Chrome):** menu ⋮ → **Add to Home screen** (or **Install app**). From the secure
  `https://` address it installs as a real app; from a plain `http://` address it's a shortcut.
- **PC (Chrome / Edge):** the install icon at the right of the address bar.

Long-press the icon for shortcuts to Continue watching, My List, Search and Discover. If the PC
is off, the app shows a "Can't reach Stream" page instead of an error.

(`HOST=127.0.0.1` or `HOST=0.0.0.0` and `PASSWORD=...` when starting still work and override the Phone page.)

## Discover: free online libraries

The **Discover** tab searches these open sources live, all at once or one at a
time. Anything can be played instantly or added to your library:

| Source | What's there |
|---|---|
| Archive films | Feature films, cartoons, sci-fi/horror, noir from the Internet Archive |
| Archive TV & video | Classic TV, documentaries, Prelinger films, newsreels |
| Silent films | Chaplin, Keaton, Lloyd and the rest of the silent era |
| NASA | Launches, missions and documentaries (public domain) |
| Wikimedia video | Public-domain and Creative Commons video from Wikimedia Commons |
| Library of Congress films | Early cinema, newsreels and oral histories |
| PeerTube | Videos from hundreds of independent PeerTube servers |
| Archive music & concerts | Live concerts, 78rpm records, netlabel albums |
| Audius | Music shared free by independent artists |
| ccMixter | Creative Commons music, remixes and instrumentals |
| Library of Congress audio | Historic recordings, including the National Jukebox |
| Wikimedia audio | Recordings, speeches and music from Wikimedia Commons |
| Live radio | 50,000+ internet radio stations (Radio Browser) |
| SomaFM | Dozens of ad-free, listener-supported radio channels |
| Podcasts | The Apple Podcasts directory; episodes come from each show's feed |
| Old-time radio | Radio dramas, comedies and mysteries from the 1930s–50s |
| LibriVox audiobooks | Free public-domain audiobooks |
| Project Gutenberg | 75,000+ classic ebooks (uses the Archive's copy if Gutenberg is down) |
| Open Library | Millions of books; only freely readable copies are shown as playable |
| Archive books | Millions of EPUB books from the Internet Archive |
| Openverse | Creative Commons music and sounds (may refuse anonymous use at busy times) |

Online files are passed through this app to your player, so seeking works and
your phone or TV never talks to those sites directly. Nothing is downloaded
except what you watch. Things you play show up in **Continue**; use **Add to
library** to keep them on your shelves. No accounts or API keys are needed.

The Internet Archive lets anyone upload, so a few items there may not be
properly licensed. Each item page links to its source page.

## Genres

**Discover → Genres** (or the genre buttons on Discover and on Movies & TV) has a page for every IMDb
genre: Documentaries, Action, Adventure, Animation, Biography, Comedy, Crime, Drama, Family & kids,
Fantasy, Film noir, History, Horror, Music, Musicals, Mystery, Romance, Sci-fi, Sport, Thriller, War,
Westerns, News, and Adult. Each shows what's in your library, then free films online (Internet Archive,
plus PeerTube and NASA where they fit), best rated first when IMDb knows the title, with the usual
filters and a search box just for that genre. Discover also has a **Documentaries** row near the top.

### Adult titles

Adult titles are **off for everyone by default**. Switch them on for a person under **People → Edit →
Show adult titles**. For people with it off, adult titles are hidden everywhere: Home, Movies & TV,
Discover, search and the genre pages, and the Adult genre isn't offered. A title counts as adult when
IMDb marks it adult, when the online source tags it that way, or when you press **Mark as adult** on its
page (handy for your own files IMDb doesn't know). **Not adult** undoes a wrong guess.

## Search

The search box at the top searches everything at once. Suggestions appear as you type (press
**/** to jump to it, arrow keys and Enter to pick one). It finds things by:

- **Title**, even with typos (`matirx`, `keanu reaves`)
- **People**: actors, directors, authors and artists (from the poster lookups), e.g. `keanu`
- **Genre, year or decade**: `horror`, `1984`, `80s horror`, `90s movies`
- **Episode and track names** inside a show or album, opening that exact file
- **Words from the plot**: `bus explode`

The results page shows matching people, everything in your library, and then results from the
free online sources (spelling fixed to match what your library knows).

## My List

Press the bookmark on any poster, or **My List** on a title's page, to save it for later. This works
for your own files and for anything in Discover. Saved titles show up in **My List** in the menu and
as a row on the home page; ones you've finished drop off the home row. The list page has the same
sorting and filters as the rest of the app.

## Collections

Your own groups: "Marvel", "Christmas films", "Kids", an album series, anything. On a title's page press
**Collection** and tick one, or type a name to start a new one. It works for your own files and for
things in Discover. **Collections** in the menu shows them all, and everyone in the house sees the same ones.

- Each collection shows as a row on Home (switch that off under **Edit**).
- **Play** starts the first one you haven't finished, so a film series plays in order.
- Order: your own (move titles up and down under **Edit**), release year, A–Z, recently added or rating.
- **Film series in your library** are suggested from their titles (Toy Story, Toy Story 2, …;
  Harry Potter and the …). **Make collection** sets one up in release order; **Not a series** hides it.
- Deleting a collection never removes anything from your library. If a film leaves the library, it
  leaves its collections too, unless another version of it is still there, which then takes its place.

## Stats

**Your stats** (the link at the bottom of Home, or **Stats** on the Status and People pages) shows, for
this week, month, year or all time:

- time watched, films and episodes finished, and how many days in a row you've watched something
- a chart of time watched each day (or month), with the numbers as a table under it
- what you watched most, what kind (films, TV, music, books) and your favourite genres (from IMDb)
- **Everyone**: how much each person watched and their top title. Tap a person to see their stats.

Only time actually played counts: skipping ahead, or leaving something paused, doesn't. Things you
watched before stats existed are counted from where you got to. Stats are kept for each person in
`history.json`, next to their progress.

## Taking things off Continue

Started something and don't want to finish it? Press **×** on its poster in the **Continue** row (or on
the big picture at the top of Home). **Undo** puts it back. It comes back by itself if you watch it again,
and your place is kept. On a title's page there's also **Remove from Continue**, and **Forget my place**
to start from the beginning next time.

## For you

Home has picks for whoever is watching, right under My List (they load a moment after the page, so Home never waits on them). **For you** (Home → See all, or `/foryou`) shows the lot.

- **Top picks** come from the genres you actually watch (IMDb's genres for each title). Recent viewing counts more than old, and anything on your My List counts a little too.
- **Because you watched…** finds films like one you watched lately: the same kind of film, from around the same time, rated well on IMDb.
- **More comedy / adventure / …** for your favourite genres, and documentaries to try.
- Someone new gets **Great free films to start with** until they've watched a few things.
- Picks are free films online (Internet Archive, PeerTube, NASA) and things in your library you haven't watched yet. Nothing you've finished or are halfway through.
- Press **×** on anything that isn't for you and it won't come back (Undo is right there). **Bring back hidden picks** at the bottom of the For you page clears them.
- Everyone gets their own picks. Adult titles only show for people with **Show adult titles** on.
- They change a little each day, and refresh every 15 minutes.

## People (profiles)

Click the square with your initial (top right), then **Add person**. Everyone gets their own
**My List**, **Continue watching** and "next episode", so one person's half-watched show doesn't land
on someone else's home page. The library, subtitles, ratings and skip-intro times are shared.

Once there's more than one person, each phone, tablet or browser asks **Who's watching?** the first
time and then remembers. Tap your square at any time to switch. **Edit people** renames, recolours or
removes someone (removing deletes only their list and progress, never the library).
There are no passwords per person; it's for sharing at home, not for keeping secrets.

The first person keeps the original `data/progress.json` and `data/watchlist.json`; others are
stored in `data/profiles/<id>/`.

## Kids mode

Tick **Kids** when you add or edit a person (People → Edit people). That person gets:

- **Only things for children.** Family and animated films and shows rated for ages 8 and under (G, PG, U, FSK 6, 0+ and so on). The age is the middle of what the rating boards say (MPA, BBFC, FSK, Australia, Netflix and about 20 more, from [Wikidata](https://www.wikidata.org), fetched once a week with the IMDb ratings), so *Paw Patrol* and *Toy Story* are in and *Sausage Party* and *Rick and Morty* are out. A title's page shows its age ("Ages 12+"). Nothing rated it: Family films and shows, and animated films and shorts (an animated *series* needs Family too). Never Horror, War or adult titles. Online, the free family films, and anything IMDb agrees is for kids.
- **A simpler Stream:** Home, My List and **Find more** (free family films and cartoons), bigger posters, and none of the grown-up buttons.
- **Ask a grown-up:** adding or removing things, settings, and switching person show a times-table sum first. It's a speed bump for little ones, not a password. A right answer counts for 15 minutes.
- **Daily limit** (optional, on the same form): when today's time is used up, playing pauses and says goodnight. A grown-up can allow 30 more minutes. It counts real watching time (the same as Stats).

The filter is a good guess, not a guarantee. On any film's page, grown-ups get **OK for kids** / **Not for kids** to decide for themselves.

## Library check: bad files, duplicates and tidy names

**Status → Library check** (`/tidy`). It runs by itself a minute after Stream starts and once a day,
looking a couple of files at a time so playback isn't slowed. Press **Check again** after big changes;
files that haven't changed aren't looked at twice.

**Problems**
- **Can't be read**: not a working video/audio file (broken, or not what its name says).
- **Damaged near the end**: plays, but breaks before the end (a download that was cut off).
- **Empty** files, **sample clips** that came with a download, and **missing** files (moved or deleted).
- **Nobody sharing**: torrents no one is seeding right now.
- **Unfinished downloads** (`.part`, `.crdownload`, `.!qB`…) sitting in your folders.

**Duplicates**
- **Exact copies**: the same file twice (checked by size and a fingerprint). The tidiest name is kept,
  not "Copy of…" or "(1)".
- **Same title more than once**: e.g. a film in your folder *and* as a torrent. Sharpest/local first;
  **Keep this one** removes the others from your library (files are only deleted with **Delete file**).
- **Same episode twice** inside one show folder.

**Names**
- New things get clean titles automatically: `Big.Buck.Bunny.2008.1080p.BluRay.x264-GRP` →
  **Big Buck Bunny (2008)**, `the.expanse.s02e05.720p` → **The Expanse S02E05**. The original name is
  kept, so quality, versions and seeds still work. **Clean up all titles** fixes older ones.
- **File names on your computer** can be renamed to the pattern most media apps use:
  `Title (Year).mkv`, `Show - S02E05.mkv`, subtitles `Title (Year).en.srt`. Files stay in their folders,
  only your own folders are touched (never torrents still being shared), where you were in each video
  is kept, and **Undo last rename** puts the old names back.

Delete file always asks first and shows the full path. It only works on files inside your library folders
and uploads.

## Subtitles

Open any movie or show and use **Make subtitles** in the Subtitles box, or press
**Make subtitles for every movie & show** on the Status page. Each video gets subtitles in this order:

1. `.srt`/`.vtt` files that came with it are used as they are.
2. Subtitle tracks built into the file (common in MKV) are pulled out, since browsers can't show them otherwise.
3. Otherwise the speech is transcribed with **Whisper** on this computer. Nothing is uploaded.
   Pick the spoken language, or tick **Translate to English** for foreign-language films.

**New videos get subtitles automatically** (on by default). This covers new movies, new shows,
and new episodes of shows you already have. Torrents are included once you've opened them, since
making subtitles means downloading the whole video. Turn it off or change the language on the
Status page. Videos already in your library are left alone; use **Make subtitles for every movie & show** for those.

Jobs run one at a time in the background and pick up again after a restart. The player turns the
subtitles on automatically, and you can switch tracks from the player's menu.

**You need ffmpeg installed:**
- Windows: `winget install ffmpeg`
- Mac: `brew install ffmpeg`
- Linux: `sudo apt install ffmpeg`

The first time, the Whisper model is downloaded into `data/models` (about 300 MB).

- Speed: the default `base` model runs at about 10–20× real time on a normal 4-core PC, so a
  90-minute film takes 5–10 minutes.
- Better accuracy: set `WHISPER_MODEL=small` (about twice as slow, 1.2 GB download).
- Faster: set `WHISPER_MODEL=tiny`.
- Silent films and music-only videos have no speech, so they get no subtitles.

## IMDb ratings

Movies and shows get their IMDb rating, runtime and genres: a ★ badge on posters, chips on the
item page, and a **Top rated** row on the home page. The data comes from IMDb's own
[data files](https://developer.imdb.com/non-commercial-datasets/), which IMDb allows for personal,
non-commercial use, so no account or key is needed.

- On first start the app downloads them (about 240 MB) and keeps a 20 MB index in `data/imdb.json`.
  It refreshes itself once a week, or press **Refresh now** on the Status page.
  The rebuild takes under a minute but briefly uses about 1 GB of memory.
- Matching uses the title and year, also from release names like `Night.of.the.Living.Dead.1968.720p`.
  If a film gets the wrong rating or none, open it, click **Wrong?** and paste its IMDb link
  (or type `none` to hide the rating).
- Set `IMDB=off` to turn this off.

### Best first

Films and shows are ranked **best first** everywhere: the library, the Movies & TV row and every
Discover shelf. The ranking uses a weighted IMDb score, so a 9.0 with 40 votes doesn't beat an 8.3
with 500,000. Unrated titles go last. Above every grid there's a filter bar: sort (best, highest
rated, most popular, newest, oldest, A–Z), minimum rating, genre, decade, rated only, and hide finished.
Discover also has a **★ Top rated** tab and row that merge the best films from every free film source,
with duplicate uploads removed.

## Posters & info

Stream fills in pictures and details for your library by itself, in the background:

| What | Where it comes from |
|---|---|
| Films and shows (matched on IMDb) | Poster, plot and director from **Wikipedia/Wikidata** — no account needed |
| …or, with a free TMDB key | Posters, wide backgrounds, plot, cast and director from **TMDB** (better pictures) |
| Your own videos with no match | A still frame from the middle of the video (needs ffmpeg) |
| Music folders | Album covers from **MusicBrainz + Cover Art Archive**, using the file tags or an `Artist - Album` folder name |
| Books | Covers from **Open Library** |

Pictures are saved in `data/art`, so each one is only downloaded once. Anything not found is tried again
two weeks later; if a site was busy, it's retried in half an hour. A wrong match can be fixed by setting
the right IMDb title on the item page — the picture follows.

**Better pictures with TMDB (optional):** make a free account at themoviedb.org, go to
Settings → API, copy the "API Read Access Token" (or the API key), and paste it into
**Status → Posters & info**. "Look again for missing ones" there re-checks anything that wasn't found.

## Adding things

Go to **Add**:

- **Import from a website or feed:** paste the address of any web page or
  RSS/Atom feed and every magnet and `.torrent` link on it is added. It can also
  follow links to other pages on the same site (up to 200). Running it again
  only adds new ones. Sites that build their pages with JavaScript may show
  nothing; use their RSS feed instead if they have one.
- **Your own files:** add a folder from your computer. Each subfolder becomes
  one item (an album, a series, a book) and loose files become their own items.
  A `cover.jpg`/`folder.jpg` inside is used as the cover. Your files play
  straight from disk and are never changed or deleted. New files are picked up
  on restart, or press **Rescan**.
- **Upload files** through the browser (handy from a phone). These are stored
  in `data/uploads/`.
- **One torrent** (magnet link, `.torrent` URL or file) or **many at once**.

## Torrents: always the fastest version

- Every torrent also uses a list of big public trackers and up to 100 connections, so it finds
  people to download from sooner and fills your connection.
- Stream asks the trackers how many people share each torrent (**seeds**: people with the whole
  thing; **peers**: people still downloading), every few hours. It shows on the item page.
- Got the same film or episode more than once (1080p, 720p, x265…)? Only the one with the **most
  seeds** shows in your library, and opening or playing any of them goes to that one. When two are
  close, the sharper one wins (up to 1080p; 4K is 3-4× bigger, so it needs clearly more seeds).
  The item page lists every version with its seeds, if you want a different one.
- `EXTRA_TRACKERS=udp://…,https://…` adds trackers of your own.

## Watching, listening and reading

**In the player:** Previous/Next episode buttons, a speed button (1×–2×, remembered), and
lock-screen / headphone controls on phones. Turn your phone sideways to go fullscreen.
Keys on a computer: Space play/pause, ←/→ skip 10 s, F fullscreen, N next.

**Videos the browser can't play** (MKV, x265/HEVC, AC3 or DTS sound, AVI, WMV…) are converted
by ffmpeg while you watch, and you can still skip around. You'll see "Converting for this
device…" for a second or two. If only the sound needs changing (most MKVs), the picture is
copied as is, so it's light on the computer. Otherwise the picture is re-encoded to H.264,
with the graphics card when there is one (NVIDIA, Intel, AMD or Apple; found automatically when
Stream starts, and it falls back to the processor if the card can't handle a file).
`TRANSCODE_ENCODER=libx264` forces the processor; `h264_nvenc`, `h264_qsv`, `h264_amf` or
`h264_videotoolbox` force a card. If even that fails, the player offers **Open in VLC** or another app.

**Quality** (the button next to the speed, videos only):
- **Auto** (the default): on this computer it plays the file as it is. On another device it
  checks the connection first (a second or less) and, if the file is too big for it, the computer
  makes a smaller version as you watch: 1080p, 720p, 480p or 360p. If the video keeps stopping to
  load, it steps down by itself and says so. At home on Wi-Fi you'll nearly always get the original;
  on mobile data through Tailscale it picks what keeps playing smoothly.
- Pick **Original** or a size to fix it; that choice is remembered on that device.
- The panel also shows what's playing: picture size, the file's bitrate, your connection and how
  much is loaded ahead.

Dropped connections (a phone switching networks, a Wi-Fi blip) are retried and pick up where they stopped.

**TV shows:** episodes play in season/episode order (it reads names like `S02E05`, `2x05`
or `Season 2/05 - Title`). Finish an episode and the home page shows the next one under
**Up next**. When an episode ends, the next starts after 10 seconds, in the same window, so
fullscreen stays on. Untick **Auto-play next episode** to turn that off. After three episodes
in a row without touching anything it asks **Still watching?**. Separate downloads of the same
show (e.g. `Show.S01E02` and `Show.S01E03`) follow on from each other too.

**Play on TV:** press the TV button in the player and pick your TV. Works with Chromecast,
Google TV and TVs with Chromecast built in, and most smart TVs that support DLNA (Samsung,
LG, Sony, Philips…). Stream tells the TV what to play and the TV fetches the video straight
from Stream, so your phone becomes the remote: pause, skip, volume, and **Stop and watch
here** carries on on your phone where the TV was. Videos a Chromecast can't play are converted
for it, subtitles go along, and the next episode starts on the TV by itself. If your TV isn't
listed, type its address (find it in the TV's network settings); Stream remembers it. The TV
has to be on the same Wi-Fi as the computer running Stream, and the "Allow phones" firewall
step must have been done on Windows.

**Skip intro** learns from you: skip past a show's intro once (jump forward in the first few
minutes), and the next episodes offer a **Skip intro** button at that spot.

Open an item to see its files. Torrents don't download anything until you open
a file.

- **Video and audio** play in the browser, and you can skip around. MP4 and WebM
  work everywhere; MKV works when the browser supports the codecs inside (H.264 +
  AAC usually do in Chrome/Edge).
- **Albums and audiobooks:** **Play all** plays every track in order.
- **Subtitles:** `.srt` and `.vtt` files next to a video are picked up
  automatically.
- **Books:** PDFs open in the browser's viewer, EPUBs in the built-in reader
  (arrow keys turn pages), and `.txt` as plain text.
- **Continue:** where you stopped in videos, music and books is saved on the
  server, so you can start on the TV and pick up on your phone. It shows up in
  the Continue row and the Resume button.
- **Next episode:** when an episode ends, the next one starts after a short
  countdown.
- **Keyboard (video):** space = play/pause, ← / → = skip 10s, F = fullscreen,
  N = next episode. In books, ← / → turn pages.

## Web version (Vercel)

The same app also runs on Vercel as a website, linked to this GitHub repo: every push to `main` updates it.

- **No password by default:** anyone with the link can open it (search engines are asked not to list it). To ask for one, set `PASSWORD` in the Vercel project (Settings → Environment Variables) and redeploy.
- **It plays the free online libraries:** Discover, genres, For you, search, My List, people and Kids mode all work. Videos play straight from their source.
- **IMDb ratings** work too: Vercel builds the ratings index from IMDb's free files once a week (Monday morning, about 30 seconds) and keeps it in the Blob store. The very first time, it builds it on its own a minute after the first visit.
- **Not on the web:** torrents, your own files, uploads, casting to the TV and the Phone page. Use Stream on your computer for those.
- **It saves to a private Vercel Blob store** (`stream-data`, connected to the project): people, library, progress, My List, collections and stats are kept between visits and deploys. Changes are saved a couple of seconds after each click. It's separate from Stream on your computer; the two don't share a library.

## Good to know

- Streaming still downloads the parts you watch. They're cached in
  `data/cache/` until you press **Stop & clear cache** or **Remove from library**.
- While a torrent is running you also upload pieces to other people, and your IP
  address is visible to them. That's how BitTorrent works. Check **Status** to
  see what's running, and **Stop all** when you're done.
- Your own files never go through BitTorrent, so nobody else sees them.
- Your library is stored in `data/catalog.json`.

## Free, legal places to find torrents

- Internet Archive (archive.org): most items have a "Torrent" download link
- Blender open movies (Big Buck Bunny, Sintel, etc.)
- Linux distributions and other open-source software
- Creative Commons music and film sites

## Files

- `server.js`: starts the server; its parts are in `lib/`, one file per area: `storage.js`
  (the library and torrents), `html.js` (page frame and cards), `access.js` (signing in, people,
  kids), `library.js`, `viewing.js` (title pages and the player), `downloads.js`, `search-pages.js`,
  `collection-pages.js`, `stats-pages.js`, `casting.js`, `party.js` (watch together), `online.js`
  (Discover), `series.js`, `home.js`, `status.js`, `settings.js`, `network.js` and `config.js`
- `tools/check-pages.mjs`: `npm run check` opens the main pages on a computer-sized and a
  phone-sized screen and fails on script errors or pages wider than the screen (needs Playwright:
  `npm i --no-save playwright && npx playwright install chromium`)
- `sources.js`: the online sources used by Discover; add your own here
- `stats.js`: watch history for stats (time played per day, what was finished)
- `collections.js`: collections and film-series suggestions (saved in `data/collections.json`)
- `public/`: the dark theme stylesheet, video/audio player, album player and EPUB reader
