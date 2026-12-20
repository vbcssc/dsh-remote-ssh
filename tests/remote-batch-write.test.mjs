// remote_ssh_batch_write_files 的契约测试（输入语义对齐 batch_write_files）。
// 纯函数与批量编排都从 lib/index.js 抽出真实现来跑；remoteWriteFile / freshnessForget 换成桩，
// 验证：行拼接与尾随换行、参数校验、逐文件写入与失败报告、超时/取消停止、freshness 记录作废、源码接线。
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

const maxDecl = /const MAX_BATCH_WRITE_FILES = \d+;/.exec(SRC)
if (!maxDecl) throw new Error('missing MAX_BATCH_WRITE_FILES')
const helperSrc = [
  maxDecl[0],
  grab('function joinBatchWriteLines'),
  grab('function normalizeBatchWriteFiles'),
  grab('async function remoteBatchWriteFiles'),
].join('\n')

let wStub = async () => ({ ok: true })
const wCalls = []
const forgets = []
const api = new Function('remoteWriteFile', 'freshnessForget', helperSrc + '\nreturn { joinBatchWriteLines, normalizeBatchWriteFiles, remoteBatchWriteFiles };')(
  function (...a) { wCalls.push(a); return wStub(...a) },
  function (...a) { forgets.push(a) },
)
const { joinBatchWriteLines, normalizeBatchWriteFiles, remoteBatchWriteFiles } = api

const reqOf = (path, text, lineCount) => ({ path, text, lines: lineCount === undefined ? text.split('\n').length : lineCount, bytes: Buffer.byteLength(text, 'utf8') })

// ---------------------------------------------------------------------------
// A. joinBatchWriteLines（与 dsh-claude-ptc-en joinLines 对齐）
// ---------------------------------------------------------------------------
console.log('A. joinBatchWriteLines')
check(joinBatchWriteLines(['a', 'b'], true) === 'a\nb\n', 'trailingNewline=true → 每行 LF 连接并补尾随换行')
check(joinBatchWriteLines(['a', 'b'], false) === 'a\nb', 'trailingNewline=false → 不补尾随换行')
check(joinBatchWriteLines(['a', 'b'], undefined) === 'a\nb\n', 'trailingNewline 缺省 → 默认补换行')
check(joinBatchWriteLines([], true) === '', '空数组 → 空文本（0 字节）')
check(joinBatchWriteLines([''], true) === '', '单个空行 → 空文本（不产生孤立换行）')
check(joinBatchWriteLines(['a', '', 'b'], true) === 'a\n\nb\n', '中间空行保留')
check(joinBatchWriteLines(['x`y', '${z}'], true) === 'x`y\n${z}\n', '反引号 / ${...} 是普通文本')

// ---------------------------------------------------------------------------
// B. normalizeBatchWriteFiles 校验与规范化
// ---------------------------------------------------------------------------
console.log('B. normalizeBatchWriteFiles')
check(normalizeBatchWriteFiles([]).ok === false, '空 files → 拒绝')
check(normalizeBatchWriteFiles(undefined).ok === false, 'files 缺失 → 拒绝')
check(normalizeBatchWriteFiles('x').ok === false, 'files 非数组 → 拒绝')
check(normalizeBatchWriteFiles([null]).ok === false, 'files[0] 为 null → 拒绝')
check(normalizeBatchWriteFiles([{ lines: ['a'] }]).ok === false, '缺 filePath → 拒绝')
check(normalizeBatchWriteFiles([{ filePath: '  ', lines: ['a'] }]).ok === false, 'filePath 仅空白 → 拒绝')
check(normalizeBatchWriteFiles([{ filePath: '/a', lines: 'x' }]).ok === false, 'lines 非数组 → 拒绝')
check(normalizeBatchWriteFiles([{ filePath: '/a', lines: ['x', 1] }]).ok === false, 'lines 含非字符串 → 拒绝')
check(normalizeBatchWriteFiles(Array.from({ length: 21 }, (_, i) => ({ filePath: '/f' + i, lines: ['x'] }))).ok === false, '21 个文件 → 拒绝')
{
  const ok20 = normalizeBatchWriteFiles(Array.from({ length: 20 }, (_, i) => ({ filePath: '/f' + i, lines: ['x'] })))
  check(ok20.ok === true && ok20.files.length === 20, '20 个文件 → 接受')
}
{
  const r = normalizeBatchWriteFiles([
    { filePath: '/a.txt', lines: ['one', 'two'] },
    { filePath: '/b.txt', lines: ['no-nl'], trailingNewline: false },
  ])
  check(r.ok === true && r.files.length === 2, '合法输入通过并保留两项')
  check(r.files[0].text === 'one\ntwo\n' && r.files[0].lines === 2, '第一项默认补换行、行数正确')
  check(r.files[1].text === 'no-nl' && r.files[1].lines === 1, '第二项 trailingNewline:false 生效')
  check(r.files[0].filePath === '/a.txt' && r.files[1].filePath === '/b.txt', 'filePath 原样回传（解析留给调用方）')
}
{
  const r = normalizeBatchWriteFiles([{ filePath: '/中文.txt', lines: ['你好', ''] }])
  check(r.ok === true && r.files[0].text === '你好\n\n' && r.files[0].bytes === 8, 'UTF-8 字节数正确（你好=6 + 两个换行=2 → 8）')
}
{
  const r = normalizeBatchWriteFiles([{ filePath: '/bad-empty.txt', lines: ['ok'] }, { filePath: '', lines: ['x'] }])
  check(r.ok === false && /files\[1\]\.filePath/.test(r.error), '整份列表先校验：第 2 项错误时整批拒绝（不写第 1 项）')
}

// ---------------------------------------------------------------------------
// C. remoteBatchWriteFiles 编排
// ---------------------------------------------------------------------------
console.log('C. remoteBatchWriteFiles')
const P = { id: 'p1', host: 'example', user: 'u' }
const R = () => {}
const STATE = '/state'
function reset() { wCalls.length = 0; forgets.length = 0 }

{
  reset()
  wStub = async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '', truncated: false })
  const out = await remoteBatchWriteFiles(R, P, [reqOf('/a.txt', 'a\nb\n', 2), reqOf('/b.txt', 'c\n', 1)], { stateDir: STATE })
  check(out.ok === true && out.written.length === 2 && out.failed.length === 0, '全部成功：ok=true，两项 written')
  check(JSON.stringify(out.written[0]) === JSON.stringify({ path: '/a.txt', lines: 2, bytes: 4 }), 'written 项严格为 { path, lines, bytes }')
  check(wCalls.length === 2 && wCalls[0][2] === '/a.txt' && wCalls[0][3] === 'a\nb\n', '逐个调用 remoteWriteFile 并传入拼接后的正文')
  check(wCalls[1][2] === '/b.txt' && wCalls[1][3] === 'c\n', '第二个文件同样走 remoteWriteFile')
  check(forgets.length === 2 && forgets[0][0] === STATE && forgets[0][1] === 'p1' && forgets[0][2] === '/a.txt', '成功写入后对每个路径 freshnessForget(stateDir, profileId, path)')
  check(forgets[1][2] === '/b.txt', '第二个路径也作废 freshness 记录')
}

{
  reset()
  wStub = async (runner, p, path) => path === '/bad.txt' ? { ok: false, error: 'permission denied' } : { ok: true }
  const out = await remoteBatchWriteFiles(R, P, [reqOf('/a.txt', 'a\n'), reqOf('/bad.txt', 'b\n'), reqOf('/c.txt', 'c\n')], { stateDir: STATE })
  check(out.ok === false && out.written.length === 2 && out.failed.length === 1, '一个失败：其余继续写；ok=false')
  check(out.written.map((x) => x.path).join(',') === '/a.txt,/c.txt', '失败项之后仍继续写 c.txt')
  check(out.failed[0].path === '/bad.txt' && out.failed[0].error === 'permission denied', 'failed 项带路径与错误信息')
  check(wCalls.length === 3, '普通失败不停止（3 次写入都发生）')
  check(forgets.length === 2 && !forgets.some((f) => f[2] === '/bad.txt'), '失败路径不作废 freshness 记录，成功路径作废')
}

{
  reset()
  wStub = async (runner, p, path) => path === '/bad.txt' ? { ok: false, stderr: 'base64: cannot open', error: '' } : { ok: true }
  const out = await remoteBatchWriteFiles(R, P, [reqOf('/bad.txt', 'x\n')], { stateDir: STATE })
  check(out.ok === false && out.failed[0].error === 'base64: cannot open', 'error 为空时回退用 stderr')
}

{
  reset()
  wStub = async (runner, p, path) => path === '/boom.txt' ? Promise.reject(new Error('ssh dropped')) : { ok: true }
  const out = await remoteBatchWriteFiles(R, P, [reqOf('/ok.txt', 'a\n'), reqOf('/boom.txt', 'b\n'), reqOf('/after.txt', 'c\n')], { stateDir: STATE })
  check(out.ok === false && out.written.map((x) => x.path).join(',') === '/ok.txt,/after.txt', 'remoteWriteFile 抛异常被兜住并继续后续文件')
  check(out.failed.length === 1 && out.failed[0].path === '/boom.txt' && /ssh dropped/.test(out.failed[0].error), '异常文本进入 failed 项')
}

{
  reset()
  wStub = async (runner, p, path) => path === '/slow.txt' ? { ok: false, isTimeout: true, error: '池化命令 120000ms 超时' } : { ok: true }
  const out = await remoteBatchWriteFiles(R, P, [reqOf('/a.txt', 'a\n'), reqOf('/slow.txt', 'b\n'), reqOf('/c.txt', 'c\n'), reqOf('/d.txt', 'd\n')], { stateDir: STATE })
  check(out.ok === false && out.written.map((x) => x.path).join(',') === '/a.txt', '超时前的已写入保留')
  check(wCalls.length === 2, '超时后不再尝试后续文件')
  check(out.failed.length === 3 && out.failed[0].path === '/slow.txt' && /超时/.test(out.failed[0].error), '超时文件进 failed')
  check(out.failed[1].path === '/c.txt' && /未写入（前一个文件写入超时后停止）/.test(out.failed[1].error), '剩余文件标记为未写入（超时）')
  check(out.failed[2].path === '/d.txt' && /未写入/.test(out.failed[2].error), '更后面的文件同样标记未写入')
  check(!JSON.stringify(out).includes('isTimeout'), '内部 isTimeout 不泄漏进输出')
}

{
  reset()
  wStub = async (runner, p, path) => path === '/cancel.txt' ? { ok: false, isAbort: true, error: '已取消' } : { ok: true }
  const out = await remoteBatchWriteFiles(R, P, [reqOf('/cancel.txt', 'a\n'), reqOf('/next.txt', 'b\n')], { stateDir: STATE })
  check(out.ok === false && out.failed.length === 2, '取消：当前文件失败 + 后续标记未写入')
  check(/未写入（已取消后停止）/.test(out.failed[1].error), '取消的未写入原因正确')
  check(!JSON.stringify(out).includes('isAbort'), '内部 isAbort 不泄漏进输出')
}

{
  reset()
  wStub = async () => ({ ok: false, error: 'x'.repeat(900) })
  const out = await remoteBatchWriteFiles(R, P, [reqOf('/long.txt', 'a\n')], { stateDir: STATE })
  check(out.failed[0].error.length === 500, '失败错误截断到 500 字符，避免撑爆输出')
}

{
  reset()
  wStub = async () => ({ ok: true })
  const out = await remoteBatchWriteFiles(R, P, [reqOf('/a.txt', 'a\n')], {})
  check(out.ok === true && forgets.length === 0, '未传 stateDir 时不调用 freshnessForget')
}

{
  for (const r of [{ ok: true, written: [], failed: [] }, { ok: false, written: [{ path: '/a', lines: 1, bytes: 2 }], failed: [{ path: '/b', error: 'x' }] }]) {
    for (const w of r.written) check(Object.keys(w).sort().join(',') === 'bytes,lines,path', 'written 项仅含 path/lines/bytes（严格匹配 output schema）')
    for (const f of r.failed) check(Object.keys(f).sort().join(',') === 'error,path', 'failed 项仅含 path/error（严格匹配 output schema）')
  }
}

// ---------------------------------------------------------------------------
// D. 源码接线
// ---------------------------------------------------------------------------
console.log('D. 源码接线')
check(SRC.includes('name: "remote_ssh_batch_write_files"'), '注册了 remote_ssh_batch_write_files')
const start = SRC.indexOf('name: "remote_ssh_batch_write_files"')
const nextReg = SRC.indexOf('\n  register({', start + 10)
const toolBlock = SRC.slice(start, nextReg < 0 ? SRC.length : nextReg)
check(/files: \{\s*type: "array",\s*required: true/.test(toolBlock), '参数 files 是必填数组')
check(/filePath: \{ type: "string", required: true/.test(toolBlock) && /lines: \{ type: "array", required: true, items: \{ type: "string" \}/.test(toolBlock), 'files 项声明 filePath / lines 必填')
check(/trailingNewline: \{ type: "boolean"/.test(toolBlock), 'files 项声明 trailingNewline')
check(/normalizeBatchWriteFiles\(args\.files\)/.test(toolBlock), 'execute 用 normalizeBatchWriteFiles 校验 args.files')
check(/resolveRemotePath\(f\.filePath, tc\.remotePath\)/.test(toolBlock), '相对路径经 resolveRemotePath 基于工作区远程目录解析')
check(/remoteBatchWriteFiles\(signalRunner\(tc\.signal\), tc\.profile, requests, \{ stateDir: wrapperDir \}\)/.test(toolBlock), 'execute 把 signalRunner 与 wrapperDir 交给批量写入')
check(/if \(!tc\.profile\) return \{ ok: false, written: \[\], failed: \[\], error:/.test(toolBlock), '缺 profile 时返回结构完整的错误对象')
check(/if \(!checked\.ok\) return \{ ok: false, written: \[\], failed: \[\], error: checked\.error \}/.test(toolBlock), '校验失败返回结构完整的错误对象')
check(/written: \{\s*type: "array",\s*required: true/.test(toolBlock) && /failed: \{\s*type: "array",\s*required: true/.test(toolBlock), '输出 schema 声明 written / failed 数组')
check(!/isAbort/.test(toolBlock) && !/isTimeout/.test(toolBlock), '注册块不暴露内部 isAbort / isTimeout')
check(/freshnessForget\(stateDir, p\.id, req\.path\)/.test(helperSrc), '成功写入后作废 freshness 记录')
check(/await remoteWriteFile\(runner, p, req\.path, req\.text\)/.test(helperSrc), '实际写入复用 remoteWriteFile（与 remote_ssh_write 同路径）')
check(/MAX_BATCH_WRITE_FILES = 20/.test(maxDecl[0]), '单批上限 20（对齐 batch_write_files）')
check(/remote_ssh_batch_write_files/.test(SRC.slice(SRC.indexOf('function remoteWorkspaceReadme'), SRC.indexOf('function remoteWorkspaceReadme') + 3000)), '远程工作区说明文件列出新工具')

console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败')
process.exit(fail ? 1 : 0)

