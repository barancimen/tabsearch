// End to end test of how the panel opens, always on Search with an empty
// search box, and of searching each tab's current title as part of its text.
//
//   node test/panel.e2e.mjs
import { chromium } from 'playwright'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const filler = 'filler about nothing in particular '.repeat(10)
const PAGES = {
  // "report" is once in the title and once in the body
  '/plain': `<!doctype html><title>Plain Report</title><body><p>This report says little. ${filler}</p></body>`,
  // the title changes after the page has been read, as on many sites built by JavaScript
  '/late': `<!doctype html><title>Loading</title><body><p>late body text ${filler}</p>
    <script>addEventListener('load', () => setTimeout(() => (document.title = 'Zebracrossing Guide'), 1500))</script></body>`,
  '/secret': `<!doctype html><title>Secretword Page</title><body><p>secret body ${filler}</p></body>`,
}

const server = http.createServer((req, res) => {
  const body = PAGES[new URL(req.url, 'http://x').pathname]
  res.writeHead(body ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' })
  res.end(body || 'not found')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const url = (host, p) => `http://${host}:${port}${p}`

let checks = 0
let fails = 0
function ok(c, label, extra) {
  checks++
  if (!c) {
    fails++
    console.log('FAIL ' + label + (extra ? ' :: ' + extra : ''))
  }
}

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-panel-'))
const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium',
  headless: true,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-sandbox', '--disable-dev-shm-usage'],
})
const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent('serviceworker', { timeout: 20000 }))
const PANEL = `chrome-extension://${new URL(sw.url()).host}/sidepanel.html`

const open = async (host, p) => {
  const pg = await ctx.newPage()
  await pg.goto(url(host, p), { waitUntil: 'load' })
  return pg
}
const ready = (pg) =>
  pg.waitForFunction(() => /tabs indexed/.test(document.querySelector('#status').textContent), null, {
    timeout: 30000,
    polling: 100,
  })
const panel = await ctx.newPage()
await panel.goto(PANEL)
await panel.evaluate(() => chrome.storage.local.set({ excluded: ['localhost'] }))
await panel.reload()
await ready(panel)

// opened after the panel, so each page is read as soon as it loads
await open('127.0.0.1', '/plain')
const late = await open('127.0.0.1', '/late')
await open('localhost', '/secret')
await panel.evaluate(() => chrome.tabs.create({ url: 'chrome://version', active: false }))
await panel.waitForFunction(() => [...S.cache.values()].some((r) => r.url.endsWith('/late')), null, { timeout: 15000, polling: 100 })
const readEarly = await panel.evaluate(() => [...S.cache.values()].find((r) => r.url.endsWith('/late')).text.startsWith('Loading\n'))
ok(readEarly, 'the late page was read before its title changed')
await late.waitForFunction(() => document.title === 'Zebracrossing Guide')

const search = async (q) => {
  await panel.bringToFront()
  await panel.fill('#q', '')
  await panel.fill('#q', q)
  await panel.waitForTimeout(600)
  return {
    count: await panel.textContent('#count'),
    titles: await panel.$$eval('#results .tabhead .title', (n) => n.map((x) => x.textContent)),
    marked: await panel.$$eval('#results .tabhead .title mark', (n) => n.map((x) => x.textContent)),
    rows: await panel.$$eval('#results .hit', (n) => n.length),
  }
}

// --- titles ----------------------------------------------------------------
let s = await search('report')
ok(s.count === '2 matches in 1 tabs', 'a word in the title and once in the body counts twice', s.count)
ok(JSON.stringify(s.marked) === '["Report"]', 'the match in the title is highlighted', JSON.stringify(s.marked))
ok(s.rows === 1, 'the body match gets a snippet and the title match does not', String(s.rows))

s = await search('zebracrossing')
ok(s.count === '1 matches in 1 tabs', 'a title set after the page was read is found', s.count)
ok(JSON.stringify(s.titles) === '["Zebracrossing Guide"]', 'the result shows the current title', JSON.stringify(s.titles))
s = await search('loading')
ok(s.count === '0 matches', 'the title the page was read with is no longer found', s.count)

const versionTitle = await panel.evaluate(async () => (await chrome.tabs.query({})).find((t) => t.url.startsWith('chrome://version')).title)
s = await search(versionTitle.toLowerCase())
ok(s.count === '1 matches in 1 tabs', 'a page Chrome does not let the extension read is found by its title', versionTitle + ' :: ' + s.count)
s = await search('secretword')
ok(s.count === '0 matches', 'a tab on an excluded domain is not found by its title', s.count)
s = await search('tab text search')
ok(s.count === '0 matches', "the extension's own page is not found by its title", s.count)

// the title match is a result the keyboard reaches
s = await search('zebracrossing')
await panel.focus('#q')
await panel.keyboard.press('ArrowDown')
ok((await panel.$$('#results .tabhead.sel')).length === 1, 'Down selects the heading with the title match')
await panel.keyboard.press('Enter')
await panel.waitForTimeout(300)
const lateActive = await panel.evaluate(async () => (await chrome.tabs.query({})).find((t) => t.url.endsWith('/late')).active)
ok(lateActive, 'Enter on a title match switches to the tab')

// a title that changes while its results are shown
await search('zebracrossing')
await late.evaluate(() => (document.title = 'Yakherding Guide'))
await panel.waitForTimeout(800)
ok((await panel.textContent('#count')) === '0 matches', 'results follow a title change', await panel.textContent('#count'))
s = await search('yakherding')
ok(s.count === '1 matches in 1 tabs', 'the new title is found', s.count)

// --- opening the panel -----------------------------------------------------
await search('report')
await panel.click('#cs')
await panel.fill('#dom', '127.0.0.1')
await panel.click('#v-subjects')
await panel.waitForTimeout(500)
await panel.goto('about:blank')
await panel.goto(PANEL)
await ready(panel)
const state = await panel.evaluate(() => ({
  q: document.querySelector('#q').value,
  focus: document.activeElement && document.activeElement.id,
  search: document.querySelector('#v-search').getAttribute('aria-selected'),
  results: !document.querySelector('#results').hidden,
  cs: document.querySelector('#cs').classList.contains('on'),
  dom: document.querySelector('#dom').value,
}))
ok(state.q === '', 'a reopened panel has an empty search box', JSON.stringify(state))
ok(state.focus === 'q', 'a reopened panel puts the cursor in the search box', JSON.stringify(state))
ok(state.search === 'true' && state.results, 'a reopened panel shows Search though Subjects was open', JSON.stringify(state))
ok(state.cs && state.dom === '127.0.0.1', 'a reopened panel keeps the options and the domain filter', JSON.stringify(state))
await panel.click('#cs')
await panel.fill('#dom', '')

// a panel opened or closed in another window leaves this panel's search alone
await search('report')
await panel.waitForTimeout(300)
const other = await ctx.newPage()
await other.goto(PANEL)
await ready(other)
ok((await other.inputValue('#q')) === '', 'a panel opened in another window starts empty')
await panel.waitForTimeout(500)
ok((await panel.inputValue('#q')) === 'report', 'opening another panel keeps the search in this one')
await other.close()
await panel.waitForTimeout(500)
ok((await panel.inputValue('#q')) === 'report', 'closing another panel keeps the search in this one')

await ctx.close()
server.close()
fs.rmSync(profile, { recursive: true, force: true })
console.log(`${checks - fails}/${checks} checks passed`)
process.exit(fails ? 1 : 0)
