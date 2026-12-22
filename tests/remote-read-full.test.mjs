// remote_ssh_read_full 的契约测试（语义对齐 dsh-read-full 的 read_full）。
// 纯函数与远端分页编排都从 lib/index.js 里抽出真实现来跑；remoteReadFile 换成桩，
// 只验证 read_full 这一层的语义：单文件、按行拼页、line_numbers 计入页宽、失败返回 ok:false、max_total_bytes。
import { readFileSync } from 'node:fs'

const SRC = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')

let pass = 0, fail = 0
const check = (cond, label) => { if (cond) { pass++; console.log('  ✓ ' + label) } else { fail++; console.log('  ✗ FAIL: ' + label) } }

function grab(marker) {
  const i = SRC.indexOf(marker)
  if (i < 0) throw new Error('missing ' + marker)
  const start = SRC.lastIndexOf('\n', i) + 1
  let depth = 0, k = SRC.indexOf('{', i)
  for (; k < SRC.length; k++) { if (SRC[k] === '{') depth++; else if (SRC[k] === '}') { depth--; if (!depth) break } }
  const end = SRC.indexOf('\n', k)
  return SRC.slice(start, end < 0 ? SRC.length : end)
}

const helpers = [
  grab('function readFullSplitLines'),
  grab('function readFullPaginateLines'),
  grab('function readFullRenderLines'),
  grab('function remoteReadFullSkipReason'),
  grab('async function remoteReadFull'),
  grab('function formatRemoteReadFull'),
].join('\n')

let stub = async () => ({ ok: false, error: 'stub' })
const api = new Function('remoteReadFile', 'sanitizeErrLine', 'MAX_BYTES', 'READ_FULL_PAGE_CHARS_DEFAULT',
  helpers + '\nreturn { readFullSplitLines, readFullPaginateLines, readFullRenderLines, remoteReadFullSkipReason, remoteReadFull, formatRemoteReadFull };')(
  function (...a) { return stub(...a) },
  new Function(grab('function sanitizeErrLine') + '\nreturn sanitizeErrLine;')(),
  4 * 1024 * 1024,
  48000,
)
const { readFullSplitLines, readFullPaginateLines, readFullRenderLines, remoteReadFullSkipReason, remoteReadFull, formatRemoteReadFull } = api

// ---------------------------------------------------------------------------
// A. splitLines
// ---------------------------------------------------------------------------
console.log('A. splitLines')
check(JSON.stringify(readFullSplitLines('')) === '[]', '空文本 → 0 行')
check(JSON.stringify(readFullSplitLines('a\n')) === '["a"]', 'a\\n 是 1 行（末尾换行不额外算一行）')
check(JSON.stringify(readFullSplitLines('a\nb')) === '["a","b"]', 'a\\nb 是 2 行')
check(JSON.stringify(readFullSplitLines('a\r\nb\r\n')) === '["a","b"]', 'CRLF 去掉行尾 CR')

// ---------------------------------------------------------------------------
// B. paginateLines
// ---------------------------------------------------------------------------
console.log('B. paginateLines')
const ten = Array.from({ length: 10 }, () => '0123456789')
const pgs = readFullPaginateLines(ten, 25)
check(pgs.length === 5 && pgs[0].startLine === 1 && pgs[0].endLine === 2, '10 行 × 10 字符、pageChars=25 → 每页 2 行、共 5 页')
check(pgs[1].startLine === 3 && pgs[1].endLine === 4, '第 2 页行号 3-4')
check(readFullPaginateLines([], 25).length === 0, '空行数组 → 0 页')
const longLine = ['x'.repeat(60), 'y']
const pl = readFullPaginateLines(longLine, 25)
check(pl.length === 2 && pl[0].lines.length === 1 && pl[0].endLine === 1, '单行超过 pageChars 独占一页（不硬切）')
const numbered = readFullPaginateLines(ten, 28, true)
check(numbered.length === 5 && numbered[0].lines.length === 2 && numbered[0].startLine === 1 && numbered[0].endLine === 2, 'line_numbers 时 "N: " 前缀计入页宽（28 字符可放 2 行）')
const tight = readFullPaginateLines(ten, 25, true)
check(tight.length === 10 && tight[0].lines.length === 1, '加行号后 25 字符只能放 1 行，不会因前缀溢出')
const p2num = numbered[1]
check(p2num.startLine === 3 && p2num.endLine === 4, '带行号分页的后续页行号仍从 3 开始')

// ---------------------------------------------------------------------------
// C. renderLines
// ---------------------------------------------------------------------------
console.log('C. renderLines')
check(readFullRenderLines(['a', 'b'], 3, false) === 'a\nb', '不加行号：直接拼')
check(readFullRenderLines(['a', 'b'], 3, true) === '3: a\n4: b', '加行号：按全文件行号前缀')

// ---------------------------------------------------------------------------
// D. skip reason 分类
// ---------------------------------------------------------------------------
console.log('D. skip reasons')
check(remoteReadFullSkipReason("stat: cannot statx 'x': No such file or directory") === 'not_found', 'No such file → not_found')
check(remoteReadFullSkipReason("stat: 对 '/x' 调用 statx 失败: 没有那个文件或目录") === 'not_found', '中文 locale 的「没有那个文件或目录」→ not_found')
check(remoteReadFullSkipReason('base64: 读取错误: 是一个目录') === 'not_a_regular_file', '中文 locale 的「是一个目录」→ not_a_regular_file')
check(remoteReadFullSkipReason('cat: x: Is a directory') === 'not_a_regular_file', 'Is a directory → not_a_regular_file')
check(remoteReadFullSkipReason('permission denied') === 'unreadable', '其它 → unreadable')

// ---------------------------------------------------------------------------
// E. remoteReadFull：单文件成功与失败
// ---------------------------------------------------------------------------
console.log('E. remoteReadFull 单文件 / 失败')
const content10 = ten.join('\n')
stub = async () => ({ ok: true, path: '/ok.txt', content: content10, binary: false, truncated: false })
const res = await remoteReadFull(() => {}, {}, { path: '/ok.txt', page: 1 }, { pageChars: 25 })
check(res.ok === true && res.path === '/ok.txt', '读取成功返回 ok:true 与 path')
check(res.fileLines === 10 && res.pageLines === 2, 'fileLines=10、pageLines=2')
check(res.page === 1 && res.totalPages === 5 && res.lineStart === 1 && res.lineEnd === 2, '首页字段 page/totalPages/lineStart/lineEnd')
check(res.content === ten.slice(0, 2).join('\n'), '正文只包含本页 1-2 行')
check(res.bytes === Buffer.byteLength(res.content, 'utf8'), 'bytes 是正文 UTF-8 字节数')
check(!('files' in res) && !('skipped' in res), '不再返回多文件 files/skipped 数组')

const responses = {
  '/missing.txt': { ok: false, error: "stat: cannot statx '/missing.txt': No such file or directory" },
  '/bin.dat': { ok: true, path: '/bin.dat', content: '\u0000x', binary: true, truncated: false },
  '/big.log': { ok: true, path: '/big.log', content: 'x', binary: false, truncated: true },
  '/dir': { ok: false, error: "cat: '/dir': Is a directory" },
}
stub = async (runner, p, path) => responses[path] || { ok: false, error: 'unexpected ' + path }
const missing = await remoteReadFull(() => {}, {}, { path: '/missing.txt', page: 1 }, { pageChars: 25 })
check(missing.ok === false && missing.reason === 'not_found' && missing.path === '/missing.txt', '缺文件 → ok:false/not_found')
check(typeof missing.detail === 'string' && missing.detail.length > 0, '缺文件带 detail')
const bin = await remoteReadFull(() => {}, {}, { path: '/bin.dat', page: 1 }, { pageChars: 25 })
check(bin.ok === false && bin.reason === 'binary', '二进制 → ok:false/binary')
const big = await remoteReadFull(() => {}, {}, { path: '/big.log', page: 1 }, { pageChars: 25 })
check(big.ok === false && big.reason === 'too_large' && /4 MiB|4194304/.test(big.detail), '超 4 MiB → ok:false/too_large')
const dir = await remoteReadFull(() => {}, {}, { path: '/dir', page: 1 }, { pageChars: 25 })
check(dir.ok === false && dir.reason === 'not_a_regular_file', '目录 → ok:false/not_a_regular_file')
stub = async () => { throw new Error('ssh down') }
const thrown = await remoteReadFull(() => {}, {}, { path: '/x', page: 1 }, {})
check(thrown.ok === false && thrown.reason === 'unreadable' && /ssh down/.test(thrown.detail), 'remoteReadFile 抛错 → ok:false/unreadable')

// ---------------------------------------------------------------------------
// F. 翻页 / page_out_of_range / 单页忽略 page
// ---------------------------------------------------------------------------
console.log('F. 翻页与 page 参数')
stub = async () => ({ ok: true, path: '/ok.txt', content: content10, binary: false, truncated: false })
const p3 = await remoteReadFull(() => {}, {}, { path: '/ok.txt', page: 3 }, { pageChars: 25 })
check(p3.ok === true && p3.page === 3 && p3.totalPages === 5 && p3.lineStart === 5 && p3.lineEnd === 6 && p3.pageLines === 2, 'page=3 → 第 5-6 行')
const p6 = await remoteReadFull(() => {}, {}, { path: '/ok.txt', page: 6 }, { pageChars: 25 })
check(p6.ok === false && p6.reason === 'page_out_of_range' && p6.page === 6 && p6.totalPages === 5 && p6.fileLines === 10, 'page=6 越界 → ok:false/page_out_of_range 带 page/totalPages/fileLines')
check(p6.detail === 'page 6 out of range 1-5', '越界页 detail 写明合法范围')
const single = await remoteReadFull(() => {}, {}, { path: '/ok.txt', page: 9 }, { pageChars: 100000 })
check(single.ok === true && single.page === 1 && single.totalPages === 1 && single.lineStart === 1 && single.lineEnd === 10, '文件只有一页时 page 被忽略')
const ln = await remoteReadFull(() => {}, {}, { path: '/ok.txt', page: 1 }, { pageChars: 28, lineNumbers: true })
check(/^1: 0123456789\n2: 0123456789$/.test(ln.content) && ln.pageLines === 2, 'line_numbers 加全文件行号前缀且每页 2 行')
const ln3 = await remoteReadFull(() => {}, {}, { path: '/ok.txt', page: 3 }, { pageChars: 28, lineNumbers: true })
check(ln3.content === '5: 0123456789\n6: 0123456789', '后续页行号按全文件 1-based 编号')

// ---------------------------------------------------------------------------
// G. max_total_bytes
// ---------------------------------------------------------------------------
console.log('G. max_total_bytes')
stub = async () => ({ ok: true, path: '/a', content: '1234567890', binary: false, truncated: false })
const fits = await remoteReadFull(() => {}, {}, { path: '/a', page: 1 }, { maxTotalBytes: 10 })
check(fits.ok === true && fits.bytes === 10, 'bytes 等于预算时放得下')
const tooBig = await remoteReadFull(() => {}, {}, { path: '/a', page: 1 }, { maxTotalBytes: 9 })
check(tooBig.ok === false && tooBig.reason === 'exceeds_max_total_bytes' && tooBig.detail === '10 bytes', '超出 max_total_bytes → ok:false/exceeds_max_total_bytes')
const unlimited = await remoteReadFull(() => {}, {}, { path: '/a', page: 1 }, { maxTotalBytes: 0 })
check(unlimited.ok === true, 'max_total_bytes=0 不限')

// ---------------------------------------------------------------------------
// H. formatRemoteReadFull
// ---------------------------------------------------------------------------
console.log('H. formatRemoteReadFull')
const txt = formatRemoteReadFull({
  ok: true, path: '/a&b<c>"d', fileLines: 10, pageLines: 2, bytes: 20,
  content: 'x\ny', page: 1, totalPages: 3, lineStart: 1, lineEnd: 2,
})
check(txt.startsWith('<file path="/a&amp;b&lt;c&gt;&quot;d" fileLines="10" pageLines="2" bytes="20"'), 'file 属性顺序与转义')
check(txt.includes('page="1" totalPages="3"'), '输出 page/totalPages')
check(txt.includes('lineStart="1" lineEnd="2"'), '输出 lineStart/lineEnd')
check(txt.includes('<warning ') && txt.includes('remote_ssh_read_full page=2 for this file'), '有下一页时 warning 提示 remote_ssh_read_full page=2')
check(txt.endsWith('(Read 1 file (2 returned lines, 20 B))'), '成功汇总行')
const last = formatRemoteReadFull({
  ok: true, path: '/a', fileLines: 10, pageLines: 2, bytes: 20,
  content: 'x\ny', page: 3, totalPages: 3, lineStart: 9, lineEnd: 10,
})
check(!last.includes('<warning '), '最后一页不再提示下一页')
const failed = formatRemoteReadFull({ ok: false, path: '/missing', reason: 'not_found', detail: 'stat: No such file' })
check(failed.includes('<skipped path="/missing" reason="not_found" detail="stat: No such file" />'), '失败渲染为 skipped 行')
check(failed.includes('(Skipped 1 file: not_found)'), '失败汇总行')
const oor = formatRemoteReadFull({ ok: false, path: '/ok.txt', reason: 'page_out_of_range', detail: 'page 6 out of range 1-5', page: 6, totalPages: 5, fileLines: 10 })
check(oor.includes('page="6" totalPages="5" fileLines="10"'), '越界页带上 page/totalPages/fileLines')

// ---------------------------------------------------------------------------
// I. 静态接线
// ---------------------------------------------------------------------------
console.log('I. 静态接线')
check(SRC.includes('name: "remote_ssh_read_full"'), '工具已注册')
const mi = SRC.indexOf('name: "remote_ssh_read_full"')
const regionStart = SRC.lastIndexOf('register({', mi)
const nextWrite = SRC.indexOf('name: "remote_ssh_write"', mi)
const regionEnd = SRC.lastIndexOf('\n  });', nextWrite)
const region = SRC.slice(regionStart, regionEnd)
check(region.includes('signalRunner(tc.signal)'), 'execute 走 signalRunner(tc.signal) 接取消信号')
check(region.includes('resolveRemotePath('), '相对路径经 resolveRemotePath 解析')
check(/path: \{ type: "string", required: true/.test(region), '参数改为单个必填 path')
check(!/paths:\s*\{/.test(region), '不再暴露 paths 数组参数')
check(region.includes('fileLines: { type: "number" }') && region.includes('pageLines: { type: "number" }'), '输出 schema 声明 fileLines/pageLines')
check(!region.includes('skipped: {') && !region.includes('files: {'), '输出 schema 不再声明多文件 files/skipped 数组')
const rfStart = SRC.indexOf('async function remoteReadFile(')
const rfEndReturn = SRC.indexOf('st.framed ? st.mtime : null', rfStart)
const rfullStart = SRC.indexOf('async function remoteReadFull(')
check(rfStart >= 0 && rfEndReturn > rfStart && rfEndReturn < rfullStart, 'remoteReadFile 最终 return 在 read_full 辅助函数之前（未被插入块截断）')
check(SRC.includes('function readFullPaginateLines(lines, pageChars, lineNumbers)'), '分页函数接收 lineNumbers 并计入页宽')

console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败')
process.exit(fail > 0 ? 1 : 0)
