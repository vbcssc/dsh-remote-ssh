// remote_ssh_read_full 的契约测试（语义对齐 dsh-read-full 的 read_full）。
// 纯函数与远端分页编排都从 lib/index.js 里抽出真实现来跑；remoteReadFile 换成桩，
// 只验证 read_full 这一层的语义：多文件、按行拼页、跳过不失败、max_total_bytes。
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
// E. remoteReadFull：多文件 + 跳过不失败
// ---------------------------------------------------------------------------
console.log('E. remoteReadFull 多文件 / 跳过')
const content10 = ten.join('\n')
const responses = {
  '/ok.txt': { ok: true, path: '/ok.txt', content: content10, binary: false, truncated: false },
  '/missing.txt': { ok: false, error: "stat: cannot statx '/missing.txt': No such file or directory" },
  '/bin.dat': { ok: true, path: '/bin.dat', content: '\u0000x', binary: true, truncated: false },
  '/big.log': { ok: true, path: '/big.log', content: 'x', binary: false, truncated: true },
  '/dir': { ok: false, error: "cat: '/dir': Is a directory" },
}
stub = async (runner, p, path) => responses[path] || { ok: false, error: 'unexpected ' + path }
const res = await remoteReadFull(() => {}, {}, [
  { path: '/ok.txt', page: 1 },
  { path: '/missing.txt', page: 1 },
  { path: '/bin.dat', page: 1 },
  { path: '/big.log', page: 1 },
  { path: '/dir', page: 1 },
], { pageChars: 25 })
check(res.files.length === 1, '只成功 1 个文件')
check(res.skipped.length === 4, '其余 4 个进 skipped')
check(res.skipped[0].reason === 'not_found', '缺文件 → not_found')
check(res.skipped[1].reason === 'binary', '二进制 → binary')
check(res.skipped[2].reason === 'too_large' && /4 MiB|4194304/.test(res.skipped[2].detail), '超 4 MiB → too_large')
check(res.skipped[3].reason === 'not_a_regular_file', '目录 → not_a_regular_file')
check(res.files[0].totalPages === 5 && res.files[0].lineEnd === 2, '第一个文件按 pageChars 分页（5 页，本页 1-2 行）')

// ---------------------------------------------------------------------------
// F. 翻页 / page_out_of_range / 单页忽略 page
// ---------------------------------------------------------------------------
console.log('F. 翻页与 page 参数')
stub = async () => ({ ok: true, path: '/ok.txt', content: content10, binary: false, truncated: false })
const p3 = await remoteReadFull(() => {}, {}, [{ path: '/ok.txt', page: 3 }], { pageChars: 25 })
check(p3.files.length === 1 && p3.files[0].page === 3 && p3.files[0].lineStart === 5 && p3.files[0].lineEnd === 6, 'page=3 → 第 5-6 行')
const p6 = await remoteReadFull(() => {}, {}, [{ path: '/ok.txt', page: 6 }], { pageChars: 25 })
check(p6.files.length === 0 && p6.skipped[0].reason === 'page_out_of_range', 'page=6 越界 → page_out_of_range')
const single = await remoteReadFull(() => {}, {}, [{ path: '/ok.txt', page: 9 }], { pageChars: 100000 })
check(single.files.length === 1 && single.files[0].page === 1 && single.files[0].totalPages === 1, '文件只有一页时 page 被忽略')
const ln = await remoteReadFull(() => {}, {}, [{ path: '/ok.txt', page: 1 }], { pageChars: 25, lineNumbers: true })
check(/^1: 0123456789\n2: 0123456789$/.test(ln.files[0].content), 'line_numbers 加全文件行号前缀')

// ---------------------------------------------------------------------------
// G. max_total_bytes
// ---------------------------------------------------------------------------
console.log('G. max_total_bytes')
stub = async (runner, p, path) => ({ ok: true, path: path, content: '1234567890', binary: false, truncated: false })
const budget = await remoteReadFull(() => {}, {}, [
  { path: '/a', page: 1 }, { path: '/b', page: 1 }, { path: '/c', page: 1 },
], { maxTotalBytes: 12 })
check(budget.files.length === 1 && budget.totalBytes === 10, '第一份放得下（10 ≤ 12）')
check(budget.skipped[0].reason === 'exceeds_max_total_bytes' && budget.truncated === true, '第二份超出预算 → 进 skipped 且 truncated')
check(budget.skipped[1].reason === 'budget_exhausted', '后续文件 → budget_exhausted')

// ---------------------------------------------------------------------------
// H. formatRemoteReadFull
// ---------------------------------------------------------------------------
console.log('H. formatRemoteReadFull')
const txt = formatRemoteReadFull({
  files: [{ path: '/a&b<c>"d', lines: 2, bytes: 20, content: 'x\ny', page: 1, totalPages: 3, lineStart: 1, lineEnd: 2 }],
  skipped: [{ path: '/missing', reason: 'not_found', detail: "stat: No such file" }],
  totalBytes: 20, totalLines: 2,
})
check(txt.startsWith('<files count="1"'), '输出以 <files count= 开头')
check(txt.includes('path="/a&amp;b&lt;c&gt;&quot;d"'), '路径属性转义 & < > "')
check(txt.includes('<skipped path="/missing" reason="not_found" detail="stat: No such file" />'), 'skipped 渲染成一行')
check(txt.includes('<warning ') && txt.includes('page=2 for this file'), '有下一页时输出 warning 并提示 page=2')
check(txt.includes('(Read 1 file (2 lines, 20 B); 1 skipped)'), '末尾汇总行')

// ---------------------------------------------------------------------------
// I. 静态接线
// ---------------------------------------------------------------------------
console.log('I. 静态接线')
check(SRC.includes('name: "remote_ssh_read_full"'), '工具已注册')
const mi = SRC.indexOf('name: "remote_ssh_read_full"')
const region = SRC.slice(SRC.lastIndexOf('register({', mi), SRC.lastIndexOf('\n  });', SRC.indexOf('name: "remote_ssh_write"', mi)))
check(region.includes('signalRunner(tc.signal)'), 'execute 走 signalRunner(tc.signal) 接取消信号')
check(region.includes('resolveRemotePath('), '相对路径经 resolveRemotePath 解析')

console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败')
process.exit(fail > 0 ? 1 : 0)
