// End to end test of Esc in the real side panel, which Playwright does not list
// as a page: the panel is opened with a click in an extension page and driven
// over the DevTools protocol. Esc first clears the search box, then closes the
// panel, and leaves the panel page open when it is an ordinary tab.
//
//   node test/esc.e2e.mjs
import { chromium } from 'playwright'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PAGE = 'sidepanel.html'
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-sp-'))
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-sandbox', '--disable-dev-shm-usage', '--remote-debugging-port=0'] })
const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent('serviceworker'))
const id = new URL(sw.url()).host
const tab = await ctx.newPage()
await tab.goto(`chrome-extension://${id}/${PAGE}`)
await tab.waitForTimeout(800)
const openPanel = async () => {
  await tab.bringToFront()
  await tab.evaluate(() => {
    if (document.querySelector('#zzopen')) return
    const b = document.createElement('button')
    b.id = 'zzopen'
    b.textContent = 'open'
    b.style.cssText = 'position:fixed;bottom:0;right:0;z-index:99999'
    b.onclick = async () => { const w = await chrome.windows.getCurrent(); await chrome.sidePanel.open({ windowId: w.id }) }
    document.body.append(b)
  })
  await tab.click('#zzopen')
  await tab.waitForTimeout(1500)
}
const panelOpen = async () => (await tab.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })).length)) > 0

const port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]
async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl)
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
  let n = 0
  const waiting = new Map()
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id) } }
  const send = (method, params = {}) => new Promise((r) => { const i = ++n; waiting.set(i, r); ws.send(JSON.stringify({ id: i, method, params })) })
  const ev = async (expr) => (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result?.result?.value
  const key = async (k, code, vk) => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk })
  }
  return { send, ev, key, ws }
}
async function findPanel() {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  for (const t of list.filter((t) => t.url.includes(PAGE))) {
    const c = await cdp(t.webSocketDebuggerUrl)
    if ((await c.ev('chrome.tabs.getCurrent().then((t) => !!t)')) === false) return { c, type: t.type }
    c.ws.close()
  }
  return null
}
const esc = (c) => c.key('Escape', 'Escape', 27)
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
let fails = 0
let checks = 0
const ok = (cond, label, extra = '') => {
  checks++
  if (!cond) {
    fails++
    console.log('FAIL ' + label + (extra ? ' :: ' + extra : ''))
  }
}

await openPanel()
ok(await panelOpen(), 'the side panel opened')
let p = await findPanel()
ok(!!p, 'found the side panel target', p && p.type)
if (p) {
  const { c } = p
  await wait(500)
  await c.ev("document.querySelector('#q').focus()")
  await c.send('Input.insertText', { text: 'needle' })
  await wait(400)
  ok((await c.ev("document.querySelector('#q').value")) === 'needle', 'typed into the search box')
  await esc(c); await wait(400)
  ok((await c.ev("document.querySelector('#q').value")) === '', 'the first Esc clears the search box')
  ok(await panelOpen(), 'the first Esc leaves the panel open')
  await c.ev("document.querySelector('#exclude').click()")
  await wait(200)
  await esc(c); await wait(400)
  ok((await c.ev("document.querySelector('#exbox').hidden")) === true, 'Esc closes the excluded domains box')
  ok(await panelOpen(), 'closing the box leaves the panel open')
  await esc(c); await wait(800)
  ok(!(await panelOpen()), 'Esc with an empty search box closes the panel')
}
// the panel page opened as an ordinary tab stays open
await tab.bringToFront()
await tab.evaluate(() => document.activeElement && document.activeElement.blur())
await tab.keyboard.press('Escape')
await tab.keyboard.press('Escape')
await tab.waitForTimeout(400)
ok(!tab.isClosed(), 'Esc does not close the panel page open in a tab')
await ctx.close()
fs.rmSync(profile, { recursive: true, force: true })
console.log(`${checks - fails}/${checks} checks passed`)
process.exit(fails ? 1 : 0)
