#!/usr/bin/env node
/**
 * weave-embed/test/embed-regression.mjs — weave-embed 无头浏览器回归
 *
 * 覆盖（与 DEEPSEEK-HANDOFF.md §2 P2-3(a) 对齐）：
 *   A. 阻塞激活态（t=500）：390x800 / 800x760 / 1440x880 / 932x353
 *      - 文档无横向溢出、阻塞条右缘不超出容器、可见文本最小字号 >= 10
 *   B. 临界宽度：1101x720 / 1140x720 / 1180x700
 *      - 无横向溢出；.feed-filters 溢出时必须是 overflow-x:auto 滚动容器（P2-4 现状）
 *   C. 8 / 11 / 13 个智能体（含谱系）折叠与展开
 *      - <=8 全员可见；>8 收起 idle 分支并可展开；展开前后均无节点碰撞
 *   D. 所有场景：.node-btn 两两不重叠、可见文本无 <10px、无横向溢出
 *   E. 直播末尾真实进度（P1-3）：4 任务混合状态 / 历史回看 / 0 任务进行中与完结 / 静态零回归
 *   F. 主代理显示名收敛与旁注首条防微裁（P2-6）
 *
 * 用法（仓库根目录）：
 *   node weave-embed/test/embed-regression.mjs            # 默认：仅失败时打印明细
 *   node weave-embed/test/embed-regression.mjs --verbose  # 打印每条断言
 *   node weave-embed/test/embed-regression.mjs --json     # stdout 输出 JSON 结果
 *
 * 依赖：Node >= 21（内置 WebSocket）、本机 Chrome/Edge、已执行
 *       node weave-embed/build.mjs 生成 weave-embed/dist/preview.html。
 * 不依赖 npm 包；本文件随仓库纳入版本控制（受控路径 weave-embed/test/）。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const PREVIEW = path.join(ROOT, 'weave-embed', 'dist', 'preview.html')
const VERBOSE = process.argv.includes('--verbose')
const JSON_OUT = process.argv.includes('--json')

const BROWSER_CANDIDATES = [
  process.env.WEAVE_BROWSER,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean)

function findBrowser() {
  for (const candidate of BROWSER_CANDIDATES) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error('未找到 Chrome/Edge，可用 WEAVE_BROWSER 环境变量指定可执行文件路径')
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms) })
}

async function waitFor(label, fn, timeoutMs, intervalMs) {
  const started = Date.now()
  const limit = timeoutMs || 15000
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() - started > limit) throw new Error('等待超时：' + label)
    await sleep(intervalMs || 150)
  }
}

/* ---------------------------------------------------------------- CDP 客户端 */
class CDP {
  constructor(wsUrl) {
    const self = this
    this.nextId = 1
    this.pending = new Map()
    this.socket = new WebSocket(wsUrl)
    this.ready = new Promise(function (resolve, reject) {
      self.socket.onopen = function () { resolve() }
      self.socket.onerror = function () { reject(new Error('CDP WebSocket 连接失败')) }
    })
    this.socket.onmessage = function (event) {
      let msg = null
      try { msg = JSON.parse(String(event.data)) } catch (error) { return }
      if (msg === null || msg.id === undefined) return
      const pending = self.pending.get(msg.id)
      if (pending === undefined) return
      self.pending.delete(msg.id)
      if (msg.error) pending.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
      else pending.resolve(msg.result || {})
    }
  }
  close() {
    try { this.socket.close() } catch (error) { /* ignore */ }
  }
}

CDP.prototype.send = async function (method, params) {
  await this.ready
  const id = this.nextId++
  const pending = this.pending
  const socket = this.socket
  return new Promise(function (resolve, reject) {
    pending.set(id, { resolve: resolve, reject: reject })
    socket.send(JSON.stringify({ id: id, method: method, params: params || {} }))
  })
}

/* ---------------------------------------------------------------- 页面内函数 */
function pagePrepare() {
  const frame = document.querySelector('iframe')
  if (frame === null) return { ok: false, reason: 'preview 页缺少 iframe' }
  const html = frame.getAttribute('srcdoc') || ''
  if (html === '') return { ok: false, reason: 'iframe 缺少 srcdoc（请先执行 node weave-embed/build.mjs）' }
  const pause = document.querySelector('button[data-act="pause"]')
  if (pause !== null) pause.click()
  frame.removeAttribute('sandbox')
  frame.removeAttribute('srcdoc')
  frame.setAttribute('srcdoc', html)
  document.body.innerHTML = ''
  document.body.style.margin = '0'
  document.body.style.overflow = 'hidden'
  frame.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;border:0'
  document.body.appendChild(frame)
  return { ok: true, htmlLength: html.length }
}

function postInit(options) {
  const frame = document.querySelector('iframe')
  const data = window.snapshot(options.t)
  if (typeof options.mutation === 'string' && options.mutation !== '') {
    /* eslint-disable no-new-func */
    const mutate = new Function('base', options.mutation)
    mutate(data)
  }
  frame.contentWindow.postMessage({ type: 'weave:init', data: data, theme: options.theme, live: true }, '*')
  frame.contentWindow.postMessage({ type: 'weave:theme', theme: options.theme }, '*')
  return { agents: Array.isArray(data.agents) ? data.agents.length : 0 }
}

function measure() {
  const frame = document.querySelector('iframe')
  const doc = frame.contentDocument
  const win = frame.contentWindow
  const styleOf = function (el) { return win.getComputedStyle(el) }
  const visible = function (el) {
    const rect = el.getBoundingClientRect()
    const style = styleOf(el)
    return rect.width > 1 && rect.height > 1 && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0.01
  }
  const smallFonts = []
  let minFont = null
  const all = doc.querySelectorAll('body *')
  for (let i = 0; i < all.length; i++) {
    const el = all[i]
    const text = String(el.textContent || '').trim()
    if (text === '') continue
    let hasChildText = false
    for (let c = 0; c < el.children.length; c++) {
      if (String(el.children[c].textContent || '').trim() !== '') { hasChildText = true; break }
    }
    if (hasChildText) continue
    if (!visible(el)) continue
    const fontSize = parseFloat(styleOf(el).fontSize)
    if (!Number.isFinite(fontSize)) continue
    if (minFont === null || fontSize < minFont) minFont = fontSize
    if (fontSize < 10) {
      smallFonts.push({ fontSize: fontSize, cls: String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className), text: text.slice(0, 24) })
    }
  }
  const buttons = doc.querySelectorAll('.node-btn')
  const rects = []
  for (let i = 0; i < buttons.length; i++) {
    const rect = buttons[i].getBoundingClientRect()
    rects.push([rect.x, rect.y, rect.width, rect.height])
  }
  const overlaps = []
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i]
      const b = rects[j]
      const ox = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0])
      const oy = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1])
      if (ox > 1 && oy > 1) overlaps.push([Math.round(ox), Math.round(oy)])
    }
  }
  const band = doc.querySelector('.wc-blocker-band')
  const wrap = doc.querySelector('.wc-blocker-wrap')
  const bandRect = band === null ? null : band.getBoundingClientRect()
  const wrapRect = wrap === null ? null : wrap.getBoundingClientRect()
  const filters = doc.querySelector('.feed-filters')
  const chips = doc.querySelectorAll('.filter-chip')
  const lastChip = chips.length === 0 ? null : chips[chips.length - 1].getBoundingClientRect()
  const toggles = doc.querySelectorAll('.node-toggle')
  let visibleToggles = 0
  for (let i = 0; i < toggles.length; i++) {
    if (toggles[i].hidden === false && visible(toggles[i])) visibleToggles++
  }
  return {
    viewportW: win.innerWidth,
    viewportH: win.innerHeight,
    scrollWidth: doc.documentElement.scrollWidth,
    overflowX: doc.documentElement.scrollWidth > win.innerWidth + 1,
    theme: doc.documentElement.getAttribute('data-theme'),
    nodes: doc.querySelectorAll('.node').length,
    treeHidden: doc.querySelectorAll('.node.is-tree-hidden').length,
    visibleToggles: visibleToggles,
    btnCount: rects.length,
    btnOverlaps: overlaps.length,
    overlapSample: overlaps.slice(0, 3),
    minFont: minFont,
    smallFonts: smallFonts.slice(0, 5),
    bandClippedOk: bandRect !== null && wrapRect !== null ? bandRect.right <= wrapRect.right + 1 : null,
    bandRight: bandRect === null ? null : Math.round(bandRect.right),
    wrapRight: wrapRect === null ? null : Math.round(wrapRect.right),
    feedFilters: filters === null ? null : {
      overflowX: styleOf(filters).overflowX,
      scrollWidth: filters.scrollWidth,
      clientWidth: filters.clientWidth,
      lastChipRight: lastChip === null ? null : Math.round(lastChip.right),
      maskImage: String(styleOf(filters).getPropertyValue('mask-image') || styleOf(filters).getPropertyValue('-webkit-mask-image') || ''),
      className: String(filters.className || ''),
    },
    stageHeight: doc.querySelector('.stage') === null ? null : Math.round(doc.querySelector('.stage').getBoundingClientRect().height),
    orbit: (function () {
      const orbit = doc.querySelector('.orbits')
      if (orbit === null || styleOf(orbit).display === 'none') return null
      const rect = orbit.getBoundingClientRect()
      const lead = doc.querySelector('.node[data-agent="atlas"] .node-btn')
      const leadRect = lead === null ? null : lead.getBoundingClientRect()
      return {
        cx: Math.round(rect.x + rect.width / 2),
        cy: Math.round(rect.y + rect.height / 2),
        leadCx: leadRect === null ? null : Math.round(leadRect.x + leadRect.width / 2),
        leadCy: leadRect === null ? null : Math.round(leadRect.y + leadRect.height / 2),
      }
    })(),
  }
}

function scrollFiltersToEnd() {
  const doc = document.querySelector('iframe').contentDocument
  const box = doc.querySelector('.feed-filters')
  if (box === null) return null
  box.scrollLeft = box.scrollWidth
  box.dispatchEvent(new Event('scroll'))
  return { max: box.scrollWidth - box.clientWidth }
}

function resetFilterScroll() {
  const doc = document.querySelector('iframe').contentDocument
  const box = doc.querySelector('.feed-filters')
  if (box === null) return null
  box.scrollLeft = 0
  box.dispatchEvent(new Event('scroll'))
  return { scrollLeft: box.scrollLeft }
}

function filterHintState() {
  const doc = document.querySelector('iframe').contentDocument
  const box = doc.querySelector('.feed-filters')
  if (box === null) return null
  const style = getComputedStyle(box)
  return {
    className: String(box.className || ''),
    maskImage: String(style.getPropertyValue('mask-image') || style.getPropertyValue('-webkit-mask-image') || ''),
  }
}

function seekIframe(seconds) {
  const frame = document.querySelector('iframe')
  if (frame === null || frame.contentWindow === null) return false
  const live = frame.contentWindow.WeaveLive
  if (live === undefined || live === null || typeof live.seek !== 'function') return false
  live.seek(seconds)
  return true
}

/* P1-3 / P2-6 指标与几何：进度文本、紧凑条完成数、旁注首条裁切、档案头主代理名折行。 */
function measureDetail() {
  const frame = document.querySelector('iframe')
  const doc = frame.contentDocument
  const win = frame.contentWindow
  const styleOf = function (el) { return win.getComputedStyle(el) }
  const textOf = function (el) { return el === null ? null : String(el.textContent || '').replace(/\s+/g, ' ').trim() }
  const metrics = {
    goalPct: textOf(doc.querySelector('#goalPct')),
    statDone: textOf(doc.querySelector('#statDone')),
    taskCount: textOf(doc.querySelector('#taskCount')),
    wcStat: textOf(doc.querySelector('#wcStat')),
  }
  const ring = doc.querySelector('#goalRing')
  metrics.ringClass = ring === null ? null : String(ring.getAttribute('class') || '')
  const box = doc.querySelector('.feed-scroll')
  const firstItem = doc.querySelector('.feed-item')
  let feed = null
  if (box !== null) {
    const padTop = parseFloat(styleOf(box).paddingTop) || 0
    box.scrollTop = 0
    const boxRect = box.getBoundingClientRect()
    const itemRect = firstItem === null ? null : firstItem.getBoundingClientRect()
    const timeEl = firstItem === null ? null : firstItem.querySelector('.feed-time')
    const timeRect = timeEl === null ? null : timeEl.getBoundingClientRect()
    feed = {
      padTop: padTop,
      boxTop: boxRect.top,
      firstTop: itemRect === null ? null : itemRect.top,
      timeTop: timeRect === null ? null : timeRect.top,
      firstDelta: itemRect === null ? null : itemRect.top - boxRect.top,
      timeDelta: timeRect === null ? null : timeRect.top - boxRect.top,
      count: doc.querySelectorAll('.feed-item').length,
    }
  }
  const nameEl = doc.querySelector('.insp-name')
  let inspector = null
  if (nameEl !== null) {
    const rect = nameEl.getBoundingClientRect()
    const style = styleOf(nameEl)
    const fontSize = parseFloat(style.fontSize) || 16
    let lineHeight = parseFloat(style.lineHeight)
    if (!Number.isFinite(lineHeight) || lineHeight <= 0) lineHeight = fontSize * 1.2
    inspector = {
      text: textOf(nameEl),
      height: rect.height,
      lineHeight: lineHeight,
      lines: Math.max(1, Math.round(rect.height / lineHeight)),
    }
  }
  return { metrics: metrics, feed: feed, inspector: inspector }
}

function expandToggles() {
  const doc = document.querySelector('iframe').contentDocument
  const toggles = doc.querySelectorAll('.node-toggle')
  let clicked = 0
  for (let i = 0; i < toggles.length; i++) {
    const toggle = toggles[i]
    if (toggle.hidden !== false) continue
    if (toggle.getAttribute('aria-expanded') === 'true') continue
    toggle.click()
    clicked++
  }
  return clicked
}

/* ---------------------------------------------------------------- 断言与场景 */
const checks = []
function record(name, ok, detail) {
  checks.push({ name: name, ok: ok === true, detail: detail || '' })
  if (JSON_OUT) return
  if (!ok || VERBOSE) {
    const mark = ok ? '[PASS] ' : '[FAIL] '
    console.log(mark + name + (detail ? ' — ' + detail : ''))
  }
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', { expression: expression, returnByValue: true, awaitPromise: true })
  if (result.exceptionDetails) {
    const exception = result.exceptionDetails.exception
    throw new Error('页面执行异常：' + String(exception && exception.description ? exception.description : result.exceptionDetails.text))
  }
  return result.result ? result.result.value : undefined
}

function callPage(fn, arg) {
  if (arg === undefined) return '(' + fn.toString() + ')()'
  return '(' + fn.toString() + ')(' + JSON.stringify(arg) + ')'
}

async function setViewport(cdp, width, height) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: width, height: height, deviceScaleFactor: 1, mobile: false })
  await sleep(120)
}

async function runScenario(cdp, spec) {
  await setViewport(cdp, spec.w, spec.h)
  try { await evaluate(cdp, callPage(resetFilterScroll)) } catch (error) { /* 首轮尚无 iframe 时忽略 */ }
  await evaluate(cdp, callPage(postInit, spec.init))
  await sleep(spec.wait || 520)
  return evaluate(cdp, callPage(measure))
}

function iframeReady() {
  const frame = document.querySelector('iframe')
  try {
    return !!(frame && frame.contentDocument && frame.contentDocument.querySelector('.stage'))
  } catch (error) {
    return false
  }
}

/* 折叠/展开状态保存在运行时闭包里：每个场景前重建 iframe，避免上一轮展开状态串场。 */
async function resetPage(cdp) {
  const prepared = await evaluate(cdp, callPage(pagePrepare))
  if (prepared === null || prepared.ok !== true) throw new Error('页面重建失败：' + JSON.stringify(prepared))
  await waitFor('iframe 运行时就绪（重建）', async function () {
    try { return await evaluate(cdp, callPage(iframeReady)) } catch (error) { return false }
  }, 20000, 150)
}

const THEMES = { light: 'light', dark: 'dark' }

function assertCommon(label, m, expect) {
  record(label + ' 无横向溢出', m.overflowX === false, 'scrollWidth=' + m.scrollWidth + ' viewport=' + m.viewportW)
  record(label + ' 节点按钮零重叠', m.btnOverlaps === 0, JSON.stringify(m.overlapSample))
  record(label + ' 可见文本 >= 10px', m.smallFonts.length === 0, 'min=' + m.minFont + ' ' + JSON.stringify(m.smallFonts))
  if (expect && typeof expect.nodes === 'number') record(label + ' 节点数=' + expect.nodes, m.nodes === expect.nodes, 'actual=' + m.nodes)
  if (expect && expect.blockerActive) record(label + ' 阻塞条不越界', m.bandClippedOk === true, 'band=' + m.bandRight + ' wrap=' + m.wrapRight)
  if (expect && expect.theme) record(label + ' 主题=' + expect.theme, m.theme === expect.theme, 'actual=' + m.theme)
}

async function main() {
  if (!existsSync(PREVIEW)) {
    throw new Error('缺少 ' + PREVIEW + '，请先执行 node weave-embed/build.mjs')
  }
  const browser = await launchBrowser()
  const cdp = browser.cdp
  try {
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await waitFor('preview 页就绪', async function () {
      try {
        const state = await evaluate(cdp, '(function () { return { snapshot: typeof window.snapshot, iframe: document.querySelector("iframe") !== null } })()')
        return state !== null && state.snapshot === 'function' && state.iframe === true
      } catch (error) { return false }
    }, 20000, 200)
    const prepared = await evaluate(cdp, callPage(pagePrepare))
    if (prepared === null || prepared.ok !== true) throw new Error('页面准备失败：' + JSON.stringify(prepared))
    await waitFor('iframe 运行时就绪', async function () {
      try { return await evaluate(cdp, callPage(iframeReady)) } catch (error) { return false }
    }, 20000, 200)

    /* --- A. 阻塞激活态：四个视口 ------------------------------------------- */
    const activeViewports = [
      { w: 390, h: 800, theme: 'light' },
      { w: 800, h: 760, theme: 'light' },
      { w: 1440, h: 880, theme: 'light' },
      { w: 932, h: 353, theme: 'dark' },
    ]
    for (const viewport of activeViewports) {
      const label = 'A/' + viewport.w + 'x' + viewport.h + '@blocker-active'
      const m = await runScenario(cdp, { w: viewport.w, h: viewport.h, init: { t: 500, theme: viewport.theme, mutation: '' } })
      assertCommon(label, m, { nodes: 5, blockerActive: true, theme: THEMES[viewport.theme] })
      if (viewport.w === 1440 && m.orbit !== null) {
        const orbit = m.orbit
        const dx = Math.abs(orbit.cx - orbit.leadCx)
        const dy = Math.abs(orbit.cy - orbit.leadCy)
        record(label + ' 轨道环与主代理节点同心', dx <= 2 && dy <= 2, 'orbit=(' + orbit.cx + ',' + orbit.cy + ') lead=(' + orbit.leadCx + ',' + orbit.leadCy + ')')
      }
    }

    /* --- B. 临界宽度：1101 / 1140 / 1180 ----------------------------------- */
    const criticalViewports = [
      { w: 1101, h: 720 },
      { w: 1140, h: 720 },
      { w: 1180, h: 700 },
    ]
    for (const viewport of criticalViewports) {
      const label = 'B/' + viewport.w + 'x' + viewport.h
      const m = await runScenario(cdp, { w: viewport.w, h: viewport.h, init: { t: 500, theme: 'light', mutation: '' } })
      assertCommon(label, m, { nodes: 5, blockerActive: true, theme: 'light' })
      const filters = m.feedFilters
      const overflowed = filters !== null && filters.scrollWidth > filters.clientWidth + 1
      record(label + ' .feed-filters 溢出时为横向滚动容器（P2-4 现状）', overflowed === false || filters.overflowX === 'auto', JSON.stringify(filters))
      const hasMask = filters !== null && String(filters.maskImage) !== '' && String(filters.maskImage) !== 'none'
      record(label + ' .feed-filters 溢出时有右缘渐隐提示', overflowed === false || hasMask, 'mask=' + (filters === null ? 'null' : filters.maskImage))
      await evaluate(cdp, callPage(scrollFiltersToEnd))
      await sleep(150)
      const hint = await evaluate(cdp, callPage(filterHintState))
      record(label + ' 滚到末尾后取消渐隐', hint !== null && String(hint.className).indexOf('is-scroll-end') >= 0 && (String(hint.maskImage) === 'none' || String(hint.maskImage) === ''), JSON.stringify(hint))
      await evaluate(cdp, callPage(resetFilterScroll))
      await sleep(120)
    }

    /* --- C. 8 / 11 / 13 个智能体折叠与展开 --------------------------------- */
    const lineageMutation = function (count) {
      return [
        "base.agents.forEach(function (a) { if (a.id !== 'atlas') a.parent = 'atlas'; });",
        "var extraNames = ['nova', 'orion', 'vega', 'lyra', 'mira', 'pavo', 'rigel', 'sigma', 'tauri', 'ursa'];",
        'var extraCount = ' + count + ' - base.agents.length;',
        'for (var i = 0; i < extraCount; i++) {',
        '  var clone = Object.assign({}, base.agents[1]);',
        "  clone.id = extraNames[i]; clone.name = extraNames[i].toUpperCase();",
        "  clone.parent = i < 3 ? 'atlas' : extraNames[i - 3];",
        '  clone.running = (i === 0 || i === 4);',
        '  base.agents.push(clone);',
        '}',
        'base.blocker = null;',
      ].join('\n')
    }
    const agentScenarios = [
      { count: 8, expectHidden: false },
      { count: 11, expectHidden: true },
      { count: 13, expectHidden: true },
    ]
    for (const scenario of agentScenarios) {
      const label = 'C/' + scenario.count + 'agents@1440x880'
      await resetPage(cdp)
      const m = await runScenario(cdp, {
        w: 1440,
        h: 880,
        wait: 560,
        init: { t: 900, theme: 'light', mutation: lineageMutation(scenario.count) },
      })
      assertCommon(label, m, { nodes: scenario.count, theme: 'light' })
      if (scenario.expectHidden) {
        record(label + ' 大团队收起 idle 分支', m.treeHidden > 0, 'hidden=' + m.treeHidden)
        record(label + ' 收起态提供展开 toggle', m.visibleToggles >= 1, 'toggles=' + m.visibleToggles)
        const before = m
        for (let round = 0; round < 4; round++) {
          const clicked = await evaluate(cdp, callPage(expandToggles))
          await sleep(320)
          if (clicked === 0) break
        }
        const expanded = await evaluate(cdp, callPage(measure))
        record(label + ' 展开后隐藏节点减少', expanded.treeHidden < before.treeHidden, 'before=' + before.treeHidden + ' after=' + expanded.treeHidden)
        record(label + ' 展开后节点按钮零重叠', expanded.btnOverlaps === 0, JSON.stringify(expanded.overlapSample))
        record(label + ' 展开后无横向溢出', expanded.overflowX === false, 'scrollWidth=' + expanded.scrollWidth)
      } else {
        record(label + ' 小团队（<=8）全员可见', m.treeHidden === 0 && m.nodes === scenario.count, 'hidden=' + m.treeHidden + ' nodes=' + m.nodes)
      }
    }

    /* 13 人 + 极矮视口的单行布局（收起态） */
    await resetPage(cdp)
    const shortLabel = 'C/13agents@932x353'
    const shortState = await runScenario(cdp, {
      w: 932,
      h: 353,
      wait: 560,
      init: { t: 900, theme: 'dark', mutation: lineageMutation(13) },
    })
    assertCommon(shortLabel, shortState, { blockerActive: false, theme: 'dark' })
    record(shortLabel + ' 收起后仍有可见节点', shortState.nodes - shortState.treeHidden > 0, 'visible=' + (shortState.nodes - shortState.treeHidden))
    record(shortLabel + ' 极矮视口同样收起 idle 分支', shortState.treeHidden > 0, 'hidden=' + shortState.treeHidden)
    record(shortLabel + ' 收起态不允许出现横向溢出', shortState.overflowX === false, 'scrollWidth=' + shortState.scrollWidth)

    /* 13 人 + 极矮视口的展开态：单行排布下同样不允许重叠 / 溢出 */
    for (let round = 0; round < 6; round++) {
      const clicked = await evaluate(cdp, callPage(expandToggles))
      await sleep(320)
      if (clicked === 0) break
    }
    const shortExpanded = await evaluate(cdp, callPage(measure))
    record(shortLabel + ' 展开后隐藏节点归零', shortExpanded.treeHidden === 0, 'hidden=' + shortExpanded.treeHidden)
    record(shortLabel + ' 展开后节点按钮零重叠', shortExpanded.btnOverlaps === 0, JSON.stringify(shortExpanded.overlapSample))
    record(shortLabel + ' 展开后无横向溢出', shortExpanded.overflowX === false, 'scrollWidth=' + shortExpanded.scrollWidth)
    record(shortLabel + ' 展开后可见文本 >= 10px', shortExpanded.smallFonts.length === 0, 'min=' + shortExpanded.minFont)
    /* --- E. 直播末尾真实进度与任务状态（P1-3） ---------------------------- */
    const liveTaskMutation = [
      "base.meta.live = true;",
      "base.meta.running = true;",
      "base.agents[0].name = '主代理';",
      "base.agents[0].title = '支付网关幂等层重构，消除重复扣款与并发重试覆盖';",
      "base.blocker = { from: 400, to: 650, title: '任务阻塞', detail: '等待依赖：T2', agent: 'forge', agents: ['forge'] };",
      "base.tasks = [",
      "  { id: 'T1', title: '事故取证', owner: 'scout', start: 20, end: 150, deps: [], status: 'completed', ready: true },",
      "  { id: 'T2', title: '幂等实现', owner: 'forge', start: 150, end: 300, deps: ['T1'], status: 'in_progress', ready: true },",
      "  { id: 'T3', title: '安全评审', owner: 'lens', start: 300, end: 400, deps: ['T2'], status: 'pending', ready: true },",
      "  { id: 'T4', title: '竞态修复', owner: 'forge', start: 400, end: 500, deps: ['T3'], status: 'pending', ready: false },",
      "];",
    ].join("\n")
    await resetPage(cdp)
    const liveLabel = 'E/live-edge-4tasks@1440x880'
    await runScenario(cdp, { w: 1440, h: 880, wait: 660, init: { t: 700, theme: 'light', mutation: liveTaskMutation } })
    const liveDetail = await evaluate(cdp, callPage(measureDetail))
    record(liveLabel + ' 真实状态加权进度=38%', liveDetail.metrics.goalPct === '38%', 'goalPct=' + liveDetail.metrics.goalPct)
    record(liveLabel + ' 完成事项=1/4', liveDetail.metrics.statDone === '1/4' && liveDetail.metrics.taskCount === '1/4', 'statDone=' + liveDetail.metrics.statDone + ' taskCount=' + liveDetail.metrics.taskCount)
    record(liveLabel + ' 紧凑条完成数=1/4', liveDetail.metrics.wcStat === '1 / 4 完成', 'wcStat=' + liveDetail.metrics.wcStat)

    /* F. 主代理显示名收敛与旁注首条防微裁（P2-6） */
    record('F/主代理显示名收敛', liveDetail.inspector !== null && String(liveDetail.inspector.text).indexOf('主代理') === 0, JSON.stringify(liveDetail.inspector))
    record('F/档案头主代理名不折行', liveDetail.inspector !== null && liveDetail.inspector.lines === 1, JSON.stringify(liveDetail.inspector))
    record('F/旁注首条上方留白 >= 8px', liveDetail.feed !== null && liveDetail.feed.padTop >= 8, 'padTop=' + (liveDetail.feed === null ? null : liveDetail.feed.padTop))
    record('F/首条可见 .feed-item 顶边不高于滚动容器', liveDetail.feed !== null && liveDetail.feed.firstDelta !== null && liveDetail.feed.firstDelta >= -0.5, JSON.stringify(liveDetail.feed))

    /* 历史回看：未完成任务越过条形终点也不判成 done */
    await evaluate(cdp, callPage(seekIframe, 320))
    await sleep(360)
    const historyDetail = await evaluate(cdp, callPage(measureDetail))
    record('E/history@320 未完成任务不判 done', historyDetail.metrics.taskCount === '1/4' && historyDetail.metrics.statDone === '1/4', 'taskCount=' + historyDetail.metrics.taskCount + ' statDone=' + historyDetail.metrics.statDone)
    record('E/history@320 进度按时间插值=63%', historyDetail.metrics.goalPct === '63%', 'goalPct=' + historyDetail.metrics.goalPct)

    /* 0 任务 + 直播仍在进行：显示「进行中」而不是 0% */
    const zeroRunningMutation = "base.meta.live = true; base.meta.running = true; base.tasks = []; base.blocker = null;"
    await runScenario(cdp, { w: 1440, h: 880, wait: 660, init: { t: 700, theme: 'light', mutation: zeroRunningMutation } })
    const zeroRunning = await evaluate(cdp, callPage(measureDetail))
    record('E/0任务直播进行中显示「进行中」', zeroRunning.metrics.goalPct === '进行中', 'goalPct=' + zeroRunning.metrics.goalPct)
    record('E/0任务直播进行中进度环为半环呼吸态', String(zeroRunning.metrics.ringClass).indexOf('is-indeterminate') >= 0, 'class=' + zeroRunning.metrics.ringClass)

    /* 0 任务 + 直播已完结：显示 100% */
    const zeroDoneMutation = "base.meta.live = true; base.meta.running = false; base.tasks = []; base.blocker = null;"
    await runScenario(cdp, { w: 1440, h: 880, wait: 660, init: { t: 700, theme: 'light', mutation: zeroDoneMutation } })
    const zeroDone = await evaluate(cdp, callPage(measureDetail))
    record('E/0任务已完结显示 100%', zeroDone.metrics.goalPct === '100%', 'goalPct=' + zeroDone.metrics.goalPct)
    record('E/0任务已完结完成数 0/0', zeroDone.metrics.taskCount === '0/0' && zeroDone.metrics.statDone === '0/0', 'taskCount=' + zeroDone.metrics.taskCount + ' statDone=' + zeroDone.metrics.statDone)

    /* 静态演示数据（无 meta.live）：保持原有时间百分比，零回归 */
    await runScenario(cdp, { w: 1440, h: 880, wait: 560, init: { t: 500, theme: 'light', mutation: '' } })
    const staticDetail = await evaluate(cdp, callPage(measureDetail))
    record('E/静态演示数据进度仍为时间百分比', /^\d+%$/.test(String(staticDetail.metrics.goalPct)), 'goalPct=' + staticDetail.metrics.goalPct)
    record('E/静态演示数据无「进行中」态', String(staticDetail.metrics.goalPct).indexOf('进行中') < 0, 'goalPct=' + staticDetail.metrics.goalPct)

  } finally {
    cdp.close()
    stopBrowser(browser)
  }

  const failed = checks.filter(function (item) { return item.ok === false })
  if (JSON_OUT) {
    process.stdout.write(JSON.stringify({ passed: checks.length - failed.length, failed: failed.length, checks: checks }, null, 2) + '\n')
  } else {
    console.log('')
    console.log('[embed-regression] ' + (checks.length - failed.length) + '/' + checks.length + ' 通过' + (failed.length === 0 ? ' · 全部通过' : ' · 失败 ' + failed.length))
    if (failed.length > 0) {
      for (const item of failed) console.log('  FAIL ' + item.name + (item.detail ? ' — ' + item.detail : ''))
      process.exitCode = 1
    }
  }
}

function stopBrowser(browser) {
  try { browser.proc.kill() } catch (error) { /* ignore */ }
  if (process.platform === 'win32' && browser.proc.pid) {
    try { spawnSync('taskkill', ['/pid', String(browser.proc.pid), '/T', '/F'], { stdio: 'ignore' }) } catch (error) { /* ignore */ }
  }
  try { rmSync(browser.profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 }) } catch (error) { /* ignore */ }
}

async function launchBrowser() {
  const executable = findBrowser()
  const profile = mkdtempSync(path.join(tmpdir(), 'weave-regress-'))
  const pageUrl = pathToFileURL(PREVIEW).href
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--mute-audio',
    '--hide-scrollbars',
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    '--user-data-dir=' + profile,
    '--window-size=1440,880',
    pageUrl,
  ]
  const proc = spawn(executable, args, { stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  proc.stderr.on('data', function (chunk) { stderr += String(chunk) })
  const activePortFile = path.join(profile, 'DevToolsActivePort')
  const port = await waitFor('DevTools 调试端口', function () {
    if (!existsSync(activePortFile)) return null
    const text = readFileSync(activePortFile, 'utf8')
    const firstLine = text.split(/\r?\n/)[0]
    const value = Number(firstLine)
    return Number.isFinite(value) && value > 0 ? value : null
  }, 25000, 200)
  const base = 'http://127.0.0.1:' + port
  const target = await waitFor('预览页 target', async function () {
    try {
      const response = await fetch(base + '/json/list')
      const list = await response.json()
      for (const entry of list) {
        if (entry.type !== 'page') continue
        if (typeof entry.webSocketDebuggerUrl !== 'string') continue
        if (String(entry.url).indexOf('preview.html') >= 0 || String(entry.url).indexOf('file:') === 0) return entry
      }
      return null
    } catch (error) { return null }
  }, 20000, 250)
  return { proc: proc, profile: profile, cdp: new CDP(target.webSocketDebuggerUrl), stderr: function () { return stderr } }
}

main().catch(function (error) {
  console.error('[embed-regression] 运行失败：' + String(error && error.message ? error.message : error))
  process.exitCode = 1
})
