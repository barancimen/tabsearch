'use strict'

const $ = (id) => document.querySelector(id)
const Q = $('#q')
const DOMAIN = $('#dom')
const DOMLIST = $('#domlist')
const RESULTS = $('#results')
const COUNT = $('#count')
const STATUS = $('#status')
const BAD = $('#bad')
const SEARCHBAR = $('#searchbar')
const VIEWS = ['search', 'windows', 'subjects', 'live']

const PER_TAB = 5 // snippets shown per tab
const MAX_GROUPS = 400 // tabs listed
const PAD = 80 // snippet context chars
const REFRESH_MS = 150 // repaints are coalesced to one per this interval
const MIN_DOWNLOADED_TEXT = 200 // less than this in a downloaded page is an empty app shell
const NOT_LOADED = 'Not loaded'

const S = {
  cache: new Map(), // tabId -> record
  tabs: new Map(), // tabId -> the browser's tab, for its current title
  failed: new Map(), // tabId -> why it could not be read
  badOpen: false,
  badKey: '',
  query: '',
  domain: '',
  mode: { cs: false, ww: false, re: false },
  indexing: false,
  done: 0,
  total: 0,
  refreshT: 0,
  run: 0,
  groups: [],
  flat: [], // one entry per rendered snippet, and one per tab heading with a match in the title
  rows: [],
  sel: -1,
  painted: '', // what the results on screen are for
  view: 'search', // or 'live', 'windows' or 'subjects'
  excluded: [], // domains whose tabs are never read, as normDomain() writes them
}

// Tells this panel's saves apart from those of the panels in other windows.
const ME = Math.random().toString(36).slice(2)

const HTML_ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

function esc(s) {
  return s.replace(/[&<>"']/g, (c) => HTML_ESC[c])
}

function squash(s) {
  return s.replace(/\s+/g, ' ')
}

function el(tag, cls, text) {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}

function favicon(src) {
  // chrome:// and other extensions' icons are refused and only log errors
  if (!/^(https?|data):/.test(src || '')) return el('span', 'fav ph')
  const img = new Image()
  img.className = 'fav'
  img.referrerPolicy = 'no-referrer'
  img.addEventListener('error', () => img.remove())
  img.src = src
  return img
}

function selKey(e) {
  return e ? e.rec.tabId + ':' + (e.hit.title ? 'title' : e.hit.i) : ''
}

// The extension's own pages, such as the panel when it is open as a tab.
const ownPage = (t) => (t.url || '').startsWith(chrome.runtime.getURL(''))

// The panel's state is saved as it changes, so the panels open in other
// windows follow it, and a panel opened later keeps the options, the domain
// filter and the lists that were open. A new panel always starts on Search
// with an empty search box (see init).
let saveT = 0
function saveUi(now) {
  clearTimeout(saveT)
  saveT = 0
  const go = () => {
    saveT = 0
    const ui = {
      from: ME,
      q: Q.value,
      dom: DOMAIN.value,
      mode: S.mode,
      badOpen: S.badOpen,
      view: S.view,
      catOpts: $('#catopts').open,
    }
    chrome.storage.local.set({ ui }).catch(() => {})
  }
  if (now) go()
  else saveT = setTimeout(go, 150)
}

function applyUi(ui) {
  clearTimeout(Q._t)
  clearTimeout(DOMAIN._t)
  Q.value = ui.q || ''
  DOMAIN.value = ui.dom || ''
  S.query = Q.value
  S.domain = normDomain(DOMAIN.value)
  if (ui.mode) Object.assign(S.mode, ui.mode)
  for (const k of ['cs', 'ww', 're']) $('#' + k).classList.toggle('on', !!S.mode[k])
  S.badOpen = !!ui.badOpen
  // "cats" is the one view that versions before Windows and Subjects had
  if (ui.view === 'cats') S.view = ui.catBy === 'window' ? 'windows' : 'subjects'
  else S.view = ['live', 'windows', 'subjects'].includes(ui.view) ? ui.view : 'search'
  $('#catopts').open = !!ui.catOpts
}

// Shows the Search, Live, Windows or Subjects view, whichever S.view says.
function showView(draw = true) {
  const cats = S.view !== 'search'
  for (const v of VIEWS) $('#v-' + v).setAttribute('aria-selected', String(v === S.view))
  C.by = { windows: 'window', live: 'live' }[S.view] || 'subject'
  SEARCHBAR.hidden = cats
  RESULTS.hidden = cats
  CATS.hidden = !cats
  CATS.classList.toggle('subjects', S.view === 'subjects')
  CATS.classList.toggle('live', S.view === 'live')
  showCatControls()
  if (cats && draw) paintCats()
  focusView()
}

// The search box in Search, the list in the other views, so typing or Page
// Down works at once.
function focusView() {
  if (S.view === 'search') Q.focus()
  else CATS.focus({ preventScroll: true })
}

function paintStatus(s) {
  STATUS.textContent = s
  BAD.hidden = true
}

// Wakes a suspended tab in place. It is read when it finishes loading.
function load(t) {
  S.failed.set(t.id, 'Loading…')
  chrome.tabs.reload(t.id).catch(() => S.failed.set(t.id, NOT_LOADED)).finally(refresh)
  refresh()
}

function whyNot(t) {
  if (!canInject(t.url)) return 'Restricted by Chrome'
  if (isExcluded(t.url)) return 'Excluded'
  return S.failed.get(t.id) || ''
}

function paintBad(bad) {
  BAD.hidden = !S.badOpen || !bad.length
  if (BAD.hidden) return
  const key = bad.map((t) => [t.id, t.url, t.title, whyNot(t)].join(' ')).join('\n')
  if (key === S.badKey) return
  S.badKey = key
  BAD.textContent = ''
  const asleep = bad.filter((t) => whyNot(t) === NOT_LOADED)
  if (asleep.length) {
    const bar = el('div', 'badbar')
    const all = el('button', '', 'Load all (' + asleep.length + ')')
    all.type = 'button'
    all.addEventListener('click', () => asleep.forEach(load))
    bar.append(all)
    BAD.append(bar)
  }
  for (const t of bad) {
    const row = el('div', 'tabhead')
    const title = el('span', 'title', t.title || t.url)
    title.title = t.url || ''
    row.append(favicon(t.favIconUrl), title, el('span', 'why', whyNot(t)))
    if (whyNot(t) === NOT_LOADED) {
      const btn = el('button', '', 'Load')
      btn.type = 'button'
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        load(t)
      })
      row.append(btn)
    }
    row.addEventListener('click', () => focusTab({ windowId: t.windowId, tabId: t.id }))
    BAD.append(row)
  }
}

async function paintSummary() {
  let bad = []
  try {
    const tabs = await chrome.tabs.query({})
    bad = tabs.filter((t) => t.id != null && whyNot(t))
  } catch (e) {}
  STATUS.textContent = S.cache.size + ' tabs indexed' + (bad.length ? ', ' : '')
  if (bad.length) {
    const btn = el('button', '', bad.length + ' not searchable')
    btn.type = 'button'
    btn.setAttribute('aria-expanded', String(S.badOpen))
    btn.addEventListener('click', () => {
      S.badOpen = !S.badOpen
      saveUi()
      paintSummary()
    })
    STATUS.append(btn)
  }
  paintBad(bad)
}

function paintCount(s) {
  COUNT.textContent = s
}

// Tabs this extension is allowed to read. Everything else (chrome://, the Web
// Store, other extensions, devtools, view-source, PDF viewer) is unreachable.
const BLOCKED = /^(chrome|chrome-untrusted|edge|brave|about|devtools|view-source|chrome-extension|moz-extension|data|blob):/

function canInject(url) {
  if (!url || BLOCKED.test(url)) return false
  if (url.startsWith('https://chrome.google.com/webstore')) return false
  return /^(https?|file|ftp):/.test(url)
}

function hostsOf(url) {
  try {
    const u = new URL(url)
    return { host: u.host.toLowerCase(), hostname: u.hostname.toLowerCase() }
  } catch (e) {
    return { host: '', hostname: '' }
  }
}

// Accepts "x.com", "*.x.com", "www.x.com", "https://x.com/home", "x.com:8443".
function normDomain(raw) {
  let s = String(raw || '').trim().toLowerCase()
  if (!s) return ''
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
  s = s.split(/[/?#]/)[0]
  s = s.replace(/^\*\./, '').replace(/^www\./, '')
  return s.replace(/\.+$/, '')
}

// "x.com" covers x.com and any subdomain. Compare against both the host and the
// hostname so an explicit port narrows the match and an IPv6 literal still works.
function domMatch(rec, f) {
  if (!f) return true
  for (const h of [rec.hostname, rec.host]) {
    if (h && (h === f || h.endsWith('.' + f))) return true
  }
  return false
}

// Whether a URL is on a domain in the excluded list. Matches as the domain
// filter does, so x.com also covers its subdomains.
function isExcluded(url) {
  if (!S.excluded.length) return false
  const h = hostsOf(url || '')
  return S.excluded.some((f) => domMatch(h, f))
}

/* Runs inside each page and each of its frames. Self contained. */
function extract(doc = document) {
  const parts = []
  let bodyLength = 0
  let main = ''
  if (doc.title) parts.push(doc.title)
  const meta = doc.querySelector('meta[name="description"]')
  if (meta && meta.content) parts.push(meta.content)
  if (doc.body) {
    const SKIP = 'script,style,noscript,template'
    const skip = new Set(SKIP.split(','))
    // Elements inside a skipped element are rare, and only they need the slow ancestor check.
    const nested = doc.body.querySelector('script *,style *,noscript *,template *')
    // Text in neighbouring paragraphs, list items, table cells and the like is
    // kept apart with a space, as the page shows it, since minified pages have no
    // whitespace between their tags. Text in these inline elements runs on, so a
    // word split by <b> or <span> stays whole.
    const INLINE = new Set(
      'a abbr b bdi bdo big cite code data del dfn em font i ins kbd label mark nobr q rp rt ruby s samp small span strike strong sub sup time tt u var wbr'.split(' ')
    )
    const blockOf = (el) => {
      while (el && INLINE.has(el.localName)) el = el.parentElement
      return el
    }
    const textOf = (root) => {
      // root may be in Readability's copy of the page
      const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT | NodeFilter.SHOW_CDATA_SECTION)
      const chunks = []
      let n
      // gap: a block or a <br> came after the last text
      let gap = false
      let lastParent = null
      let lastBlock = null
      while ((n = walker.nextNode())) {
        if (n.nodeType === 1) {
          if (!INLINE.has(n.localName)) gap = true
          continue
        }
        const p = n.parentElement
        if (nested ? p.closest(SKIP) : skip.has(p.localName)) continue
        const block = p === lastParent ? lastBlock : blockOf(p)
        // a different block means the last text's block has ended
        if (chunks.length && (gap || block !== lastBlock)) chunks.push(' ')
        chunks.push(n.data)
        gap = false
        lastParent = p
        lastBlock = block
      }
      // a byte-order mark is whitespace to a regex, but repair() removes it inside a word
      return chunks.join('').replace(/[^\S\uFEFF]+/g, ' ').trim()
    }
    const t = textOf(doc.body)
    bodyLength = t.length
    if (t) parts.push(t)
    // The page's own content, without its menus, sidebars, footer and hidden
    // parts, for the model and the word counts that group tabs by subject.
    // Mozilla's Readability, Firefox's reader view, finds it in a copy of the
    // page. It is injected into the page's own frame only, and skipped on huge
    // pages, where it is slow. The page's outermost <article>s (a post, a
    // story), or else its <main>, are used instead when Readability finds too
    // little, or more than they hold: that means it took in the page around them,
    // as it does when it finds no paragraphs. Pages without any of these are
    // grouped on their whole text.
    const READABILITY_MAX_ELEMENTS = 10000
    let roots = [...doc.body.querySelectorAll('article')].filter((a) => !a.parentElement.closest('article'))
    if (!roots.length) roots = [...doc.body.querySelectorAll('main,[role="main"]')].slice(0, 1)
    let content = roots.map(textOf).join('\n')
    if (typeof Readability === 'function' && doc.getElementsByTagName('*').length <= READABILITY_MAX_ELEMENTS) {
      try {
        const article = new Readability(doc.cloneNode(true), { serializer: (el) => el }).parse()
        const found = article && article.content ? textOf(article.content) : ''
        if (found.length >= 200 && (content.length < 200 || found.length <= content.length)) content = found
      } catch (e) {}
    }
    if (content.length >= 200) {
      main = ((meta && meta.content ? meta.content + '\n' : '') + content).slice(0, 8000)
    }
  }
  for (const f of doc.querySelectorAll('input,textarea')) {
    if (f.type === 'password') continue
    const v = f.value
    if (typeof v === 'string' && v) parts.push(v)
  }
  return {
    url: location.href,
    title: doc.title || '',
    text: parts.join('\n'),
    main,
    // true in Chrome's viewer and in viewers that sit on top of it, like Scholar's
    pdf: doc.contentType === 'application/pdf',
    bodyLength,
  }
}

function forget(id, why) {
  S.cache.delete(id)
  S.failed.set(id, why)
  dbDel(id)
}

// XHR because fetch refuses file:// URLs.
function download(url) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('GET', url)
    xhr.responseType = 'arraybuffer'
    xhr.withCredentials = true
    xhr.onload = () => (xhr.status < 400 ? resolve(xhr) : reject(new Error(xhr.status)))
    xhr.onerror = () => reject(new Error('network'))
    xhr.send()
  })
}

let pdfjs

// Loaded on first use. Every PDF shares one worker instead of starting its own.
function loadPdfjs() {
  if (!pdfjs) {
    pdfjs = import('./vendor/pdfjs/pdf.min.mjs').then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('vendor/pdfjs/pdf.worker.min.mjs')
      return { lib, worker: new lib.PDFWorker({ verbosity: lib.VerbosityLevel.ERRORS }) }
    })
  }
  return pdfjs
}

async function parsePdf(buffer) {
  const { lib, worker } = await loadPdfjs()
  const task = lib.getDocument({
    data: new Uint8Array(buffer),
    worker,
    cMapUrl: chrome.runtime.getURL('vendor/pdfjs/cmaps/'),
    cMapPacked: true,
    isEvalSupported: false,
    verbosity: lib.VerbosityLevel.ERRORS,
  })
  try {
    const doc = await task.promise
    const pages = []
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i)
      const { items } = await page.getTextContent()
      pages.push(items.map((x) => (x.str || '') + (x.hasEOL ? ' ' : '')).join(''))
      page.cleanup()
    }
    return squash(pages.join(' ')).trim()
  } finally {
    await task.destroy()
  }
}

function withTitle(t, body) {
  return t.title ? t.title + '\n' + body : body
}

function isAsleep(t) {
  return t.discarded || t.status === 'unloaded'
}

function decode(xhr) {
  const head = new TextDecoder('latin1').decode(xhr.response.slice(0, 2048))
  const re = /charset=["']?([\w-]+)/i
  const m = re.exec(xhr.getResponseHeader('content-type') || '') || re.exec(head)
  try {
    return new TextDecoder(m ? m[1] : 'utf-8').decode(xhr.response)
  } catch (e) {
    return new TextDecoder().decode(xhr.response)
  }
}

// Repairs what turning a page into text leaves behind that hides words from
// search, as osiris does: accents stored as separate characters are joined to
// their letter (NFC), a ligature inside a word is spelled out, as pdf.js often
// leaves "ﬁnd", and a soft hyphen, zero-width space, word joiner or byte-order
// mark between two letters is removed. That last one only applies to scripts
// that put spaces between words, since in Thai or Japanese a zero-width space
// marks where a word ends. Each has one right answer, so nothing else changes.
const SPACED =
  'A-Za-z\\xaa\\xb5\\xba\\xc0-\\xd6\\xd8-\\xf6\\xf8-\\u02af\\u0370-\\u0373\\u0376\\u0377\\u037b-\\u037d\\u0386\\u0388-\\u03ff\\u0400-\\u0481\\u048a-\\u052f\\u1e00-\\u1fff'
const INSIDE_WORD = new RegExp(`(?<=[${SPACED}])[\\u00ad\\u200b\\u2060\\ufeff]+(?=[${SPACED}])`, 'g')
const LIGATURE = /(?<=\p{L})[\ufb00-\ufb06]|[\ufb00-\ufb06](?=\p{L})/gu
const LIGATURES = { '\ufb00': 'ff', '\ufb01': 'fi', '\ufb02': 'fl', '\ufb03': 'ffi', '\ufb04': 'ffl', '\ufb05': 'st', '\ufb06': 'st' }
const NEEDS_REPAIR = /[\u00ad\u200b\u2060\ufeff\ufb00-\ufb06]/

function repair(s) {
  if (!s) return s
  s = s.normalize('NFC')
  if (!NEEDS_REPAIR.test(s)) return s
  return s.replace(LIGATURE, (c) => LIGATURES[c]).replace(INSIDE_WORD, '')
}

// The length of the title line a record's text starts with: the title the page
// had when it was read. Search skips it and searches the tab's current title
// instead, so a title is neither counted twice nor found after it changes.
// Grouping still reads the whole text.
function headOf(text, title) {
  if (!title) return 0
  if (text.startsWith(title + '\n')) return title.length + 1
  return text === title ? title.length : 0
}

// main: the page's own content for grouping, or '' to group on the whole text
// title: the title the text starts with, if any
function saveTab(t, text, main = '', title = t.title) {
  // the domain may have been excluded while the tab was being read
  if (isExcluded(t.url)) return
  text = repair(text)
  title = repair(title || '')
  const rec = {
    tabId: t.id,
    windowId: t.windowId,
    index: t.index || 0,
    title: t.title || '',
    url: t.url || '',
    fav: t.favIconUrl || '',
    ...hostsOf(t.url),
    text,
    head: headOf(text, title),
    main: repair(main),
    hits: 0,
  }
  S.cache.set(t.id, rec)
  S.failed.delete(t.id)
  if (!t.incognito) dbPut(rec)
}

// A suspended tab has no page to inject into, so download its URL instead. This
// does not wake it. Pages built by JavaScript come back as an empty shell.
async function readAsleep(t) {
  let xhr
  try {
    xhr = await download(t.url)
  } catch (e) {
    forget(t.id, NOT_LOADED)
    return
  }
  const type = xhr.getResponseHeader('content-type') || ''
  const magic = new TextDecoder('latin1').decode(xhr.response.slice(0, 5))
  if (type.includes('application/pdf') || magic === '%PDF-') {
    try {
      const body = await parsePdf(xhr.response)
      if (body) saveTab(t, withTitle(t, body))
      else forget(t.id, 'No text found')
    } catch (e) {
      forget(t.id, 'PDF could not be read')
    }
    return
  }
  const redirected = hostsOf(xhr.responseURL).hostname !== hostsOf(t.url).hostname
  if (redirected || (type && !/html|xml|text/i.test(type))) {
    forget(t.id, NOT_LOADED)
    return
  }
  const v = extract(new DOMParser().parseFromString(decode(xhr), 'text/html'))
  if (v.bodyLength < MIN_DOWNLOADED_TEXT) forget(t.id, NOT_LOADED)
  else saveTab(t, v.text, v.main, v.title)
}

async function readTab(t) {
  if (t.id == null || !canInject(t.url)) return
  if (isExcluded(t.url)) {
    S.cache.delete(t.id)
    S.failed.delete(t.id)
    dbDel(t.id)
    return
  }
  if (isAsleep(t)) {
    if (!S.cache.has(t.id)) await readAsleep(t)
    return
  }
  try {
    // Readability, which extract() uses to find the page's own content, goes
    // into the page's own frame only. A page that refuses it is read without it.
    await chrome.scripting
      .executeScript({ target: { tabId: t.id }, files: ['vendor/readability/Readability.js'] })
      .catch(() => {})
    const res = await chrome.scripting.executeScript({
      target: { tabId: t.id, allFrames: true },
      func: extract,
    })
    // the page itself first, so the text starts with its title
    res.sort((a, b) => (a.frameId !== 0) - (b.frameId !== 0))
    const top = res[0] && res[0].frameId === 0 && res[0].result
    let pdfFailed = false
    const mains = []
    const parts = await Promise.all(
      res.map(async (r) => {
        const v = r && r.result
        if (!v || !v.pdf) {
          if (v && v.main) mains.push(v.main)
          return v && v.text
        }
        try {
          const body = await parsePdf((await download(v.url)).response)
          return body && withTitle(t, body)
        } catch (e) {
          pdfFailed = true
        }
      })
    )
    const text = parts.filter(Boolean).join('\n')
    if (!text) {
      forget(t.id, pdfFailed ? 'PDF could not be read' : 'No text found')
      return
    }
    // a pdf's text starts with the tab's title (withTitle), a page's with its own
    saveTab(t, text, mains.join('\n').slice(0, 8000), top ? (top.pdf ? t.title : top.title) : '')
  } catch (e) {
    forget(t.id, 'Could not be read')
  }
}

// Loads the saved index and returns the tabs it does not cover.
async function restore(targets) {
  let saved = []
  try {
    saved = await dbAll()
  } catch (e) {}
  const live = new Map(targets.map((t) => [t.id, t]))
  for (const rec of saved) {
    const t = live.get(rec.tabId)
    if (!t || t.url !== rec.url) {
      dbDel(rec.tabId)
      continue
    }
    // a tab that finished loading while this ran has fresher text already
    if (S.cache.has(t.id)) continue
    S.cache.set(t.id, {
      ...rec,
      // records saved before head existed start with the title saved with them
      head: rec.head != null ? rec.head : headOf(rec.text, rec.title || ''),
      windowId: t.windowId,
      index: t.index || 0,
      title: t.title || '',
      fav: t.favIconUrl || '',
    })
  }
  return targets.filter((t) => !S.cache.has(t.id))
}

// Reading a page is work for the computer, most of it in the page's own process,
// so tabs are read from a queue, READ_SLOTS at a time, and not all together as
// they finish loading. After each read its slot rests for as long as the read
// took, up to READ_REST_MAX, so reading takes about one processor core at most.
// On a busy computer each read takes longer, and the rests grow with it. A tab
// that takes longer than READ_GIVE_UP_MS stops holding up the others, and its
// text is still saved if its read ends later.
const READ_SLOTS = 2
const READ_REST_MAX = 1000
const READ_GIVE_UP_MS = 10000
const R = { queue: new Map(), busy: 0 } // queue: tabId -> { done, resolve }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Resolves once the tab has been read. A tab that is queued again before its
// turn is read once, as it is by then.
function queueRead(id) {
  let e = R.queue.get(id)
  if (!e) {
    e = {}
    e.done = new Promise((r) => (e.resolve = r))
    R.queue.set(id, e)
  }
  pump()
  return e.done
}

function pump() {
  while (R.busy < READ_SLOTS && R.queue.size) {
    const [id, e] = R.queue.entries().next().value
    R.queue.delete(id)
    R.busy++
    readInSlot(id, e)
  }
}

async function readInSlot(id, e) {
  const start = performance.now()
  // the tab as it is now, as it may have changed or closed while it waited
  const read = chrome.tabs
    .get(id)
    .then(readTab)
    .catch(() => {})
    .then(() => {
      e.resolve()
      refresh()
    })
  await Promise.race([read, sleep(READ_GIVE_UP_MS)])
  await sleep(Math.min(performance.now() - start, READ_REST_MAX))
  R.busy--
  pump()
}

function refresh() {
  if (S.refreshT) return
  S.refreshT = setTimeout(() => {
    S.refreshT = 0
    if (S.indexing) paintStatus('Indexing ' + S.done + '/' + S.total)
    else paintSummary()
    paintDomains()
    if (S.query) runSearch()
    if (typeof scheduleCats === 'function') scheduleCats()
  }, REFRESH_MS)
}

async function indexAll(full) {
  if (S.indexing) return
  S.indexing = true
  const run = ++S.run
  const tabs = (await chrome.tabs.query({})).filter((t) => t.id != null)
  S.tabs = new Map(tabs.map((t) => [t.id, t]))
  // restore() drops the saved records of tabs left out here
  const targets = tabs.filter((t) => canInject(t.url) && !isExcluded(t.url))
  if (full) {
    // a suspended tab cannot be read again, so its text is kept
    const asleep = new Set(targets.filter(isAsleep).map((t) => t.id))
    for (const id of S.cache.keys()) if (!asleep.has(id)) S.cache.delete(id)
    S.failed.clear()
  }
  const todo = full ? targets.filter((t) => !S.cache.has(t.id)) : await restore(targets)
  if (run !== S.run) return
  S.done = 0
  S.total = todo.length
  paintStatus('Indexing 0/' + todo.length)
  paintDomains()
  if (S.query) runSearch()
  scheduleCats()
  await Promise.all(
    todo.map(async (t) => {
      await queueRead(t.id)
      if (run !== S.run) return
      S.done++
      refresh()
    })
  )
  if (run !== S.run) return
  S.indexing = false
  await paintSummary()
  paintDomains()
  if (S.query) runSearch()
  scheduleCats()
}

function buildRe(q, m) {
  let src = m.re ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (m.ww) src = '\\b(?:' + src + ')\\b'
  return new RegExp(src, m.cs ? 'g' : 'gi')
}

function runSearch() {
  // the page text is in NFC, so accents typed as separate characters match too
  const q = S.query.normalize('NFC')
  const min = S.mode.re ? 1 : 2
  if (q.length < min) {
    S.groups = []
    paint()
    paintCount('')
    return
  }
  let re
  try {
    re = buildRe(q, S.mode)
  } catch (e) {
    S.groups = []
    S.flat = []
    S.rows = []
    S.sel = -1
    RESULTS.textContent = ''
    RESULTS.append(el('div', 'empty', 'Invalid regular expression.'))
    paintCount('Invalid pattern')
    return
  }
  const groups = []
  const domain = S.domain
  // Every open tab's current title is searched as part of its text, so a tab
  // whose page could not be read is still found by its title.
  for (const t of S.tabs.values()) {
    if (groups.length >= MAX_GROUPS) break
    if (ownPage(t) || isExcluded(t.url)) continue
    if (domain && !domMatch(hostsOf(t.url || ''), domain)) continue
    const rec = S.cache.get(t.id) || { tabId: t.id, windowId: t.windowId, index: t.index, text: '', head: 0 }
    const title = repair(t.title || '')
    const titleHits = []
    let m
    re.lastIndex = 0
    while ((m = re.exec(title))) {
      if (m[0].length) titleHits.push({ i: m.index, len: m[0].length })
      else re.lastIndex++
    }
    // the text starts after the title it was read with
    re.lastIndex = rec.head || 0
    const hits = []
    let total = titleHits.length
    while ((m = re.exec(rec.text))) {
      total++
      if (hits.length < PER_TAB) hits.push({ i: m.index, len: m[0].length })
      if (m[0].length === 0) re.lastIndex++
      if (total >= 5000) break
    }
    rec.hits = total
    if (total) groups.push({ rec, tab: t, title, titleHits, hits, total })
  }
  groups.sort((a, b) => b.total - a.total || a.tab.windowId - b.tab.windowId || a.tab.index - b.tab.index)
  S.groups = groups
  paint()
}

// from: where the searched text starts, so a snippet does not show the title
// the page was read with
function snippet(text, i, len, from = 0) {
  const a = text.slice(Math.max(from, i - PAD), i)
  let mid = text.slice(i, i + len)
  const c = text.slice(i + len, i + len + PAD)
  let clipped = false
  if (mid.length > 160) {
    mid = mid.slice(0, 160)
    clipped = true
  }
  const lead = i - PAD > from ? '…' : ''
  const tail = i + len + PAD < text.length ? '…' : ''
  return (
    lead +
    esc(squash(a).trimStart()) +
    '<mark>' +
    esc(squash(mid)) +
    (clipped ? '…' : '') +
    '</mark>' +
    esc(squash(c).trimEnd()) +
    tail
  )
}

// A tab's title with the matches in it highlighted.
function markTitle(title, hits) {
  let out = ''
  let at = 0
  for (const h of hits) {
    out += esc(title.slice(at, h.i)) + '<mark>' + esc(title.slice(h.i, h.i + h.len)) + '</mark>'
    at = h.i + h.len
  }
  return out + esc(title.slice(at))
}

// The domains of the indexed tabs, offered under the domain filter box in a
// list exactly as wide as the box (a <datalist> popup's width can't be set).
const D = { all: [], items: [], active: -1, picking: false }

function paintDomains() {
  const count = new Map()
  for (const r of S.cache.values()) if (r.hostname) count.set(r.hostname, (count.get(r.hostname) || 0) + 1)
  D.all = [...count].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  if (!DOMLIST.hidden) showDomains()
}

function showDomains() {
  const f = normDomain(DOMAIN.value)
  D.items = D.all.filter(([h]) => !f || h.includes(f))
  if (!D.items.length) return hideDomains()
  D.active = Math.min(D.active, D.items.length - 1)
  DOMLIST.textContent = ''
  D.items.forEach(([h, n], i) => {
    const li = el('li', i === D.active ? 'active' : '')
    li.id = 'dom-' + i
    li.setAttribute('role', 'option')
    li.setAttribute('aria-selected', String(i === D.active))
    li.append(el('span', 'h', h), el('span', 'n', n + (n === 1 ? ' tab' : ' tabs')))
    // keeps the focus in the box, so the list does not close before the click
    li.addEventListener('mousedown', (e) => e.preventDefault())
    li.addEventListener('click', () => pickDomain(h))
    DOMLIST.append(li)
  })
  DOMLIST.hidden = false
  DOMAIN.setAttribute('aria-expanded', 'true')
  if (D.active >= 0) {
    DOMAIN.setAttribute('aria-activedescendant', 'dom-' + D.active)
    $('#dom-' + D.active).scrollIntoView({ block: 'nearest' })
  } else DOMAIN.removeAttribute('aria-activedescendant')
}

function hideDomains() {
  DOMLIST.hidden = true
  D.active = -1
  DOMAIN.setAttribute('aria-expanded', 'false')
  DOMAIN.removeAttribute('aria-activedescendant')
}

function pickDomain(h) {
  DOMAIN.value = h
  hideDomains()
  D.picking = true
  DOMAIN.dispatchEvent(new Event('input'))
  D.picking = false
}

DOMAIN.addEventListener('focus', showDomains)
DOMAIN.addEventListener('blur', hideDomains)
DOMAIN.addEventListener('keydown', (e) => {
  const open = !DOMLIST.hidden
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault()
    if (!open) return showDomains()
    const n = D.items.length
    D.active = e.key === 'ArrowDown' ? (D.active + 1) % n : (D.active <= 0 ? n : D.active) - 1
    showDomains()
  } else if (e.key === 'Enter' && open && D.active >= 0) {
    e.preventDefault()
    pickDomain(D.items[D.active][0])
  } else if (e.key === 'Escape' && open) {
    // closes the list without clearing the box, as a search box would
    e.preventDefault()
    hideDomains()
  }
})

function paint() {
  // A repaint of the same search keeps the selected result and the scroll position.
  const what = JSON.stringify([S.query, S.domain, S.mode])
  const same = what === S.painted
  S.painted = what
  const top = RESULTS.scrollTop
  const keep = same ? selKey(S.flat[S.sel]) : ''
  RESULTS.textContent = ''
  S.flat = []
  S.rows = []
  S.sel = -1
  const groups = S.groups
  if (!S.query || S.query.length < (S.mode.re ? 1 : 2)) {
    RESULTS.append(el('div', 'empty', 'Type to search the text of every open tab.'))
    return
  }
  if (!groups.length) {
    if (S.domain) {
      const inScope = [...S.cache.values()].filter((r) => domMatch(r, S.domain)).length
      RESULTS.append(
        el(
          'div',
          'empty',
          inScope
            ? 'No matches in ' + inScope + ' tabs on ' + S.domain + '.'
            : 'No open tab matches ' + S.domain + '.'
        )
      )
    } else {
      RESULTS.append(el('div', 'empty', 'No matches in ' + S.cache.size + ' indexed tabs.'))
    }
    paintCount('0 matches')
    return
  }
  const frag = document.createDocumentFragment()
  let shown = 0
  for (const g of groups) {
    const sec = el('section', 'group')
    const head = el('div', 'tabhead')
    head.append(favicon(g.tab.favIconUrl))
    const title = el('span', 'title')
    if (g.titleHits.length) title.innerHTML = markTitle(g.title, g.titleHits)
    else title.textContent = g.title || g.tab.url || ''
    title.title = g.tab.url || ''
    head.append(title, el('span', 'badge', String(g.total)))
    head.addEventListener('click', () => focusTab(g.rec))
    sec.append(head)
    // a match in the title makes the heading a result the arrow keys reach
    if (g.titleHits.length) {
      S.flat.push({ rec: g.rec, hit: { title: true } })
      S.rows.push(head)
      shown += g.titleHits.length
    }
    for (const h of g.hits) {
      const row = el('div', 'hit')
      row.innerHTML = snippet(g.rec.text, h.i, h.len, g.rec.head || 0)
      const idx = S.flat.length
      S.flat.push({ rec: g.rec, hit: h })
      S.rows.push(row)
      row.addEventListener('click', () => {
        S.sel = idx
        select()
        jump(idx)
      })
      sec.append(row)
      shown++
    }
    const more = g.total - g.hits.length - g.titleHits.length
    if (more > 0) sec.append(el('div', 'more', '+' + more + ' more in this tab'))
    frag.append(sec)
  }
  RESULTS.append(frag)
  if (keep) {
    S.sel = S.flat.findIndex((e) => selKey(e) === keep)
    if (S.sel >= 0) S.rows[S.sel].classList.add('sel')
  }
  RESULTS.scrollTop = same ? top : 0
  paintCount(
    shown +
      ' matches in ' +
      groups.length +
      ' tabs' +
      (S.domain ? ' on ' + S.domain : '') +
      (groups.length >= MAX_GROUPS ? ' (capped)' : '')
  )
}

function focusTab(rec) {
  chrome.windows.update(rec.windowId, { focused: true }).catch(() => {})
  chrome.tabs.update(rec.tabId, { active: true }).catch(() => {})
}

/* Runs in the page: reveal the match using the browser's own find. */
function findText(cands, cs) {
  try {
    if (typeof window.find !== 'function') return false
    for (const t of cands) {
      if (t && window.find(t, cs, false, true, false, false)) return true
    }
  } catch (e) {}
  return false
}

function candidates(rec, hit) {
  const raw = rec.text.slice(hit.i, hit.i + Math.min(hit.len || 0, 200)).trim()
  const out = []
  if (raw && raw.length <= 120) out.push(raw)
  const toks = raw
    .split(/\s+/)
    .filter((t) => t.length >= 3)
    .sort((a, b) => b.length - a.length)
  for (const t of toks) if (!out.includes(t)) out.push(t)
  if (!out.length) out.push(S.query)
  return out.slice(0, 4)
}

async function jump(idx) {
  const e = S.flat[idx]
  if (!e) return
  focusTab(e.rec)
  // the browser's find cannot reach the title
  if (e.hit.title) return
  const args = [candidates(e.rec, e.hit), S.mode.cs]
  let ok = false
  try {
    const r = await chrome.scripting.executeScript({
      target: { tabId: e.rec.tabId },
      func: findText,
      args,
    })
    ok = r.some((x) => x && x.result)
  } catch (err) {}
  if (ok) return
  try {
    await chrome.scripting.executeScript({
      target: { tabId: e.rec.tabId, allFrames: true },
      func: findText,
      args,
    })
  } catch (err) {}
}

function select() {
  for (let i = 0; i < S.rows.length; i++) S.rows[i].classList.toggle('sel', i === S.sel)
  if (S.sel >= 0) S.rows[S.sel].scrollIntoView({ block: 'nearest' })
  saveUi()
}

Q.addEventListener('input', () => {
  saveUi()
  clearTimeout(Q._t)
  const go = () => {
    S.query = Q.value
    runSearch()
  }
  if (!Q.value) go()
  else Q._t = setTimeout(go, 120)
})

DOMAIN.addEventListener('input', () => {
  if (!D.picking && document.activeElement === DOMAIN) {
    D.active = -1
    showDomains()
  }
  saveUi()
  clearTimeout(DOMAIN._t)
  const go = () => {
    S.domain = normDomain(DOMAIN.value)
    runSearch()
    if (S.view !== 'search') paintCats()
  }
  if (!DOMAIN.value) go()
  else DOMAIN._t = setTimeout(go, 120)
})

for (const [key, id] of [
  ['cs', '#cs'],
  ['ww', '#ww'],
  ['re', '#re'],
]) {
  const btn = $(id)
  btn.addEventListener('click', () => {
    S.mode[key] = !S.mode[key]
    btn.classList.toggle('on', S.mode[key])
    saveUi()
    runSearch()
  })
}

$('#refresh').addEventListener('click', () => {
  S.run++
  S.indexing = false
  indexAll(true)
})

// --- Excluded domains ---
// One list for every window's panel, kept in chrome.storage.local. Unlike the
// index, nothing clears it at a browser start or an extension reload. Every
// change goes through storage, and each panel, this one included, applies it
// in setExcluded() when storage says it changed.

const EXBTN = $('#exclude')
const EXBOX = $('#exbox')
const EXADD = $('#exadd')
const EXLIST = $('#exlist')

function saveExcluded(list) {
  chrome.storage.local.set({ excluded: list }).catch(() => {})
}

function paintExcluded() {
  const n = S.excluded.length
  EXBTN.title = n ? 'Excluded domains (' + n + ')' : 'Excluded domains'
  EXLIST.textContent = ''
  if (!n) EXLIST.append(el('li', 'none', 'No domains are excluded.'))
  for (const f of S.excluded) {
    const li = el('li')
    const rm = el('button', '', 'Remove')
    rm.type = 'button'
    rm.title = 'Read tabs on ' + f + ' again'
    rm.addEventListener('click', () => saveExcluded(S.excluded.filter((x) => x !== f)))
    li.append(el('span', 'h', f), rm)
    EXLIST.append(li)
  }
}

function setExcluded(list) {
  const before = S.excluded
  S.excluded = Array.isArray(list) ? list.filter((f) => typeof f === 'string' && f) : []
  paintExcluded()
  for (const [id, rec] of S.cache) {
    if (!isExcluded(rec.url)) continue
    S.cache.delete(id)
    dbDel(id)
  }
  if (before.some((f) => !S.excluded.includes(f))) {
    // tabs on a domain taken off the list are read now
    S.run++
    S.indexing = false
    indexAll()
  } else {
    refresh()
  }
}

function addExcluded() {
  const f = normDomain(EXADD.value)
  if (!f || /\s/.test(f)) return
  EXADD.value = ''
  if (!S.excluded.includes(f)) saveExcluded([...S.excluded, f].sort())
}

function showExBox(open) {
  EXBOX.hidden = !open
  EXBTN.setAttribute('aria-expanded', String(open))
  if (open) EXADD.focus()
}

EXBTN.addEventListener('click', () => {
  showExBox(EXBOX.hidden)
  if (EXBOX.hidden) focusView()
})
$('#exaddbtn').addEventListener('click', addExcluded)
EXADD.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault()
    addExcluded()
  }
})
EXBOX.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return
  e.preventDefault()
  showExBox(false)
  EXBTN.focus()
})

for (const view of VIEWS) {
  $('#v-' + view).addEventListener('click', () => {
    if (S.view === view) return
    // Live, Windows and Subjects share the list, which starts at the top for each
    if (S.view !== 'search' && view !== 'search') CATS.scrollTop = 0
    S.view = view
    saveUi()
    showView()
  })
}

// Page Down and Page Up scroll the list even while the cursor is in a box.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'PageDown' && e.key !== 'PageUp') return
  const list = S.view === 'search' ? RESULTS : CATS
  if (list.contains(e.target)) return // the list scrolls itself
  e.preventDefault()
  list.scrollBy({ top: (e.key === 'PageDown' ? 1 : -1) * Math.max(40, list.clientHeight - 40) })
})

// Esc first closes the domain list or the excluded domains box, if one is open,
// then clears the search box, and then closes the panel. The panel page opened
// as an ordinary tab is left open.
let inTab = false
chrome.tabs
  .getCurrent()
  .then((t) => (inTab = !!t))
  .catch(() => {})
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.defaultPrevented) return
  if (S.view === 'search' && Q.value) {
    e.preventDefault()
    Q.value = ''
    Q.dispatchEvent(new Event('input'))
    Q.focus()
    return
  }
  if (inTab) return
  e.preventDefault()
  window.close()
})

document.addEventListener('keydown', (e) => {
  if (S.view !== 'search') return
  if (e.target === DOMAIN || e.target.closest('#status, #bad, #exbox')) return
  if (e.key === 'Enter' && S.flat.length) {
    e.preventDefault()
    jump(S.sel >= 0 ? S.sel : 0)
    return
  }
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
  if (!S.flat.length) return
  e.preventDefault()
  if (e.key === 'ArrowDown') S.sel = Math.min(S.flat.length - 1, S.sel + 1)
  else S.sel = Math.max(0, S.sel - 1)
  select()
})

// Only a change still waiting to be saved is saved on closing. Saving the whole
// state would clear the search in the panels of other windows, as a panel
// always opens with an empty search box.
addEventListener('pagehide', () => {
  if (saveT) saveUi(true)
})

// A change made in the panel of another window shows up here too.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.excluded) setExcluded(changes.excluded.newValue)
  const ui = area === 'local' && changes.ui && changes.ui.newValue
  if (!ui || ui.from === ME) return
  const view = S.view
  const domain = S.domain
  applyUi(ui)
  if (S.view !== view) showView()
  else if (S.domain !== domain && S.view !== 'search') paintCats()
  if (!S.indexing) paintSummary()
  runSearch()
})

chrome.tabs.onCreated.addListener((tab) => {
  if (tab.id != null) S.tabs.set(tab.id, tab)
})

chrome.tabs.onUpdated.addListener((id, info, tab) => {
  S.tabs.set(id, tab)
  if (info.url) {
    S.cache.delete(id)
    S.failed.delete(id)
  }
  // titles are searched, and many pages set theirs after they finish loading
  if (info.title !== undefined && S.query) refresh()
  if (info.status === 'complete') queueRead(id)
})

// The window and position of a tab, which order results that tie.
const retab = (id) =>
  chrome.tabs
    .get(id)
    .then((t) => S.tabs.has(id) && S.tabs.set(id, t))
    .catch(() => {})
chrome.tabs.onMoved.addListener(retab)
chrome.tabs.onAttached.addListener(retab)

chrome.tabs.onRemoved.addListener((id) => {
  S.tabs.delete(id)
  S.cache.delete(id)
  S.failed.delete(id)
  refresh()
})

// Chrome gives a tab a new id when it suspends it.
chrome.tabs.onReplaced.addListener((added, removed) => {
  S.tabs.delete(removed)
  chrome.tabs
    .get(added)
    .then((t) => {
      S.tabs.set(added, t)
      refresh()
    })
    .catch(() => {})
  const rec = S.cache.get(removed)
  if (rec) {
    S.cache.delete(removed)
    rec.tabId = added
    S.cache.set(added, rec)
  }
  if (S.failed.has(removed)) {
    S.failed.set(added, S.failed.get(removed))
    S.failed.delete(removed)
  }
  refresh()
})

;(async function init() {
  // categories.js runs after this file, and a storage reply can arrive before it does
  if (document.readyState === 'loading') {
    await new Promise((r) => document.addEventListener('DOMContentLoaded', r, { once: true }))
  }
  try {
    // "mode" is where versions before the saved panel state kept the options
    const { ui, mode, excluded } = await chrome.storage.local.get(['ui', 'mode', 'excluded'])
    // set straight, not through setExcluded(), as nothing is indexed yet
    if (Array.isArray(excluded)) S.excluded = excluded.filter((f) => typeof f === 'string' && f)
    applyUi(ui || { mode })
  } catch (e) {}
  // A panel always opens on Search with an empty search box, ready for typing.
  // The options, the domain filter and the lists that were open are kept.
  Q.value = ''
  S.query = ''
  S.view = 'search'
  paintExcluded()
  // Chrome 148 and later let a side panel take the focus when it opens, so
  // the search box is ready for typing at once
  window.focus()
  showView(false)
  paint()
  await indexAll()
})()
