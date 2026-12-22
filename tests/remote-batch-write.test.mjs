// remote_ssh_batch_write_files 的契约测试（单文件、输入语义对齐 write_file）。
// 纯函数与单文件写入编排都从 lib/index.js 抽出真实现来跑；remoteWriteFile / freshnessForget 换成桩，
// 验证：行拼接与尾随换行、单文件参数校验、单文件返回、失败报告、freshness 记录作废、源码接线。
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

const helperSrc = [
  grab('function joinWriteFileLines'),
  grab('function normalizeWriteFile'),
  grab('async function remoteWriteFileFromLines'),
].join('\n')

let wStub = async () => ({ ok: true })
const wCalls = []
const forgets = []
const api = new Function('remoteWriteFile', 'freshnessForget', helperSrc + '\nreturn { joinWriteFileLines, normalizeWriteFile, remoteWriteFileFromLines };')(
  function (...a) { wCalls.push(a); return wStub(...a) },
  function (...a) { forgets.push(a) },
)
const { joinWriteFileLines, normalizeWriteFile, remoteWriteFileFromLines } = api

const reqOf = (path, text, lineCount) => ({ path, text, lines: lineCount === undefined ? text.split('\n').length : lineCount, bytes: Buffer.byteLength(text, 'utf8') })

// ---------------------------------------------------------------------------
// A. joinWriteFileLines（与 dsh-claude-ptc-en joinLines 对齐）
// ---------------------------------------------------------------------------
console.log('A. joinWriteFileLines')
check(joinWriteFileLines(['a', 'b'], true) === 'a\nb\n', 'trailingNewline=true → 每行 LF 连接并补尾随换行')
check(joinWriteFileLines(['a', 'b'], false) === 'a\nb', 'trailingNewline=false → 不补尾随换行')
check(joinWriteFileLines(['a', 'b'], undefined) === 'a\nb\n', 'trailingNewline 缺省 → 默认补换行')
check(joinWriteFileLines([], true) === '', '空数组 → 空文本（0 字节）')
check(joinWriteFileLines([''], true) === '', '单个空行 → 空文本（不产生孤立换行）')
check(joinWriteFileLines(['a', '', 'b'], true) === 'a\n\nb\n', '中间空行保留')
const tick = String.fromCharCode(96)
const dollarBrace = String.fromCharCode(36) + '{z}'
check(joinWriteFileLines(['x' + tick + 'y', dollarBrace], true) === 'x' + tick + 'y\n' + dollarBrace + '\n', '反引号与美元花括号是普通文本')

// ---------------------------------------------------------------------------
// B. normalizeWriteFile 单文件校验与规范化
// ---------------------------------------------------------------------------
console.log('B. normalizeWriteFile')
check(normalizeWriteFile('', ['a'], true).ok === false, '空 filePath → 拒绝')
check(normalizeWriteFile(undefined, ['a'], true).ok === false, 'filePath 缺失 → 拒绝')
check(normalizeWriteFile('  ', ['a'], true).ok === false, 'filePath 仅空白 → 拒绝')
check(normalizeWriteFile('/a', 'x', true).ok === false, 'lines 非数组 → 拒绝')
check(normalizeWriteFile('/a', undefined, true).ok === false, 'lines 缺失 → 拒绝')
check(normalizeWriteFile('/a', ['x', 1], true).ok === false, 'lines 含非字符串 → 拒绝')
{
  const r = normalizeWriteFile('/a.txt', ['one', 'two'], undefined)
  check(r.ok === true && r.filePath === '/a.txt' && r.lines === 2, '合法输入通过并保留 filePath/行数')
  check(r.text === 'one\ntwo\n' && r.bytes === 8, '默认补尾随换行，UTF-8 字节数正确')
}
{
  const r = normalizeWriteFile('/b.txt', ['no-nl'], false)
  check(r.ok === true && r.text === 'no-nl' && r.bytes === 5, 'trailingNewline:false 生效')
}
{
  const r = normalizeWriteFile('/中文.txt', ['你好', ''], undefined)
  check(r.ok === true && r.text === '你好\n\n' && r.lines === 2 && r.bytes === 8, 'UTF-8 字节数正确（你好=6 + 两个换行=2 → 8）')
}
{
  const r = normalizeWriteFile('/empty.txt', [], true)
  check(r.ok === true && r.text === '' && r.lines === 0 && r.bytes === 0, '空 lines → 空文件（0 字节）')
}

// ---------------------------------------------------------------------------
// C. remoteWriteFileFromLines 单文件编排
// ---------------------------------------------------------------------------
console.log('C. remoteWriteFileFromLines')
const P = { id: 'p1', host: 'example', user: 'u' }
const R = () => {}
const STATE = '/state'
function reset() { wCalls.length = 0; forgets.length = 0 }

{
  reset()
  wStub = async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '', truncated: false })
  const out = await remoteWriteFileFromLines(R, P, reqOf('/a.txt', 'a\nb\n', 2), { stateDir: STATE })
  check(out.ok === true && out.path === '/a.txt' && out.lines === 2 && out.bytes === 4, '成功：返回单文件 { ok, path, lines, bytes }')
  check(Object.keys(out).sort().join(',') === 'bytes,lines,ok,path', '成功输出仅含 ok/path/lines/bytes')
  check(!('written' in out) && !('failed' in out), '不再返回 written/failed 数组')
  check(wCalls.length === 1 && wCalls[0][2] === '/a.txt' && wCalls[0][3] === 'a\nb\n', '调用一次 remoteWriteFile 并传入拼接后的正文')
  check(forgets.length === 1 && forgets[0][0] === STATE && forgets[0][1] === 'p1' && forgets[0][2] === '/a.txt', '成功写入后作废 freshnessForget(stateDir, profileId, path)')
}

{
  reset()
  wStub = async () => ({ ok: false, error: 'permission denied' })
  const out = await remoteWriteFileFromLines(R, P, reqOf('/bad.txt', 'b\n'), { stateDir: STATE })
  check(out.ok === false && out.path === '/bad.txt' && out.error === 'permission denied', '失败：返回单文件 { ok:false, path, error }')
  check(Object.keys(out).sort().join(',') === 'error,ok,path', '失败输出仅含 ok/path/error')
  check(wCalls.length === 1 && forgets.length === 0, '失败不重试、不作废 freshness 记录')
}

{
  reset()
  wStub = async () => ({ ok: false, stderr: 'base64: cannot open', error: '' })
  const out = await remoteWriteFileFromLines(R, P, reqOf('/bad.txt', 'x\n'), { stateDir: STATE })
  check(out.ok === false && out.error === 'base64: cannot open', 'error 为空时回退用 stderr')
}

{
  reset()
  wStub = async () => Promise.reject(new Error('ssh dropped'))
  const out = await remoteWriteFileFromLines(R, P, reqOf('/boom.txt', 'b\n'), { stateDir: STATE })
  check(out.ok === false && out.path === '/boom.txt' && /ssh dropped/.test(out.error), 'remoteWriteFile 抛异常被兜住并返回 ok:false')
  check(forgets.length === 0, '抛异常不作废 freshness 记录')
}

{
  reset()
  wStub = async () => ({ ok: false, isTimeout: true, error: '池化命令 120000ms 超时' })
  const out = await remoteWriteFileFromLines(R, P, reqOf('/slow.txt', 'a\n'), { stateDir: STATE })
  check(out.ok === false && /超时/.test(out.error), '超时失败转为单文件错误')
  check(!JSON.stringify(out).includes('isTimeout'), '内部 isTimeout 不泄漏进输出')
}

{
  reset()
  wStub = async () => ({ ok: false, isAbort: true, error: '已取消' })
  const out = await remoteWriteFileFromLines(R, P, reqOf('/cancel.txt', 'a\n'), { stateDir: STATE })
  check(out.ok === false && out.error === '已取消', '取消失败转为单文件错误')
  check(!JSON.stringify(out).includes('isAbort'), '内部 isAbort 不泄漏进输出')
}

{
  reset()
  wStub = async () => ({ ok: false, error: 'x'.repeat(900) })
  const out = await remoteWriteFileFromLines(R, P, reqOf('/long.txt', 'a\n'), { stateDir: STATE })
  check(out.error.length === 500, '失败错误截断到 500 字符，避免撑爆输出')
}

{
  reset()
  wStub = async () => ({ ok: true })
  const out = await remoteWriteFileFromLines(R, P, reqOf('/a.txt', 'a\n'), {})
  check(out.ok === true && forgets.length === 0, '未传 stateDir 时不调用 freshnessForget')
}

// ---------------------------------------------------------------------------
// D. 源码接线
// ---------------------------------------------------------------------------
console.log('D. 源码接线')
check(SRC.includes('name: "remote_ssh_batch_write_files"'), '注册了 remote_ssh_batch_write_files')
const start = SRC.indexOf('name: "remote_ssh_batch_write_files"')
const nextReg = SRC.indexOf('\n  register({', start + 10)
const toolBlock = SRC.slice(start, nextReg < 0 ? SRC.length : nextReg)
check(/filePath: \{ type: "string", required: true/.test(toolBlock), '参数改为单个必填 filePath')
check(/lines: \{ type: "array", required: true, items: \{ type: "string" \}/.test(toolBlock), '参数声明 lines 必填字符串数组')
check(/trailingNewline: \{ type: "boolean"/.test(toolBlock), '参数声明 trailingNewline')
check(!/files:\s*\{\s*type: "array"/.test(toolBlock), '不再暴露 files 数组参数')
check(/normalizeWriteFile\(args\.filePath, args\.lines, args\.trailingNewline\)/.test(toolBlock), 'execute 用 normalizeWriteFile 校验单文件参数')
check(/resolveRemotePath\(checked\.filePath, tc\.remotePath\)/.test(toolBlock), '相对路径经 resolveRemotePath 基于工作区远程目录解析')
check(/remoteWriteFileFromLines\(signalRunner\(tc\.signal\), tc\.profile, \{/.test(toolBlock), 'execute 把 signalRunner 与单文件请求交给 remoteWriteFileFromLines')
check(/stateDir: wrapperDir/.test(toolBlock), 'execute 传入 wrapperDir 用于 freshness 作废')
check(/if \(!tc\.profile\) return \{ ok: false, path: rawPath, error:/.test(toolBlock), '缺 profile 时返回结构完整的单文件错误对象')
check(/if \(!checked\.ok\) return \{ ok: false, path: rawPath, error: checked\.error \}/.test(toolBlock), '校验失败返回结构完整的单文件错误对象')
check(/ok: \{ type: "boolean", required: true \}/.test(toolBlock) && /path: \{ type: "string", required: true \}/.test(toolBlock) && /lines: \{ type: "number" \}/.test(toolBlock) && /bytes: \{ type: "number" \}/.test(toolBlock), '输出 schema 声明 ok/path/lines/bytes')
check(!/written:\s*\{\s*type: "array"/.test(toolBlock) && !/failed:\s*\{\s*type: "array"/.test(toolBlock), '输出 schema 不再声明 written/failed 数组')
check(toolBlock.includes('已写入 ') && toolBlock.includes('写入失败'), 'render 渲染单文件成功/失败')
check(!/isAbort/.test(toolBlock) && !/isTimeout/.test(toolBlock), '注册块不暴露内部 isAbort / isTimeout')
check(!/MAX_BATCH_WRITE_FILES/.test(SRC), '不再保留批量上限常量')
check(/freshnessForget\(stateDir, p\.id, request\.path\)/.test(helperSrc), '成功写入后作废 freshness 记录')
check(/await remoteWriteFile\(runner, p, request\.path, request\.text\)/.test(helperSrc), '实际写入复用 remoteWriteFile（与 remote_ssh_write 同路径）')
check(/remote_ssh_batch_write_files/.test(SRC.slice(SRC.indexOf('function remoteWorkspaceReadme'), SRC.indexOf('function remoteWorkspaceReadme') + 3000)), '远程工作区说明文件列出该工具')

console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败')
process.exit(fail ? 1 : 0)
