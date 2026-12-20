// 侧边栏「添加远程工作区」按钮（与原生「添加工作区」并存）的回归测试。
// 做法沿用 tree-root-label / workspace-globe：从 lib/client.js 抽出真实函数，配极简 DOM / React 桩执行。
// 覆盖：定位原生按钮（图标优先 + aria-label 兜底）、紧挨原生注入、幂等、React 重建后的自愈、
// 语言/窄宽态同步、原生按钮消失时清理；以及 RemoteAddFlow 的 adopt 接线与 openRemoteAddFlow 的生命周期。
import { readFileSync } from 'node:fs'

const SRC = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

function grab(name) {
  const start = SRC.indexOf(name)
  if (start < 0) throw new Error(name + ' not found')
  const declStart = SRC.lastIndexOf('\n', start)
  let i = SRC.indexOf('{', start)
  let depth = 0
  for (; i < SRC.length; i++) {
    if (SRC[i] === '{') depth++
    else if (SRC[i] === '}') { depth--; if (depth === 0) break }
  }
  return SRC.slice(declStart + 1, i + 1)
}
function pick(re) {
  const m = SRC.match(re)
  if (!m) throw new Error('missing ' + re)
  return m[0]
}

// ---------------------------------------------------------------- 极简 DOM 桩
function parseSel(sel) {
  const m = /^([a-zA-Z0-9-]*)(?:\[([a-zA-Z0-9-]+)(?:=\"([^\"]*)\")?\])?$/.exec(sel)
  if (!m || (!m[1] && !m[2])) throw new Error('unsupported selector in stub: ' + sel)
  return { tag: m[1] ? m[1].toUpperCase() : null, attr: m[2] || null, value: m[3] === undefined ? null : m[3] }
}
function matchesSel(el, q) {
  if (!el || el.nodeType !== 1 || (q.tag !== null && el.tagName !== q.tag)) return false
  if (!q.attr) return true
  const v = el.getAttribute(q.attr)
  if (v === null) return false
  return q.value === null ? true : v === q.value
}
class El {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase()
    this.nodeType = 1
    this.isConnected = true
    this.parentNode = null
    this.children = []
    this._attrs = {}
    this.className = ''
    this.type = ''
    this._listeners = {}
  }
  get parentElement() { return this.parentNode }
  get nextSibling() {
    if (!this.parentNode) return null
    const arr = this.parentNode.children
    const i = arr.indexOf(this)
    return i >= 0 && i + 1 < arr.length ? arr[i + 1] : null
  }
  get nextElementSibling() { return this.nextSibling }
  setAttribute(k, v) { this._attrs[k] = String(v); if (k === 'class') this.className = String(v) }
  removeAttribute(k) { delete this._attrs[k]; if (k === 'class') this.className = '' }
  getAttribute(k) { if (k === 'class') return this.className ? this.className : (Object.prototype.hasOwnProperty.call(this._attrs, 'class') ? this._attrs.class : null); return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null }
  appendChild(child) { return this.insertBefore(child, null) }
  insertBefore(child, ref) {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    if (ref === null || ref === undefined) { this.children.push(child); return child }
    const i = this.children.indexOf(ref)
    if (i < 0) throw new Error('ref not child')
    this.children.splice(i, 0, child)
    return child
  }
  removeChild(child) {
    const i = this.children.indexOf(child)
    if (i < 0) throw new Error('child not found')
    this.children.splice(i, 1)
    child.parentNode = null
    return child
  }
  async append() {}
  closest(sel) {
    const q = parseSel(sel)
    let n = this
    while (n) { if (matchesSel(n, q)) return n; n = n.parentNode }
    return null
  }
  querySelectorAll(sel) {
    const q = parseSel(sel)
    const out = []
    const walk = (node) => {
      for (const c of node.children) {
        if (matchesSel(c, q)) out.push(c)
        walk(c)
      }
    }
    walk(this)
    return out
  }
  querySelector(sel) { const list = this.querySelectorAll(sel); return list.length ? list[0] : null }
  addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn) }
  dispatchClick() {
    const ev = { prevented: false, stopped: false, preventDefault() { this.prevented = true }, stopPropagation() { this.stopped = true } }
    for (const fn of this._listeners.click || []) fn(ev)
    return ev
  }
}
function makeDoc() {
  const body = new El('body')
  const doc = {
    body,
    hidden: false,
    createElement(tag) { return new El(tag) },
    createElementNS(ns, tag) { return new El(tag) },
    querySelectorAll(sel) { return body.querySelectorAll(sel) },
    querySelector(sel) { return body.querySelector(sel) },
  }
  return doc
}

// ---------------------------------------------------------------- 抽出真实现
const source = [
  pick(/var REMOTE_ADD_ICON_ID = [^;]+;/),
  pick(/var REMOTE_ADD_FLAG_ATTR = [^;]+;/),
  pick(/var REMOTE_ADD_GLOBE_ICON_ID = [^;]+;/),
  pick(/var NATIVE_ADD_LABELS = \[[\s\S]*?\];/),
  grab('function findNativeAddButton'),
  grab('function remoteAddLabel'),
  grab('function buildRemoteAddButton'),
  grab('function ensureRemoteAddButtonIn'),
  grab('function clearRemoteAddActionMarks'),
  grab('function removeRemoteAddButtonsIn'),
].join('\n')
const i18n = { t: (k) => k === 'flow.addRemoteWs' ? '添加远程工作区' : k }
const api = new Function('i18n', source + '\nreturn { findNativeAddButton, buildRemoteAddButton, ensureRemoteAddButtonIn, removeRemoteAddButtonsIn, REMOTE_ADD_FLAG_ATTR };')(i18n)
const { findNativeAddButton, ensureRemoteAddButtonIn, removeRemoteAddButtonsIn } = api

let pass = 0, fail = 0
const check = (cond, label) => { if (cond) { pass++; console.log('  ✓ ' + label) } else { fail++; console.log('  ✗ FAIL: ' + label) } }

/** 造一棵侧边栏 header：view-options 按钮 + 原生添加工作区按钮（project-add-outline 图标）。 */
function makeHeader(doc, opts = {}) {
  const header = doc.createElement('div')
  doc.body.appendChild(header)
  const viewBtn = doc.createElement('button')
  viewBtn.className = 'iconButton view'
  header.appendChild(viewBtn)
  let native = null
  if (!opts.noNative) {
    native = doc.createElement('button')
    native.className = opts.nativeClass || 'iconButton addHash'
    native.setAttribute('aria-label', opts.nativeLabel || '添加工作区')
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('width', opts.width || '16')
    svg.setAttribute('height', opts.width || '16')
    svg.setAttribute('data-icon', opts.noIcon ? 'dsw-icon-other' : 'dsw-icon-project-add-outline-regular')
    if (opts.svgClass) svg.setAttribute('class', opts.svgClass)
    native.appendChild(svg)
    header.appendChild(native)
  }
  return { header, native, viewBtn }
}

console.log('A · 定位原生按钮')
{
  const doc = makeDoc()
  const { native } = makeHeader(doc)
  check(findNativeAddButton(doc) === native, '按 project-add-outline 图标找到原生按钮')
}
{
  const doc = makeDoc()
  const { native } = makeHeader(doc, { noIcon: true, nativeLabel: 'Add workspace' })
  check(findNativeAddButton(doc) === native, '图标不对时按本地化 aria-label 兜底')
}
{
  const doc = makeDoc()
  makeHeader(doc, { noIcon: true, nativeLabel: 'Something else' })
  check(findNativeAddButton(doc) === null, '都对不上 → null')
}

console.log('B · 紧挨原生按钮注入')
{
  const doc = makeDoc()
  const { header, native } = makeHeader(doc, { svgClass: 'svgCls' })
  let clicks = 0
  const btn = ensureRemoteAddButtonIn(doc, () => { clicks++ })
  check(!!btn && btn.tagName === 'BUTTON', '注入了一个 <button>')
  check(header.children.length === 3 && header.children[1] === native && header.children[2] === btn, '位置：原生按钮右边紧挨着')
  check(btn.getAttribute('data-rssh-remote-add') === '1', '带 data-rssh-remote-add 标记')
  check(header.getAttribute('data-rssh-add-actions') === '1', '给原生 headerActions 容器打上加宽标记（max-width 从 60 放宽到 100）')
  check(btn.className === native.className, '拷贝原生 className（同款 iconButton 样式）')
  check(btn.getAttribute('aria-label') === '添加远程工作区' && btn.getAttribute('title') === '添加远程工作区', 'aria-label / title 走 i18n')
  const svg = btn.querySelector('svg')
  check(!!svg && svg.getAttribute('data-icon') === 'dsw-icon-globe-outline-regular', '图标 = globe-outline')
  check(svg.getAttribute('class') === 'svgCls' && svg.getAttribute('width') === '16', 'svg 尺寸/类跟原生一致')
  check(svg.querySelector('use').getAttribute('href') === '#dsw-icon-globe-outline-regular', '<use> 指向图标精灵 symbol')
  const ev = btn.dispatchClick()
  check(clicks === 1 && ev.prevented && ev.stopped, '点击触发回调并阻止冒泡/默认行为')
}

console.log('C · 幂等与自愈')
{
  const doc = makeDoc()
  const { header, native } = makeHeader(doc)
  const b1 = ensureRemoteAddButtonIn(doc, () => {})
  const b2 = ensureRemoteAddButtonIn(doc, () => {})
  check(b1 === b2 && header.children.length === 3, '重复调用不产生第二颗按钮')
  header.removeChild(b1)
  const b3 = ensureRemoteAddButtonIn(doc, () => {})
  check(b3 !== b1 && native.nextElementSibling === b3, 'React 摘掉后复检重新插回原位')
  // React 重建原生按钮：旧按钮不再紧挨新原生 → 清旧插新
  doc.body.removeChild(header)
  const header2 = doc.createElement('div')
  doc.body.appendChild(header2)
  const native2 = doc.createElement('button')
  native2.className = 'iconButton addHash2'
  native2.setAttribute('aria-label', '添加工作区')
  const s2 = doc.createElementNS('http://www.w3.org/2000/svg', 'svg')
  s2.setAttribute('data-icon', 'dsw-icon-project-add-outline-regular')
  native2.appendChild(s2)
  header2.appendChild(native2)
  const b4 = ensureRemoteAddButtonIn(doc, () => {})
  check(b4.parentNode === header2 && native2.nextElementSibling === b4, '原生按钮重建后跟到新按钮右侧')
  check(doc.querySelectorAll('button[data-rssh-remote-add]').length === 1, '旧按钮被清掉，全局只剩一颗')
}

console.log('D · 语言与窄/宽态同步')
{
  const doc = makeDoc()
  const { native } = makeHeader(doc)
  const btn = ensureRemoteAddButtonIn(doc, () => {})
  i18n.t = (k) => k === 'flow.addRemoteWs' ? 'Add remote workspace' : k
  native.className = 'iconButton addHashNarrow'
  native.querySelector('svg').setAttribute('width', '18')
  native.querySelector('svg').setAttribute('height', '18')
  const again = ensureRemoteAddButtonIn(doc, () => {})
  check(again === btn, '保留同一颗按钮')
  check(btn.getAttribute('aria-label') === 'Add remote workspace', '切语言后 aria-label 同步')
  check(btn.className === 'iconButton addHashNarrow', 'className 跟原生同步')
  check(btn.querySelector('svg').getAttribute('width') === '18' && btn.querySelector('svg').getAttribute('height') === '18', '图标尺寸同步 18')
}

console.log('E · 原生按钮不在时清理')
{
  const doc = makeDoc()
  const { header, native } = makeHeader(doc)
  ensureRemoteAddButtonIn(doc, () => {})
  header.removeChild(native)
  const r = ensureRemoteAddButtonIn(doc, () => {})
  check(r === null && doc.querySelectorAll('button[data-rssh-remote-add]').length === 0, '原生按钮消失 → 按钮不残留')
  check(header.getAttribute('data-rssh-add-actions') === null, '原生按钮消失 → 容器加宽标记也撤掉')
}
{
  const doc = makeDoc()
  makeHeader(doc)
  ensureRemoteAddButtonIn(doc, () => {})
  removeRemoteAddButtonsIn(doc)
  check(doc.querySelectorAll('button[data-rssh-remote-add]').length === 0, 'removeRemoteAddButtonsIn 清干净（卸载清理）')
  check(doc.querySelectorAll('[data-rssh-add-actions]').length === 0, '容器加宽标记也清干净')
}

console.log('F · RemoteAddFlow 接线（adopt → workspaces.create → uiWorkspace.startSession）')
{
  const flowSrc = grab('function RemoteAddFlow')
  function makeReactStub() {
    const states = []
    let idx = 0
    const React = {
      useState(init) {
        const i = idx++
        if (!(i in states)) states[i] = init
        return [states[i], (v) => { states[i] = typeof v === 'function' ? v(states[i]) : v }]
      }
    }
    return { React, states, reset() { idx = 0 } }
  }
  const h = (type, props) => ({ type, props })
  function mount(props) {
    const st = makeReactStub()
    const RemoteWorkspaceFlow = function () {}
    const Modal = function () {}
    const factory = new Function('React', 'useT', 'h', 'Modal', 'RemoteWorkspaceFlow', flowSrc + '\nreturn RemoteAddFlow;')(
      st.React, () => (k) => k, h, Modal, RemoteWorkspaceFlow)
    const el = factory(props)
    return { el, st }
  }
  // 正常路径
  {
    const calls = []
    let closed = 0
    const ctx = {
      get(name) {
        if (name === 'workspaces') return { create(input) { calls.push(['create', input]); return Promise.resolve({ workspaceId: 'ws-1' }) } }
        if (name === 'uiWorkspace') return { startSession(id, opts) { calls.push(['startSession', id, opts]) } }
        return null
      }
    }
    const { el } = mount({ ctx, onClose: () => { closed++ } })
    check(el.type && el.type.name === 'RemoteWorkspaceFlow', '渲染 RemoteWorkspaceFlow')
    check(el.props.open === true && el.props.initialMode === 'remote' && el.props.busy === false, 'open / initialMode=remote / busy=false')
    check(!!el.props.workspaces && typeof el.props.workspaces.create === 'function', '把 host workspaces 服务注入 props')
    await el.props.onPicked('/home/me/proj')
    check(calls[0][0] === 'create' && calls[0][1].path === '/home/me/proj', 'onPicked → workspaces.create({ path })')
    check(calls[1][0] === 'startSession' && calls[1][1] === 'ws-1' && calls[1][2].clearPreviousDraft === false, '接着 startSession(workspaceId, { clearPreviousDraft:false })')
    check(closed === 1, '完成后关闭流程')
  }
  // 宿主服务缺失
  {
    const { el, st } = mount({ ctx: { get() { return null } }, onClose() {} })
    await el.props.onPicked('/x')
    check(st.states[1] === 'flow.errAdopt', 'workspaces 服务不可用 → 报 flow.errAdopt')
  }
  // create 拒绝
  {
    const ctx = { get(name) { return name === 'workspaces' ? { create() { return Promise.reject(new Error('boom')) } } : null } }
    const { el, st } = mount({ ctx, onClose() {} })
    el.props.onPicked('/x')
    await new Promise((r) => setTimeout(r, 0))
    check(st.states[1] === 'boom', 'create 失败 → 错误信息进弹窗')
  }
  // 流程报错（如 createRemoteWorkspace 失败）
  {
    const { el, st } = mount({ ctx: { get() { return null } }, onClose() {} })
    el.props.onError('failed')
    check(st.states[1] === 'failed', 'onError 进错误弹窗')
  }
}

console.log('G · openRemoteAddFlow 单例与卸载清理')
{
  const openSrc = grab('function openRemoteAddFlow') + '\n' + grab('function closeRemoteAddFlow')
  const doc = makeDoc()
  const h = (type, props) => ({ type, props })
  const RemoteAddFlow = function () {}
  let renders = 0, unmounts = 0
  const requireStub = (id) => {
    if (id !== 'react-dom/client') throw new Error('unexpected require ' + id)
    return { createRoot(container) { return { render(el) { renders++; this.el = el }, unmount() { unmounts++ } } } }
  }
  const factory = new Function('require', 'document', 'h', 'RemoteAddFlow',
    'var activeRemoteAddFlow = null;\n' + openSrc + '\nreturn { openRemoteAddFlow, closeRemoteAddFlow, isOpen: function () { return !!activeRemoteAddFlow } };')(
    requireStub, doc, h, RemoteAddFlow)
  const ctx = { tag: 'ctx' }
  factory.openRemoteAddFlow(ctx)
  factory.openRemoteAddFlow(ctx)
  const roots = doc.body.children.filter((c) => c.getAttribute('data-rssh-flow-root') === '1')
  check(roots.length === 1 && renders === 1, '只挂一个 React root（重复点击忽略）')
  check(factory.isOpen() === true, '打开状态被记录')
  factory.closeRemoteAddFlow()
  check(unmounts === 1 && doc.body.children.length === 0 && factory.isOpen() === false, '关闭时 unmount 并移除容器')
  factory.openRemoteAddFlow(ctx)
  check(renders === 2, '关闭后可以再次打开')
  factory.closeRemoteAddFlow()
}

console.log('H · 静态接线')
{
  check(SRC.includes('props.initialMode || "remote"'.replace('"remote"', '"local"')) || /useState\(props\.initialMode \|\| "local"\)/.test(SRC), 'RemoteWorkspaceFlow 支持 initialMode')
  check(SRC.includes('initialMode: "remote"'), 'RemoteAddFlow 以远程 tab 打开')
  check(!SRC.includes('"sidebar.workspaces.directoryFlow"') && !SRC.includes('"conversation.hero.workspace.directoryFlow"'), '不再占用 directoryFlow 槽位（原生选择器不被覆盖）')
  check((SRC.match(/ensureRemoteAddButtonIn\(document, openRemoteFlow\)/g) || []).length >= 3, '注入按钮接入初始 / 定时复检 / 全量扫描')
  check(SRC.includes('removeRemoteAddButtonsIn(document)') && SRC.includes('closeRemoteAddFlow()'), 'effect 清理时摘按钮并关流程')
  check(SRC.includes('[data-rssh-add-actions]:not([class*=\\"headerActionsHidden\\"]){max-width:100px!important}'), 'CSS 放宽容器并尊重搜索展开的折叠态')
}

console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败')
process.exit(fail > 0 ? 1 : 0)
