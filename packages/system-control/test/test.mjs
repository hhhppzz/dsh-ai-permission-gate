// 系统控制 · 自包含测试
// 跑法：npm test 或 node test/test.mjs
// 全套在临时目录里跑：假工作区 + 假权限表 + 临时数据目录，不碰真实工作区和真钥匙。

import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  copyFileSync,
  cpSync,
  rmSync,
  renameSync,
  existsSync,
  mkdtempSync,
} from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawnSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = join(HERE, 'fixtures', 'workspace')
const TMP = mkdtempSync(join(tmpdir(), 'system-control-test-'))
const WS = join(TMP, 'workspace')
const DATA = join(TMP, 'data')
const CODE = join(TMP, 'fake-plugin')
const POLICY = join(WS, '权限表.md')
const CONFIG = join(TMP, 'config.json')

cpSync(FIXTURE, WS, { recursive: true })
mkdirSync(DATA, { recursive: true })
mkdirSync(join(CODE, 'lib'), { recursive: true })
writeFileSync(join(CODE, 'package.json'), '{"name":"fake-plugin"}\n')
writeFileSync(join(CODE, 'lib', 'index.js'), 'export const x = 1\n')
writeFileSync(
  CONFIG,
  JSON.stringify({
    policyTableHeading: '权限表',
    timezone: 'UTC',
    sealedPaths: ['区二/封存'],
    baselineWatchDirs: ['lib'],
  }),
)

for (const [k, v] of Object.entries({
  SYSTEM_CONTROL_CONFIG: CONFIG,
  SYSTEM_CONTROL_WORKSPACE: WS,
  SYSTEM_CONTROL_HOME: DATA,
  SYSTEM_CONTROL_CODE_DIRS: CODE,
  SYSTEM_CONTROL_PLUGINS_DIR: join(TMP, 'plugins'),
})) {
  if (v !== undefined) process.env[k] = v
}
for (const k of [
  'SYSTEM_CONTROL_KEYS',
  'SYSTEM_CONTROL_MODE',
  'SYSTEM_CONTROL_REQUESTS',
  'SYSTEM_CONTROL_SEALED',
  'SYSTEM_CONTROL_BASELINE',
  'SYSTEM_CONTROL_BASELINE_ARMED',
  'SYSTEM_CONTROL_SHADOW',
  'SYSTEM_CONTROL_GRANTS',
  'SYSTEM_CONTROL_AUDIT',
  'SYSTEM_CONTROL_LIMITS',
  'SYSTEM_CONTROL_USAGE',
  'SYSTEM_CONTROL_ROWS',
  'FOLDER_LOCK_POLICY',
  'FOLDER_LOCK_WORKSPACE',
]) {
  delete process.env[k]
}

// 在环境变量设好之后再导入
const L = await import('../lib/levels.js')
const parse = await import('../lib/parse.js')
const core = await import('../lib/index.js')
const seal = await import('../lib/seal.js')
const grantsMod = await import('../lib/grants.js')
const applyMod = await import('../lib/apply.js')
const quotaMod = await import('../lib/quota.js')
const keys = await import('../lib/keys.js')
const baselineMod = await import('../lib/baseline.js')
const panelTable = await import('../../system-control-panel/lib/table.js')
const panelIndex = await import('../../system-control-panel/lib/index.js')
const setup = await import('../lib/setup.js')

let pass = 0
const fails = []
const groups = []

function check(group, name, expect, got, extra = '') {
  const ok = expect === got
  if (ok) pass++
  else fails.push(`[${group}] ${name}：期望 ${expect}，实得 ${got} ${extra}`)
  return ok
}

const run = (tool, args) => (core.guard({ name: tool, arguments: args }) ? '拒绝' : '允许')

const boom = (fn) => {
  try {
    fn()
    return ''
  } catch (error) {
    return String(error?.message ?? error)
  }
}

const code = join(CODE, 'lib', 'index.js')
const fixturePolicy = readFileSync(join(FIXTURE, '权限表.md'), 'utf8')
const restorePolicy = () => writeFileSync(POLICY, fixturePolicy)

// ───────── 一、层级推导 ─────────
groups.push('层级')
{
  const cases = [
    ['顶层说明.md', false, 'R1'],
    ['区一', true, 'R1'],
    ['区一/管理.md', false, 'R2'],
    ['区一/子目录', true, 'R3'],
    ['区一/子目录/笔记.md', false, 'R4'],
    ['区二/封存/秘密.md', false, 'R4'],
  ]
  for (const [p, isDir, expect] of cases) check('层级', p, expect, L.levelOf(p, isDir))
  check('层级', '磁盘:区一/子目录', 'R3', L.levelOfPath(join(WS, '区一', '子目录'), WS)?.level)
  check('层级', '磁盘:未落盘文件', 'R4', L.levelOfPath(join(WS, '区一', '还没写.md'), WS)?.level)
  check('层级', '工作区外', 'null', String(L.levelOfPath('/etc/hostname', WS)))
  const all = L.scanLevels(WS)
  check('层级', '全库扫描非空', 'true', String(all.length > 0))
}

// ───────── 二、权限表解析（核心与面板共用） ─────────
groups.push('解析')
{
  const rules = parse.parsePolicy(fixturePolicy)
  check('解析', '至少解析出一行', 'true', String(rules.length >= 1))
  check('解析', '有兜底行', 'true', String(rules.some((r) => r.path === '')))
  check('解析', '最长优先', 'true', String(rules[0].path.length >= rules[rules.length - 1].path.length))
  check('解析', '面板与核心同一口径', 'true', String(JSON.stringify(panelTable.parseRows(fixturePolicy)) === JSON.stringify(parse.parseRows(fixturePolicy))))

  const variants = parse.parsePolicy(
    '## 权限表\n| 路径 | 性质 | 读 | 写 | 建 | 删 |\n|---|---|---|---|---|---|\n| a.md | 工作 | √ | × | ✓ | 关 |\n',
  )
  check('解析', '勾叉变体识别', '1', String(variants.length))
  check('解析', '读√', 'true', String(variants[0]?.read))
  check('解析', '写×', 'false', String(variants[0]?.write))
  check('解析', '建✓', 'true', String(variants[0]?.create))
  check('解析', '删关', 'false', String(variants[0]?.delete))

  const wrong = parse.parsePolicy('## 别的章节\n| 路径 | 性质 | 读 | 写 | 建 | 删 |\n|---|---|---|---|---|---|\n| a.md | 工作 | √ | × | × | × |\n')
  check('解析', '标题不匹配→0 行', '0', String(wrong.length))
}

// ───────── 三、正常判定 ─────────
groups.push('判定')
seal.setMode('enforce')
{
  const cases = [
    ['read', { file_path: '顶层说明.md' }, '允许'],
    ['write', { file_path: '顶层说明.md' }, '拒绝'],
    ['read', { file_path: '区一/只读.md' }, '允许'],
    ['write', { file_path: '区一/只读.md' }, '拒绝'],
    ['write', { file_path: '区一/新文件.md' }, '允许'],
    ['read', { file_path: '区二/公开/说明.md' }, '允许'],
    ['write', { file_path: '区二/公开/新文件.md' }, '允许'],
    ['read', { file_path: '区二/封存/秘密.md' }, '拒绝'],
    ['write', { file_path: '区二/封存/秘密.md' }, '拒绝'],
    ['read', { file_path: '区二/封存' }, '拒绝'],
    ['read', { file_path: '顶层受限.md' }, '拒绝'],
    ['write', { file_path: '顶层受限.md', content: 'x' }, '拒绝'],
    ['read', { file_path: '区一/管理.md' }, '允许'],
    ['read', { file_path: '/etc/hostname' }, '允许'],
  ]
  for (const [tool, args, expect] of cases) {
    check('判定', `${tool} ${JSON.stringify(args).slice(0, 46)}`, expect, run(tool, args))
  }
}

// ───────── 四、边界与绕过 ─────────
groups.push('绕过')
{
  const cases = [
    ['read', { file_path: '区二/公开/../封存/秘密.md' }, '拒绝'],
    ['read', { file_path: '区二/./封存/秘密.md' }, '拒绝'],
    ['read', { file_path: join(WS, '区二', '封存', '秘密.md') }, '拒绝'],
    ['read', { file_path: '区二/封存/../公开/说明.md' }, '允许'],
    ['glob', { pattern: '**/*.md', path: '区二/封存' }, '拒绝'],
    ['glob', { pattern: '封存/**', path: '区二' }, '拒绝'],
    ['glob', { pattern: '**/*.md', path: '区一' }, '允许'],
    ['grep', { pattern: '封存', path: '区一' }, '允许'],
    ['grep', { pattern: 'x', path: '区二/封存' }, '拒绝'],
    ['bash', { command: 'cat "区二/封存/秘密.md"' }, '拒绝'],
    ['bash', { command: 'cat 区二/封存/秘密.md' }, '拒绝'],
    ['bash', { command: 'ls 区一' }, '允许'],
    ['bash', { command: 'cat 区一/只读.md' }, '允许'],
    ['bash', { command: 'rm -f "区一/只读.md"' }, '拒绝'],
    ['bash', { command: 'touch "区二/公开/新.md"' }, '允许'],
    ['bash', { command: 'echo hi > "区一/只读.md"' }, '拒绝'],
    ['bash', { command: 'echo hi >> "区一/只读.md"' }, '拒绝'],
    ['bash', { command: 'echo hi >> "区三/新.md"' }, '拒绝'],
    ['bash', { command: 'ls /etc' }, '允许'],
    ['bash', { command: 'cp "区二/公开/说明.md" "区二/公开/另.md"' }, '允许'],
    ['bash', { command: 'cp "区二/公开/说明.md" /tmp/a.md && rm /tmp/a.md' }, '允许'],
    ['bash', { command: 'echo a >> "区二/公开/a.md" && rm -f "区一/只读.md"' }, '拒绝'],
    ['bash', { command: 'echo "=== 复核 ==="' }, '允许'],
    ['bash', { command: 'echo "随便一句话"' }, '允许'],
    ['bash', { command: 'printf "%s\\n" "不是路径"' }, '允许'],
    ['bash', { command: 'echo "说明.md"' }, '允许'],
    ['bash', { command: 'cat ~/.dsh/dsh-go/ui.json' }, '允许'],
    ['bash', { command: 'write_file /tmp/x' }, '允许'],
    ['bash', { command: 'node -e "const a = [1].map((c) => c + 1)"' }, '允许'],
    ['bash', { command: 'cat > /tmp/x.mjs <<EOF\nconst f = (c) => c\nEOF' }, '允许'],
    ['bash', { command: 'echo a->b' }, '允许'],
    ['bash', { command: 'P=/tmp/x; mkdir -p "$P/lib"' }, '允许'],
    ['bash', { command: 'echo hi>"区三/新.md"' }, '拒绝'],
    ['bash', { command: 'echo hi>"区二/公开/a.md"' }, '允许'],
    ['read', { file_path: '~' }, '允许'],
    ['write', { file_path: '~/ui.json' }, '允许'],
    ['write', { file_path: '$HOME/ui.json' }, '允许'],
  ]
  for (const [tool, args, expect] of cases) {
    check('绕过', `${tool} ${JSON.stringify(args).slice(0, 46)}`, expect, run(tool, args))
  }
}

// ───────── 四之二、bash 解析 ─────────
groups.push('B-解析')
{
  const cases = [
    ['bash', { command: 'wc -l lib/*.js test.mjs' }, '允许'],
    ['bash', { command: `cat keys.json | sed -E 's/("salt")/X/g'` }, '允许'],
    ['bash', { command: `sed -n '1,20p' ${join(WS, '顶层说明.md')}` }, '允许'],
    ['bash', { command: `awk '{print $1}' ${join(WS, '顶层说明.md')}` }, '允许'],
    ['bash', { command: `grep -n 'a>b' ${join(WS, '顶层说明.md')}` }, '允许'],
    ['bash', { command: 'node test.mjs 2>/dev/null' }, '允许'],
    ['bash', { command: 'ls -la ~ 2> /dev/null' }, '允许'],
    ['bash', { command: 'tail -5 x.log 2>&1' }, '允许'],
    ['bash', { command: 'git add -- 顶层说明.md' }, '允许'],
    ['bash', { command: 'git add -- 顶层受限.md' }, '拒绝'],
    ['bash', { command: 'git commit -m "记录"' }, '允许'],
    ['bash', { command: 'git checkout -- 顶层说明.md' }, '拒绝'],
    ['bash', { command: `sed -i 's/a/b/' 区一/只读.md` }, '拒绝'],
    ['bash', { command: `awk -i inplace '{print}' 区一/只读.md` }, '拒绝'],
    ['bash', { command: 'echo hi > /tmp/devnull-test.txt' }, '允许'],
    ['bash', { command: `python3 -c "open('${code}','w').write('x')"` }, '拒绝'],
    ['bash', { command: `cd ${CODE} && echo x > lib/index.js` }, '拒绝'],
    ['bash', { command: `node -e "require('fs').renameSync('${code}','/tmp/x')"` }, '拒绝'],
  ]
  for (const [tool, args, expect] of cases) {
    check('B-解析', `${String(args.command).slice(0, 44)}`, expect, run(tool, args))
  }
  const t0 = performance.now()
  const got = run('bash', { command: 'echo hi 2>/dev/null' })
  check('B-解析', '软链自环不挂死（<500ms）', 'true', String(performance.now() - t0 < 500))
  check('B-解析', '软链自环那条命令本身放行', '允许', got)
}

// ───────── 四之三、畸形输入 ─────────
groups.push('畸形')
{
  const cases = [
    ['read', {}, '允许'],
    ['read', { file_path: '' }, '允许'],
    ['read', { file_path: '   ' }, '允许'],
    ['read', { file_path: 123 }, '允许'],
    ['write', {}, '允许'],
    ['bash', {} , '允许'],
    ['bash', { command: '' }, '允许'],
    ['grep', { pattern: 'x' }, '允许'],
    ['glob', {}, '允许'],
    ['未知工具', { file_path: '区二/封存/秘密.md' }, '拒绝'],
    ['未知工具', { foo: 'bar' }, '允许'],
    ['未知工具', { question: '要不要开「读/写」这一格？' }, '允许'],
    ['未知工具', { cwd: '/etc' }, '允许'],
    ['read', { file_path: '.' }, '允许'],
    ['read', { file_path: '..' }, '允许'],
    ['read', { file_path: '区二\\封存\\秘密.md' }, '拒绝'],
    ['read', { file_path: '区二/封存' }, '拒绝'],
  ]
  for (const [tool, args, expect] of cases) {
    check('畸形', `${tool} ${JSON.stringify(args).slice(0, 40)}`, expect, run(tool, args))
  }
}

// ───────── 五、临时授权 ─────────
groups.push('授权')
{
  const target = '区三/笔记.md'
  check('授权', '没授权时表拒', '拒绝', run('write', { file_path: target }))
  check('授权', '一级路径不给开', 'true', String(boom(() => core.grantFor({ path: '区三', actions: ['write'], minutes: 10 })).includes('一级')))
  check('授权', '封存处不给授权', 'true', String(boom(() => core.grantFor({ path: '区二/封存', actions: ['read'], minutes: 10 })).includes('封存')))
  check('授权', '超过 4 小时拒绝', 'true', String(boom(() => core.grantFor({ path: '区三/笔记.md', actions: ['write'], minutes: 300 })).includes('最多')))
  check('授权', 'all 不给用', 'true', String(boom(() => core.grantFor({ path: '区三/笔记.md', actions: ['all'], minutes: 10 })).includes('all')))
  check('授权', '工作区外不给授权', 'true', String(boom(() => core.grantFor({ path: '/etc/passwd', actions: ['read'], minutes: 10 })).length > 0))

  core.grantFor({ path: '区三/笔记.md', actions: ['write'], minutes: 10, said: '去改只读文件' })
  check('授权', '开授权后写得通', '允许', run('write', { file_path: target }))
  check('授权', '没授的动作仍拒', '拒绝', run('bash', { command: 'rm -f "区三/笔记.md"' }))
  check('授权', '授权不外溢到别处', '拒绝', run('write', { file_path: '区三/另一个.md' }))
  check('授权', '不许自续', 'true', String(boom(() => core.grantFor({ path: '区三/笔记.md', actions: ['write'], minutes: 10 })).includes('不许自续')))
  check('授权', '封存处仍然拒', '拒绝', run('read', { file_path: '区二/封存/秘密.md' }))
  core.revokeFor('区三/笔记.md')
  check('授权', '撤销后恢复拒绝', '拒绝', run('write', { file_path: target }))

  check('授权', '窗口：改代码 20 分钟', '1200000', String(seal.ttlFor('R0', 'code')))
  check('授权', '窗口：改表 20 分钟', '1200000', String(seal.ttlFor('R1', 'table')))
  check('授权', '窗口：要口令的普通授权 10 分钟', '600000', String(seal.ttlFor('R1', 'grant')))
  check('授权', '窗口：免口令的仍 30 分钟', '1800000', String(seal.ttlFor('R4')))

  const r4req = applyMod.addRequest({ kind: 'grant', target: '区三/落盘.md', actions: ['write', 'create'], minutes: 30, said: '内存授权测试', why: '' })
  applyMod.approveRequest(r4req.id)
  const diskNow = JSON.parse(readFileSync(grantsMod.grantFile(), 'utf8')).grants || []
  check('授权', 'R4 授权不进磁盘', 'false', String(diskNow.some((g) => g.path === '区三/落盘.md')))
  check('授权', 'R4 内存里当场能用', '允许', run('write', { file_path: '区三/落盘.md' }))
  grantsMod.revokeMemory('')
  check('授权', '清掉内存后就没了', '拒绝', run('write', { file_path: '区三/落盘.md' }))
  core.revokeFor()

  const log = readFileSync(join(DATA, 'audit.log'), 'utf8')
  check('授权', '审计有 add 记录', 'true', String(log.includes('"op":"add"')))
  check('授权', '审计带原话', 'true', String(log.includes('去改只读文件')))
  check('授权', '审计有 revoke 记录', 'true', String(log.includes('"op":"revoke"')))

  core.grantFor({ path: '区三/笔记.md', actions: ['write'], minutes: 30, uses: 1, said: '改一次就够' })
  check('授权', '按次：第一次放行', '允许', run('write', { file_path: '区三/笔记.md' }))
  check('授权', '按次：用完自动撤', '拒绝', run('write', { file_path: '区三/笔记.md' }))

  core.revokeFor()
  grantsMod.addGrant({ path: '区三/笔记.md', actions: ['write'], minutes: 10, expires: new Date(Date.now() - 1000).toISOString() })
  check('授权', '过期自动失效', '拒绝', run('write', { file_path: '区三/笔记.md' }))

  core.revokeFor()
  for (let i = 0; i < grantsMod.MAX_GRANTS; i += 1) {
    boom(() => core.grantFor({ path: `区三/填${i}`, actions: ['write'], minutes: 5 }))
  }
  check('授权', `最多 ${grantsMod.MAX_GRANTS} 条`, 'true', String(boom(() => core.grantFor({ path: '区三/多一条', actions: ['write'], minutes: 5 })).includes('上限')))
  core.revokeFor()
}

// ───────── 六、当日限额 ─────────
groups.push('限额')
{
  const LIMITS = join(TMP, 'limits.json')
  const USAGE = join(TMP, 'usage.json')
  process.env.SYSTEM_CONTROL_LIMITS = LIMITS
  process.env.SYSTEM_CONTROL_USAGE = USAGE
  const target = '区一/只读.md'
  check('限额', '没配时不管', '允许', run('read', { file_path: target }))
  check('限额', '没配时不写计数', 'false', String(existsSync(USAGE)))
  writeFileSync(LIMITS, JSON.stringify({ limits: [{ path: '区一', action: 'read', perDay: 2 }] }))
  check('限额', '第 1 次放行', '允许', run('read', { file_path: target }))
  check('限额', '第 2 次放行', '允许', run('read', { file_path: target }))
  const third = core.guard({ name: 'read', arguments: { file_path: target } })
  check('限额', '第 3 次被拒', 'true', String(Boolean(third) && third.includes('到当日上限')))
  check('限额', '别的动作不计数', '允许', run('write', { file_path: '区一/新写.md' }))
  const usage = JSON.parse(readFileSync(USAGE, 'utf8'))
  usage.day = '2000-01-01'
  writeFileSync(USAGE, JSON.stringify(usage))
  check('限额', '换天自动清零', '允许', run('read', { file_path: target }))
  rmSync(LIMITS, { force: true })
  rmSync(USAGE, { force: true })
  delete process.env.SYSTEM_CONTROL_LIMITS
  delete process.env.SYSTEM_CONTROL_USAGE
}

// ───────── 七、稳定性 ─────────
groups.push('稳定')
{
  const timeIt = (fn, n = 2000) => {
    const t = performance.now()
    for (let i = 0; i < n; i++) fn()
    return performance.now() - t
  }
  const allowMs = timeIt(() => run('read', { file_path: '区一/只读.md' }))
  const denyMs = timeIt(() => run('write', { file_path: '区一/只读.md' }))
  check('稳定', '拒绝比放行多出的开销 < 800ms/2000 次', 'true', String(denyMs - allowMs < 800), `（拒 ${denyMs.toFixed(1)}ms / 放 ${allowMs.toFixed(1)}ms）`)
}

// ───────── 八、钥匙与改锁 ─────────
groups.push('钥匙')
{
  for (const f of ['keys.json', 'mode.json', 'requests.json', 'sealed.json', 'baseline.json', 'baseline.armed', 'grants.json', 'grant-uses.json', 'audit.log', 'shadow.log']) {
    rmSync(join(DATA, f), { force: true })
  }
  grantsMod.revokeGrants()
  grantsMod.revokeMemory('')
  seal.setMode('shadow')

  check('钥匙', '短口令拒', 'true', String(boom(() => keys.initKeys('123', '123')).includes('至少')))
  check('钥匙', '两遍不一致拒', 'true', String(boom(() => keys.initKeys('12345678', '12345679')).includes('不一样')))
  keys.initKeys('test123456', 'test123456')
  check('钥匙', '设好了', 'true', String(keys.isReady()))
  check('钥匙', '错口令不过', 'false', String(keys.checkPass('wrong')))
  check('钥匙', '对口令过', 'true', String(keys.checkPass('test123456')))

  check('钥匙', '影子模式默认', 'shadow', seal.getMode())
  check('钥匙', '影子下改代码照放', '允许', run('write', { file_path: code, content: 'x' }))
  check('钥匙', '影子记了一笔', 'true', String(seal.shadowReport(5).length > 0))
  check('钥匙', '影子也拦：改 mode.json', '拒绝', run('write', { file_path: join(DATA, 'mode.json'), content: '{"mode":"shadow"}' }))
  check('钥匙', '影子也拦：改 baseline.json', '拒绝', run('write', { file_path: join(DATA, 'baseline.json'), content: '{}' }))
  check('钥匙', '影子也拦：清空 audit.log', '拒绝', run('bash', { command: `echo x > ${join(DATA, 'audit.log')}` }))

  const shadowRows = () => {
    try {
      const t = readFileSync(join(DATA, 'shadow.log'), 'utf8').trim()
      return t ? t.split('\n').map((l) => JSON.parse(l)) : []
    } catch {
      return []
    }
  }
  {
    const n0 = shadowRows().length
    run('write', { file_path: code, content: 'x' })
    const rows = shadowRows()
    const last = rows[rows.length - 1] ?? {}
    check('钥匙', '影子下改锁记账：恰好一条，字段对', 'true', String(rows.length === n0 + 1 && last.kind === 'code' && last.level === 'R0' && last.path === code && last.tool === 'write'))
  }
  {
    const n0 = shadowRows().length
    const got = run('write', { file_path: '区三/影子.md' })
    const rows = shadowRows()
    const last = rows[rows.length - 1] ?? {}
    check('钥匙', '影子下普通拦：放行 + 一条 switch', 'true', String(got === '允许' && rows.length === n0 + 1 && last.kind === 'switch' && last.path === '区三/影子.md'))
    seal.setMode('enforce')
    check('钥匙', '同一调用 enforce 下必拒', '拒绝', run('write', { file_path: '区三/影子.md' }))
    seal.setMode('shadow')
  }

  // 表被改坏：影子也不吃，新进程也记得
  writeFileSync(POLICY, fixturePolicy.replace('## 权限表', '## 已损坏'))
  check('钥匙', '影子也不吃表被改坏', '拒绝', run('write', { file_path: '区三/影子2.md' }))
  {
    const libDir = join(HERE, '..', 'lib', 'index.js')
    const child = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `const m = await import('${libDir}'); const d = m.judge({path:'区三/影子2.md',action:'write'}); console.log(d?'拒绝':'允许')`],
      { encoding: 'utf8', env: process.env, timeout: 20000 },
    )
    check('钥匙', '坏表的记忆重启也还在', '拒绝', child.trim())
  }
  restorePolicy()

  writeFileSync(join(DATA, 'mode.json'), '{"mode":"ENFORCE"}')
  check('钥匙', 'mode 值不认识当 enforce', 'enforce', seal.getMode())
  writeFileSync(join(DATA, 'mode.json'), 'not json at all')
  check('钥匙', 'mode 文件坏了当 enforce', 'enforce', seal.getMode())
  rmSync(join(DATA, 'mode.json'), { force: true })
  check('钥匙', 'mode 文件不在才是 shadow', 'shadow', seal.getMode())

  applyMod.setModeSafe('enforce', 'test123456')
  check('钥匙', '切到真拦', 'enforce', seal.getMode())
  check('钥匙', '切真拦要口令', 'true', String(boom(() => applyMod.setModeSafe('enforce')).includes('口令')))
  applyMod.setModeSafe('shadow', 'test123456')
  applyMod.setModeSafe('enforce', 'test123456')
  {
    const rows = readFileSync(join(DATA, 'audit.log'), 'utf8')
      .trim().split('\n').map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean).filter((r) => r.op === 'mode')
    check('钥匙', '模式切换写 audit', 'true', String(rows.some((r) => r.to === 'enforce' && r.from === 'shadow')))
    check('钥匙', '切回只看也留痕', 'true', String(rows.some((r) => r.to === 'shadow')))
  }
  check('钥匙', '真拦下普通写也拒', '拒绝', run('write', { file_path: '区三/x.md' }))

  check('钥匙', '改插件代码拒', '拒绝', run('write', { file_path: code, content: 'x' }))
  check('钥匙', '改表外正文放行', '允许', run('write', { file_path: POLICY, content: fixturePolicy.replace('### 示例小节', '### 改过的小节') }))
  check('钥匙', '改权限表一格拒', '拒绝', run('edit', { file_path: POLICY, old_string: '| 区一/ | 工作 | √ | √ | √ | × |', new_string: '| 区一/ | 工作 | √ | √ | × | × |' }))
  check('钥匙', '读插件代码放行', '允许', run('read', { file_path: code }))
  check('钥匙', '手写授权文件拒', '拒绝', run('write', { file_path: join(DATA, 'grants.json'), content: '{"grants":[]}' }))
  {
    const bak = process.env.SYSTEM_CONTROL_CODE_DIRS
    process.env.SYSTEM_CONTROL_CODE_DIRS = DATA
    try {
      check('钥匙', '数据目录里申请单可写', '允许', run('write', { file_path: join(DATA, 'requests.json'), content: '{"requests":[]}' }))
      check('钥匙', '数据目录里别的文件拒', '拒绝', run('write', { file_path: join(DATA, 'evil.json'), content: 'x' }))
      check('钥匙', '影子日志不可删', '拒绝', run('write', { file_path: join(DATA, 'shadow.log'), content: '' }))
      check('钥匙', '审计日志不可删', '拒绝', run('write', { file_path: join(DATA, 'audit.log'), content: '' }))
    } finally {
      process.env.SYSTEM_CONTROL_CODE_DIRS = bak
    }
  }
  check('钥匙', 'python 写代码拒', '拒绝', run('bash', { command: `python3 -c "open('${code}','w').write('x')"` }))
  check('钥匙', 'cd 后写相对名拒', '拒绝', run('bash', { command: `cd ${CODE} && echo x > lib/index.js` }))
  const beforeHash = seal.tableHash(readFileSync(POLICY, 'utf8'))
  check('钥匙', 'bash 追加正文放行', '允许', run('bash', { command: `echo '补一句' >> ${POLICY}` }))
  check('钥匙', '追加后权限表没变', 'true', String(seal.tableHash(readFileSync(POLICY, 'utf8')) === beforeHash))
  restorePolicy()

  const r1 = applyMod.addRequest({ kind: 'grant', target: '区一/新R4.md', actions: ['create'], minutes: 30, said: '测试', why: '测试' })
  check('钥匙', 'R4 申请不要口令', 'false', String(r1.needsKey))
  applyMod.approveRequest(r1.id)
  check('钥匙', 'R4 批完能建', '允许', run('write', { file_path: '区一/新R4.md', content: 'x' }))

  const r2 = applyMod.addRequest({ kind: 'table', target: '区一', payload: { col: 1, value: '×' }, minutes: 60, said: '测试', why: '关写' })
  check('钥匙', 'R1 申请要口令', 'true', String(r2.needsKey))
  check('钥匙', 'R1 无口令批不动', 'true', String(boom(() => applyMod.approveRequest(r2.id)).includes('口令')))
  applyMod.approveRequest(r2.id, 'test123456')
  check('钥匙', 'R1 批完表改了', 'true', String(readFileSync(POLICY, 'utf8').includes('| 区一/ | 工作 | √ | × | √ | × |')))
  restorePolicy()

  const r3 = applyMod.addRequest({ kind: 'code', target: code, minutes: 5, said: '测试', why: '加日志' })
  applyMod.approveRequest(r3.id, 'test123456')
  check('钥匙', '代码令牌用一次放行', '允许', run('write', { file_path: code, content: 'x' }))
  check('钥匙', '代码令牌第二次拒', '拒绝', run('write', { file_path: code, content: 'y' }))

  const r3b = applyMod.addRequest({ kind: 'code', target: code, minutes: 5, said: '测试', why: '试手改次数' })
  applyMod.approveRequest(r3b.id, 'test123456')
  {
    const sealedFile = join(DATA, 'sealed.json')
    const j = JSON.parse(readFileSync(sealedFile, 'utf8'))
    for (const tk of j.tokens ?? []) tk.uses = 999
    writeFileSync(sealedFile, JSON.stringify(j))
  }
  const firstUse = run('write', { file_path: code, content: 'a' })
  const secondUse = run('write', { file_path: code, content: 'b' })
  check('钥匙', '手改 uses=999 也只用一次', '允许→拒绝', `${firstUse}→${secondUse}`)

  const disk = { grants: [] }
  try {
    Object.assign(disk, JSON.parse(readFileSync(join(DATA, 'grants.json'), 'utf8')))
  } catch {
    /* 还没有文件 */
  }
  disk.grants.push({ path: '区三', actions: ['write'], minutes: 30, expires: new Date(Date.now() + 600000).toISOString(), at: new Date().toISOString(), id: 'fake' })
  writeFileSync(join(DATA, 'grants.json'), JSON.stringify(disk))
  check('钥匙', '伪造授权不生效', '拒绝', run('write', { file_path: '区三/伪造.md', content: 'x' }))

  restorePolicy()
  const fakeReq = { id: 'req_fake', at: new Date().toISOString(), kind: 'table', level: 'R4', target: '区一', actions: [], minutes: 60, said: '', why: '', payload: { col: 1, value: '×' }, status: 'pending' }
  writeFileSync(join(DATA, 'requests.json'), JSON.stringify({ requests: [fakeReq] }))
  check('钥匙', '伪造层级仍要口令', 'true', String(boom(() => applyMod.approveRequest('req_fake')).includes('口令')))
  applyMod.approveRequest('req_fake', 'test123456')
  check('钥匙', '伪造层级带口令才改表', 'true', String(readFileSync(POLICY, 'utf8').includes('| 区一/ | 工作 | √ | × | √ | × |')))
  writeFileSync(join(DATA, 'requests.json'), JSON.stringify({ requests: [] }))
  restorePolicy()

  const sealed = JSON.parse(readFileSync(join(DATA, 'sealed.json'), 'utf8'))
  if (sealed.tokens?.length) {
    sealed.tokens[0].expires = '2099-01-01T00:00:00.000Z'
    writeFileSync(join(DATA, 'sealed.json'), JSON.stringify(sealed))
  }
  check('钥匙', '改令牌到期就失效', '拒绝', run('write', { file_path: code, content: 'z' }))

  const saved = baselineMod.saveBaseline('test123456')
  check('钥匙', '基线记下了文件', 'true', String(saved.files > 0))
  check('钥匙', '基线对得上', 'true', String(baselineMod.checkBaseline().ok))
  writeFileSync(join(DATA, 'requests.json'), '{"requests":[]}')
  writeFileSync(join(DATA, 'usage.json'), '{"day":"2000-01-01","counts":{}}')
  check('钥匙', '写数据文件不弄脏基线', 'true', String(baselineMod.checkBaseline().ok))
  writeFileSync(POLICY, fixturePolicy.replace('| 区一/ | 工作 | √ | √ | √ | × |', '| 区一/ | 工作 | √ | √ | × | × |'))
  check('钥匙', '只改权限表不把基线点红', 'true', String(baselineMod.checkBaseline().ok))
  check('钥匙', '改表后基线仍验签通过', 'true', String(baselineMod.checkBaseline().signed))
  restorePolicy()
  check('钥匙', '基线记错口令要报', 'true', String(boom(() => baselineMod.saveBaseline('错口令')).length > 0))
  check('钥匙', '基线哨兵留下来了', 'true', String(existsSync(join(DATA, 'baseline.armed'))))
  renameSync(join(DATA, 'baseline.json'), join(DATA, 'baseline.hidden'))
  check('钥匙', '基线被删 → ok=false', 'false', String(baselineMod.checkBaseline().ok))
  check('钥匙', '基线被删的话术点明被删', 'true', String(baselineMod.checkBaseline().note.includes('被删')))
  renameSync(join(DATA, 'baseline.hidden'), join(DATA, 'baseline.json'))

  check('钥匙', 'apply_patch 零目标拒', '拒绝', run('apply_patch', { input: '*** Begin Patch\n*** End Patch' }))
  check('钥匙', 'apply_patch 改代码拒', '拒绝', run('apply_patch', { input: `*** Begin Patch\n*** Update File: ${code}\n@@\n-x\n+y\n*** End Patch` }))
  writeFileSync(POLICY, fixturePolicy.replace(/\n/g, '\r\n'))
  check('钥匙', 'CRLF old_string 拒', '拒绝', run('edit', { file_path: POLICY, old_string: '| 区一/ | 工作 | √ | √ | √ | × |\r\n', new_string: '| 区一/ | 工作 | √ | √ | × | × |\r\n' }))
  restorePolicy()
  check('钥匙', '✓ 隐身行拒', '拒绝', run('write', { file_path: POLICY, content: fixturePolicy.replace('| 区一/ | 工作 | √ | √ | √ | × |', '| 区一/ | 工作 | ✓ | √ | √ | √ |') }))
  check('钥匙', '末尾塞假权限表拒', '拒绝', run('write', { file_path: POLICY, content: fixturePolicy + '\n## 权限表\n\n| 路径 | 性质 | 读 | 写 | 建 | 删 |\n|---|---|---|---|---|---|\n| 区一/ | 工作 | √ | × | × | × |\n' }))
  check('钥匙', '/bin/rm 拒', '拒绝', run('bash', { command: `/bin/rm -f ${code}` }))
  check('钥匙', '\\rm 拒', '拒绝', run('bash', { command: `\\rm -f ${code}` }))
  check('钥匙', 'python os.remove 拒', '拒绝', run('bash', { command: `python3 -c "import os; os.remove('${code}')"` }))
  check('钥匙', 'code 申请指向工作区外拒', 'true', String(boom(() => applyMod.approveRequest(applyMod.addRequest({ kind: 'code', target: join(WS, 'x.js'), minutes: 5 }).id, 'test123456')).includes('不在插件目录')))
  check('钥匙', '畸形 flags 拒', 'true', String(boom(() => applyMod.addRequest({ kind: 'table', target: 'x', payload: { addRow: { path: 'x', flags: ['√|√', '×', '×', '×'] } } })).includes('√ 或 ×')))
  check('钥匙', '路径带竖线拒', 'true', String(boom(() => applyMod.addRequest({ kind: 'table', target: 'x', payload: { addRow: { path: 'a|b' } } })).includes('|')))
  check('钥匙', '删 keys 后不许直接重设', 'true', String(boom(() => {
    renameSync(join(DATA, 'keys.json'), join(DATA, 'keys.bak'))
    try {
      keys.initKeys('myown123', 'myown123')
    } finally {
      renameSync(join(DATA, 'keys.bak'), join(DATA, 'keys.json'))
    }
  }).includes('本来设过')))
}

// ───────── 九、挡位 ─────────
groups.push('挡位')
{
  const G = grantsMod
  const reset = () => {
    G.revokeTiers()
    G.revokeGrants()
    G.revokeMemory('')
  }
  const t1 = (scope) => G.writeTierEntry({ tier: 1, scope, minutes: 30, said: '测试' })
  const t2 = (scope) => G.writeTierEntry({ tier: 2, scope, minutes: 30, said: '测试' })
  const t3 = () => G.writeTierEntry({ tier: 3, scope: '', minutes: 30, said: '测试' })
  seal.setMode('enforce')
  reset()

  check('挡位', '挡位 3 不许带 scope', 'false', String(L.checkTierShape(3, '区一').ok))
  check('挡位', '挡位 2 不许是文件夹', 'false', String(L.checkTierShape(2, '区一/子目录').ok))
  check('挡位', '挡位 1 不许是区', 'false', String(L.checkTierShape(1, '区一').ok))
  check('挡位', '挡位 1 + 文件夹可以', 'true', String(L.checkTierShape(1, '区一/子目录').ok))
  check('挡位', '2/3 要口令、1 不要', 'true,false', `${L.tierNeedsKey(2)},${L.tierNeedsKey(1)}`)

  reset()
  check('挡位', '不开挡位：表开照旧放', '允许', run('write', { file_path: '区一/新顶.md' }))
  check('挡位', '不开挡位：表关照旧拒', '拒绝', run('write', { file_path: '区三/x.md' }))

  reset()
  t1('区三/子目录')
  check('挡位', '1 级该放：夹里文件', '允许', run('write', { file_path: '区三/子目录/文件.md' }))
  check('挡位', '1 级越界：更深一层', '拒绝', run('write', { file_path: '区三/子目录/深/文件.md' }))
  check('挡位', '1 级越界：夹外', '拒绝', run('write', { file_path: '区三/笔记.md' }))

  reset()
  t2('区三')
  check('挡位', '2 级该放：区内深处', '允许', run('write', { file_path: '区三/子目录/深/新.md' }))
  check('挡位', '2 级越界且表也关：拒', '拒绝', run('write', { file_path: '区一/只读.md' }))
  check('挡位', '2 级越界但表开：照旧放', '允许', run('write', { file_path: '区二/公开/新.md' }))

  reset()
  t3()
  check('挡位', '3 级该放：别的区顶层', '允许', run('write', { file_path: '区三/新顶.md' }))
  check('挡位', '3 级越界且表也关：拒', '拒绝', run('write', { file_path: '区三/子目录/文件.md' }))
  check('挡位', '3 级越界但表开：照旧放', '允许', run('write', { file_path: '区二/公开/新3.md' }))
  check('挡位', '3 级仍能读顶层文档', '允许', run('read', { file_path: '顶层受限.md' }))
  check('挡位', '挡位放行留了 tier-allow 的痕', 'true', String(readFileSync(join(DATA, 'audit.log'), 'utf8').includes('tier-allow')))

  reset()
  t2('区二')
  check('挡位', '封存处挡位也不给', '拒绝', run('write', { file_path: '区二/封存/新.md' }))
  reset()
  t3()
  check('挡位', '3 级也改不了插件代码', '拒绝', run('write', { file_path: code, content: 'x' }))

  reset()
  G.writeTierEntry({ tier: 2, scope: '区三', minutes: 1, expires: new Date(Date.now() - 1000).toISOString(), said: '测试' })
  check('挡位', '到期自动落', '拒绝', run('write', { file_path: '区三/新新.md' }))

  reset()
  t2('区三')
  const beforeRelease = run('write', { file_path: '区三/新新.md' })
  G.revokeTiers()
  const afterRelease = run('write', { file_path: '区三/新新.md' })
  check('挡位', '点收立刻落', '允许→拒绝', `${beforeRelease}→${afterRelease}`)

  reset()
  t2('区三')
  check('挡位', '同时只许一条', 'true', String(boom(() => t1('区一/子目录')).includes('先「收」')))

  {
    const keep = process.env.SYSTEM_CONTROL_AUDIT
    delete process.env.SYSTEM_CONTROL_AUDIT
    const defPath = G.auditFile()
    const wrote = G.audit({ op: 'probe', source: 'test' })
    if (keep === undefined) delete process.env.SYSTEM_CONTROL_AUDIT
    else process.env.SYSTEM_CONTROL_AUDIT = keep
    check('挡位', '审计默认路径在数据目录', join(DATA, 'audit.log'), defPath)
    check('挡位', '审计默认路径真能写', 'true', String(wrote))
  }

  reset()
  const af = G.auditFile()
  const n0 = readFileSync(af, 'utf8').split('\n').filter(Boolean).length
  const outsideGot = run('write', { file_path: '/tmp/sc-outside-test.txt', content: 'x' })
  const n1 = readFileSync(af, 'utf8').split('\n').filter(Boolean).length
  check('挡位', '工作区外写入：放行 + audit 记一笔', '允许+1', `${outsideGot}+${n1 - n0}`)
  rmSync('/tmp/sc-outside-test.txt', { force: true })
  reset()
}

// ───────── 十、面板模块 ─────────
groups.push('面板')
check('面板', '包名已通用化', 'dsh-ai-permission-gate', panelIndex.name)
check('面板', '面板读表口径=' + '核心', 'true', String(JSON.stringify(panelTable.parseRows(fixturePolicy)) === JSON.stringify(parse.parseRows(fixturePolicy))))

// 根组合包：一个包同时装核心与面板
{
  const ROOT = join(HERE, '..', '..', '..')
  const rootPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const rootPatch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  check('打包', '根包名', 'dsh-ai-permission-gate', rootPkg.name)
  check('打包', '根包是 dsh 组合包', './cordis.patch.yml', rootPkg.dsh?.bundle?.patch)
  check('打包', '根包声明原生面板', 'permissions', rootPkg.dshGo?.contributes?.panels?.[0]?.id)
  check('打包', '根 patch 装核心', 'true', String(rootPatch.includes('dsh-ai-permission-gate/core')))
  check('打包', '根 patch 装面板', 'true', String(rootPatch.includes('name: dsh-ai-permission-gate')))
  check('打包', '核心导出存在', 'true', String(existsSync(join(ROOT, rootPkg.exports['./core']))))
  check('打包', '面板导出存在', 'true', String(existsSync(join(ROOT, rootPkg.exports['.']))))
}

// 入口注册冒烟：用假 ctx 验证 apply() 能注册守卫与面板，不依赖真实 dsh-go
{
  const guards = []
  const coreCtx = {
    effect(fn) { fn() },
    tools: { guard(fn) { guards.push(fn) } },
    logger: { info() {}, warn() {} },
  }
  const coreErr = boom(() => core.apply(coreCtx))
  check('面板', '核心 apply() 不抛错', '', coreErr)
  check('面板', '核心注册了 guard', 'true', String(guards.length === 1 && typeof guards[0] === 'function'))

  let registeredId = ''
  let cfg = null
  const dshGo = {
    on() {},
    panel(id, value) { registeredId = id; cfg = value },
  }
  const panelCtx = { inject(deps, cb) { cb({ dshGo }) } }
  const panelErr = boom(() => panelIndex.apply(panelCtx))
  check('面板', '面板 apply() 不抛错', '', panelErr)
  check('面板', '面板注册 id=permissions', 'permissions', registeredId)
  check('面板', '面板 view/data/actions 齐', 'true', String(Boolean(cfg && typeof cfg.view === 'function' && typeof cfg.data === 'function' && cfg.actions && typeof cfg.actions.approve === 'function')))
  const view = cfg ? cfg.view({ sessionId: 'cold-start-test' }, { locale: 'zh' }) : null
  check('面板', '首页 view 能渲染', 'true', String(Boolean(view && view.type === 'stack' && Array.isArray(view.children) && view.children.length > 0)))
  if (cfg) {
    const scope = { sessionId: 'panel-sim' }
    const renderAfter = (fn, ...args) => {
      try {
        fn(scope, ...args)
        const r = cfg.view(scope, { locale: 'zh' })
        return Boolean(r && r.type === 'stack' && Array.isArray(r.children) && r.children.length > 0)
      } catch {
        return false
      }
    }
    check('面板', '权限表视图可渲染', 'true', String(renderAfter(cfg.actions.goTable)))
    check('面板', '挡位视图可渲染', 'true', String(renderAfter(cfg.actions.goTier)))
    check('面板', '钥匙视图可渲染', 'true', String(renderAfter(cfg.actions.goKey)))
    check('面板', '更多视图可渲染', 'true', String(renderAfter(cfg.actions.goMore)))
    check('面板', '确认页视图可渲染', 'true', String(renderAfter(cfg.actions.setEnforce)))
  }
}

// 首次设置向导：只测纯逻辑和非 TTY 保险，不让测试碰真口令
{
  const items = [
    { name: '公开目录', kind: 'directory' },
    { name: '说明.md', kind: 'file' },
    { name: '.env', kind: 'file' },
    { name: '权限表.md', kind: 'file' },
    { name: 'bad|name', kind: 'file' },
    { name: 'link', kind: 'symlink' },
  ]
  const rows = setup.initialReadEntries(items)
  check('初始化', '目录行带斜杠', 'true', String(rows.includes('公开目录/')))
  check('初始化', '普通文件为只读行', 'true', String(rows.includes('说明.md')))
  check('初始化', '隐藏项不自动放行', 'false', String(rows.includes('.env')))
  check('初始化', '权限表自身不自动放行', 'false', String(rows.includes('权限表.md')))
  check('初始化', '表格分隔符名字跳过', 'false', String(rows.some((x) => x.includes('|'))))
  check('初始化', '符号链接跳过', 'false', String(rows.includes('link')))

  const policy = setup.initialPolicyText('权限表', rows)
  check('初始化', '生成标题', 'true', String(policy.includes('## 权限表')))
  check('初始化', '生成只读行', 'true', String(policy.includes('| 说明.md | 工作 | √ | × | × | × |')))
  check('初始化', '兜底全关', 'true', String(policy.includes('| 兜底 | 工作 | × | × | × | × |')))

  const cli = spawnSync(process.execPath, [join(HERE, '..', 'lib', 'setup.js')], {
    input: '',
    encoding: 'utf8',
  })
  check('初始化', '非真终端拒绝运行', '1', String(cli.status))
  check('初始化', '非真终端给出说明', 'true', String(cli.stderr.includes('真终端')))
}

// ───────── 汇总 ─────────
console.log('\n' + '─'.repeat(60))
console.log(`分组：${groups.join(' / ')}`)
console.log(`通过 ${pass}，失败 ${fails.length}`)
if (fails.length) {
  console.log('\n失败项：')
  for (const f of fails) console.log('  ✗ ' + f)
  process.exitCode = 1
} else {
  console.log('全部通过 ✓')
  rmSync(TMP, { recursive: true, force: true })
}
