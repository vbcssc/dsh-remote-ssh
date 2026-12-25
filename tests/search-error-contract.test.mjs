// remote_ssh_code_search / remote_ssh_grep 错误语义与 profileId 解析回归测试。
// 背景：非法正则（未转义的括号）被 rg 以 exit 2 拒绝，但旧脚本把 stderr 丢掉、管道退出码取 awk 的 0，
// 最终渲染成「无匹配」；remoteGrep 则把 grep 的报错行当成了匹配。这里用桩 runner 锁定三态语义。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(join(here, '..', 'lib', 'index.js'), 'utf8')

function grab(name) {
  const start = src.indexOf(name)
  if (start < 0) throw new Error(name + ' not found')
  const declStart = src.lastIndexOf('\n', start)
  let i = src.indexOf('{', start)
  let depth = 0
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') { depth--; if (depth === 0) break }
  }
  return src.slice(declStart + 1, i + 1)
}
const pick = (re) => { const m = src.match(re); if (!m) throw new Error('missing ' + re); return m[0] }
const MAX_BYTES = pick(/const MAX_BYTES = [^;]+;/)

const searchApi = new Function([
  MAX_BYTES,
  grab('function shellQuote'),
  grab('function shellQuotePath'),
  grab('async function remoteCodeSearch'),
  'return { remoteCodeSearch };',
].join('\n'))()

const grepApi = new Function([
  MAX_BYTES,
  grab('function shellQuote'),
  grab('function shellQuotePath'),
  'const isWinRemote = async () => false;',
  grab('async function remoteGrep'),
  'return { remoteGrep };',
].join('\n'))()

const profApi = new Function([
  grab('function findProfileRef'),
  grab('function profileRefError'),
  'return { findProfileRef, profileRefError };',
].join('\n'))()

let pass = 0, fail = 0
const check = (cond, label) => { if (cond) { pass++; console.log('  ✓ ' + label) } else { fail++; console.log('  ✗ FAIL: ' + label) } }
const P = { id: 'p1', name: 'vbox', remoteRoot: '~' }

function stub(result) {
  const cmds = []
  return {
    cmds,
    runner: async (p, cmd, stdinData, maxBytes) => { cmds.push({ cmd, stdinData, maxBytes }); return result },
  }
}
function raw(body, rc, err) {
  let out = body + '\n__DSH_CS_RC__' + rc + '\n'
  if (err) out += '__DSH_CS_ERR__' + err + '\n__DSH_CS_ERR_END__\n'
  return out
}

console.log('A · 检索脚本保留 stderr 与生产者退出码')
{
  const s = stub({ ok: true, exitCode: 0, stdout: raw('', 1) })
  await searchApi.remoteCodeSearch(s.runner, P, 'needle', '/w', {})
  const script = s.cmds[0].stdinData
  check(s.cmds[0].cmd === 'sh -s' && typeof script === 'string', '经 sh -s 发送检索脚本')
  check(/LIM "\$RGF"[^\n]*2>"\$ERRF"/.test(script), 'rg 分支的 stderr 写入临时文件（不再 2>/dev/null）')
  check(/LIM grep[^\n]*2>"\$ERRF"/.test(script), 'grep 回退分支同样保留 stderr')
  check(script.includes('cs_rc=$?') && script.includes('> "$RCF"'), '管道生产者退出码写入临时文件')
  check(script.includes('__DSH_CS_RC__') && script.includes('__DSH_CS_ERR__'), '结果附带退出码与 stderr 尾标')
  check(script.includes('rm -f "$ERRF" "$RCF"'), '临时文件用后清理')
}

console.log('B · remote_ssh_code_search 的结果判定')
{
  let r = await searchApi.remoteCodeSearch(stub({ ok: true, exitCode: 0, stdout: raw('', 1) }).runner, P, 'x', '/w', {})
  check(r.ok === true && r.text === '' && r.blocks === 0 && r.truncated === false && r.error === '', 'rc=1：无命中 → ok:true 空文本')

  const regexErr = 'rg: regex parse error:\n    (?:a(b)\n    ^\nerror: unclosed group'
  r = await searchApi.remoteCodeSearch(stub({ ok: true, exitCode: 0, stdout: raw('', 2, regexErr) }).runner, P, 'a(b', '/w', {})
  check(r.ok === false && r.blocks === 0 && /regex parse error/.test(r.error) && /unclosed group/.test(r.error), 'rc=2：非法正则 → ok:false + rg 原始 stderr（多行完整保留）')

  r = await searchApi.remoteCodeSearch(stub({ ok: true, exitCode: 0, stdout: raw('', 2, 'grep: /no/such: No such file or directory') }).runner, P, 'x', '/no/such', {})
  check(r.ok === false && /No such file or directory/.test(r.error), 'rc=2：路径不存在 → ok:false + 错误文本')

  r = await searchApi.remoteCodeSearch(stub({ ok: true, exitCode: 0, stdout: raw('', 2) }).runner, P, 'x', '/w', {})
  check(r.ok === false && /退出码 2/.test(r.error), 'rc=2 且无 stderr：仍报错并带退出码')

  const body = '### /w/a.c:1-3\nfunction f() {\n  return 1;\n}\n'
  r = await searchApi.remoteCodeSearch(stub({ ok: true, exitCode: 0, stdout: raw(body, 0) }).runner, P, 'f', '/w', {})
  check(r.ok === true && r.blocks === 1 && r.text.startsWith('### /w/a.c:1-3') && r.truncated === false && r.error === '', 'rc=0：正常命中，块数与文本正确')

  r = await searchApi.remoteCodeSearch(stub({ ok: true, exitCode: 0, stdout: raw(body + '\n__TRUNCATED__\n', 0) }).runner, P, 'f', '/w', { maxBlocks: 1 })
  check(r.ok === true && r.blocks === 1 && r.truncated === true && !r.text.includes('__TRUNCATED__'), 'rc=0 + maxBlocks 触顶：truncated 标记保留且不泄漏到正文')

  r = await searchApi.remoteCodeSearch(stub({ ok: true, exitCode: 0, stdout: raw(body, 141) }).runner, P, 'f', '/w', {})
  check(r.ok === true && r.blocks === 1 && r.truncated === true, 'rc=141（head 截断 SIGPIPE）：保留部分结果并标 truncated')

  r = await searchApi.remoteCodeSearch(stub({ ok: true, exitCode: 0, stdout: raw('', 124) }).runner, P, 'f', '/w', { timeBudgetSec: 15 })
  check(r.ok === false && /超时/.test(r.error) && r.error.includes('15'), 'rc=124 且无输出：ok:false 报超时（不伪装成无匹配）')

  r = await searchApi.remoteCodeSearch(stub({ ok: true, exitCode: 0, stdout: raw(body, 124) }).runner, P, 'f', '/w', { timeBudgetSec: 15 })
  check(r.ok === true && r.blocks === 1 && r.truncated === true, 'rc=124 但有部分输出：返回部分结果并标 truncated')

  r = await searchApi.remoteCodeSearch(stub({ ok: false, exitCode: 255, stdout: '', stderr: 'ssh: connect to host failed', error: 'ssh: connect to host failed', truncated: false }).runner, P, 'f', '/w', {})
  check(r.ok === false && /ssh: connect to host failed/.test(r.error), '传输层失败（无尾标）：ok:false + 原始错误')

  r = await searchApi.remoteCodeSearch(stub({ ok: true, exitCode: 0, stdout: body, stderr: '', error: '', truncated: true }).runner, P, 'f', '/w', {})
  check(r.ok === true && r.blocks === 1 && r.truncated === true, '输出达 MAX_BYTES 被截断（无尾标但 r.ok）：仍返回部分结果')
}

console.log('C · remote_ssh_grep 不再把 grep 报错当成匹配')
{
  let r = await grepApi.remoteGrep(async () => ({ ok: false, exitCode: 2, stdout: '', stderr: 'grep: Unmatched ( or \\(', error: '' }), P, 'capture_frame(', '/w', {})
  check(r.ok === false && r.matches.length === 0 && /Unmatched/.test(r.error), 'exit 2 且 stderr 分离：ok:false 带 grep 错误，不产生匹配')

  r = await grepApi.remoteGrep(async () => ({ ok: false, exitCode: 2, stdout: 'grep: /no/such: No such file or directory\n', stderr: '', error: 'grep: /no/such: No such file or directory' }), P, 'x', '/no/such', {})
  check(r.ok === false && r.matches.length === 0 && /No such file or directory/.test(r.error), 'exit 2 且 stderr 合并进 stdout：仍报错，不解析成 file=grep 的伪匹配')

  r = await grepApi.remoteGrep(async () => ({ ok: false, exitCode: 1, stdout: '', stderr: '', error: '' }), P, 'x', '/w', {})
  check(r.ok === true && r.matches.length === 0 && r.error === '', 'exit 1：无命中 → ok:true 空数组')

  r = await grepApi.remoteGrep(async () => ({ ok: true, exitCode: 0, stdout: 'a.c:3:  int x = 1;\n', stderr: '', error: '' }), P, 'x', '/w', {})
  check(r.ok === true && r.matches.length === 1 && r.matches[0].file === 'a.c' && r.matches[0].line === 3 && r.matches[0].content === '  int x = 1;', 'exit 0：正常解析 file:line:content')

  r = await grepApi.remoteGrep(async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '', error: '' }), P, 'x', '/w', {})
  check(r.ok === true && r.matches.length === 0, 'exit 0 空输出：仍为空结果')

  r = await grepApi.remoteGrep(async () => ({ ok: false, exitCode: 255, stdout: '', stderr: '', error: 'ssh 退出码 255' }), P, 'x', '/w', {})
  check(r.ok === false && /ssh 退出码 255/.test(r.error), 'SSH 层失败（exit 255）：ok:false 带错误')
}

console.log('D · profileId：id 优先、唯一 name 也接受、无效值显式报错')
{
  const pv = { id: 'pmw60lz9z4f73', name: 'vbox' }
  const p2 = { id: 'p2', name: 'other' }
  const list = [pv, p2]
  check(profApi.findProfileRef(list, 'pmw60lz9z4f73') === pv, 'id 精确匹配')
  check(profApi.findProfileRef(list, 'vbox') === pv, '唯一同名 name 可解析（模型把 vbox 当 profileId 传的场景）')
  check(profApi.findProfileRef(list, ' vbox ') === pv, 'name 首尾空白被忽略')
  check(profApi.findProfileRef(list, 'nope') === null, '未知引用返回 null（不猜测）')
  const miss = profApi.profileRefError(list, 'nope')
  check(/未找到连接配置/.test(miss) && miss.includes('pmw60lz9z4f73') && miss.includes('vbox'), '未知引用：错误文案列出已保存配置的 id 与名称')
  check(profApi.profileRefError(list, 'vbox') === '' && profApi.profileRefError(list, 'p2') === '', '可解析的引用不报错')
  const dup = [{ id: 'a', name: 'same' }, { id: 'b', name: 'same' }]
  check(profApi.findProfileRef(dup, 'same') === null, '同名多条时不按名称猜测')
  const dupErr = profApi.profileRefError(dup, 'same')
  check(/多个同名/.test(dupErr) && dupErr.includes('a') && dupErr.includes('b'), '同名歧义：错误文案要求改用 id 并列出候选')
  const idWins = [{ id: 'x', name: 'by-name' }, { id: 'other', name: 'x' }]
  check(profApi.findProfileRef(idWins, 'x') === idWins[0], 'id 精确匹配优先于同名')
  check(profApi.findProfileRef([], 'x') === null && profApi.profileRefError([], 'x').includes('未找到连接配置'), '无配置时同样返回可读错误')

  const resolveBlock = grab('function resolveProfile(args)')
  check(resolveBlock.includes('findProfileRef(settingsFace.read().profiles, args.profileId)'), 'resolveProfile 改走 findProfileRef')
  const tcBlock = grab('function toolContext(args, exec)')
  check(/args\.profileId/.test(tcBlock) && tcBlock.includes('profileRefError') && /profile:\s*null[^}]*error:/.test(tcBlock), 'toolContext：显式 profileId 解析失败时返回带 error 的空上下文')
  check(tcBlock.indexOf('args.profileId') < tcBlock.indexOf('remoteContextFor(exec)'), '无效 profileId 在回退当前工作区之前就被拦下')

  const lines = src.split('\n')
  const missing = []
  let total = 0
  lines.forEach((l, i) => {
    if (!l.includes('if (!tc.profile)')) return
    total++
    if (!lines.slice(i, i + 4).join('\n').includes('tc.error')) missing.push(i + 1)
  })
  check(total >= 12 && missing.length === 0, '12 个 SSH 工具的空 profile 分支都把 tc.error 透给模型（未遗漏：' + missing.join(',') + '）')
  check(/profileId: \{ type: "string", description: "[^"]*唯一名称/.test(src), 'CONN_PARAMS 的 profileId 描述说明接受 id 或唯一名称')
}

console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败')
process.exit(fail ? 1 : 0)
