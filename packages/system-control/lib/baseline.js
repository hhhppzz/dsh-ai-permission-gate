// 系统控制 · 篡改自检
//
// 干什么：记下「插件代码长什么样」，之后每次比对。
// 对不上就在面板亮红字——不是拦住，是让你看见有人动过。
//
// 基线本身也带签名：
//   AI 改了 lib/index.js → 它改不了签名（没口令）→ 基线对不上 → 报警
//   AI 干脆把 baseline.json 也改了 → 签名验不过 → 同样报警（不会因为"基线被改"就放行）
//
// 基线只盯插件代码，不盯权限表：
//   改表本来就要口令 / 留 audit，面板上随手点开关不该把基线点红；
//   表有自己的口令门和留痕，拿它进基线只会天天误报。
//
// 什么时候更新基线：只有「你批准改代码」的那一次、由插件自己重算并签名。
// AI 手动跑脚本重算 = 没签名 = 报警。这是故意的。

import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { codeDirs } from './seal.js'
import { canonical, dataDir, isReady, signWith, verifyWith } from './keys.js'
import { baselineWatchDirs } from './paths.js'

/** 基线覆盖的文件：插件目录里的代码和清单。 */
const WATCH_NAMES = ['package.json', 'cordis.patch.yml']

/**
 * 插件数据文件：它们跟代码住在同一个目录里，但**不是代码**。
 * 基线只该盯「代码有没有被人改」，不该盯「今天用了几次读写」。
 */
const DATA_FILES = new Set([
  'keys.json',
  'mode.json',
  'requests.json',
  'sealed.json',
  'grants.json',
  'grant-uses.json',
  'limits.json',
  'usage.json',
  'baseline.json',
  'baseline.armed',
  'table-rows.json',
  'shadow.log',
  'audit.log',
])
const WATCH_EXT = /\.(js|mjs|cjs|json|yml|yaml)$/

export function baselineFile() {
  return process.env.SYSTEM_CONTROL_BASELINE || join(dataDir(), 'baseline.json')
}

/**
 * 哨兵：记过一次基线就留一枚 `baseline.armed`。
 */
export function armedFile() {
  return process.env.SYSTEM_CONTROL_BASELINE_ARMED || join(dataDir(), 'baseline.armed')
}

function sha256File(file) {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex')
  } catch {
    return ''
  }
}

/** 递归列出目录里的代码文件。 */
function listCodeFiles(dir) {
  const out = []
  const walk = (d) => {
    let entries = []
    try {
      entries = readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue
      const full = join(d, e.name)
      if (e.isDirectory()) walk(full)
      else if (WATCH_EXT.test(e.name) && !DATA_FILES.has(e.name)) out.push(full)
    }
  }
  walk(dir)
  return out
}

/** 现在盘上的插件代码，算一份基线出来（不带签名）。 */
export function computeBaseline() {
  const files = {}
  for (const dir of codeDirs()) {
    for (const name of WATCH_NAMES) {
      const file = join(dir, name)
      const hash = sha256File(file)
      if (hash) files[file] = hash
    }
    for (const sub of baselineWatchDirs()) {
      for (const file of listCodeFiles(join(dir, sub))) files[file] = sha256File(file)
    }
    // 插件根目录下直接放着的代码 / 配置也得盯（新加一个 .mjs 不该溜过去）
    for (const file of listRootFiles(dir)) files[file] = sha256File(file)
  }
  return { v: 2, at: new Date().toISOString(), files }
}

/** 插件根目录（不进子目录）里的代码文件。 */
function listRootFiles(dir) {
  const out = []
  let entries = []
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.isDirectory()) continue
    if (!WATCH_EXT.test(e.name) || DATA_FILES.has(e.name)) continue
    if (WATCH_NAMES.includes(e.name)) continue // 上面已经算过
    out.push(join(dir, e.name))
  }
  return out
}

/** 读基线（不验签，面板要先能把东西显示出来）。 */
export function loadBaseline() {
  try {
    const data = JSON.parse(readFileSync(baselineFile(), 'utf8'))
    if (!data || typeof data !== 'object') return null
    return data
  } catch {
    return null
  }
}

/** 存基线：必须带口令签名。没签名的不算基线（等于没设）。 */
export function saveBaseline(pass) {
  if (!isReady()) throw new Error('还没设口令，先把口令设了')
  const base = computeBaseline()
  const sig = signWith(pass, canonical(base))
  const file = baselineFile()
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ ...base, sig }, null, 2) + '\n')
  // 哨兵：光有基线文件不够——文件被删掉和从没建过，看起来一样。留一枚硬币在原地。
  try {
    writeFileSync(armedFile(), JSON.stringify({ at: base.at, files: Object.keys(base.files).length }) + '\n')
  } catch {
    // 哨兵写不下不算失败，基线本身已经落地了
  }
  return { files: Object.keys(base.files).length }
}

/**
 * 比对。
 * @returns {{ok: boolean, changed: string[], tableChanged: boolean, signed: boolean, at: string, note: string}}
 */
export function checkBaseline() {
  const base = loadBaseline()
  if (!base) {
    // 有哨兵没基线 = 基线被人删了，红字报警；两样都没有 = 真没记过，黄字提示。
    const armed = existsSync(armedFile())
    return {
      ok: !armed,
      changed: armed ? ['baseline.json（被删了）'] : [],
      tableChanged: false,
      signed: false,
      at: '',
      note: armed
        ? '🔴 基线被删了（哨兵还在）。要么在终端重记一次，要么查是谁删的。'
        : isReady()
          ? '还没记基线：在终端跑 node lib/baseline.js save'
          : '还没设口令',
    }
  }
  if (!base.files || typeof base.files !== 'object') {
    return { ok: false, changed: [], tableChanged: false, signed: false, at: '', note: '基线文件内容不对，重设一次' }
  }

  // v1 的签名里带 table；v2 起不带。旧基线照样验签，但不再拿表去比。
  const payload =
    base.table === undefined
      ? { v: base.v, at: base.at, files: base.files }
      : { v: base.v, at: base.at, files: base.files, table: base.table }
  const signed = verifyWith(canonical(payload), base.sig)
  const now = computeBaseline()
  const changed = []

  for (const [file, hash] of Object.entries(base.files ?? {})) {
    const live = sha256File(file)
    if (!live) changed.push(`${file}（不见了）`)
    else if (live !== hash) changed.push(file)
  }
  for (const file of Object.keys(now.files)) {
    if (!(file in (base.files ?? {}))) changed.push(`${file}（新加的）`)
  }

  return {
    ok: signed && changed.length === 0,
    changed,
    tableChanged: false,
    signed,
    at: String(base.at ?? ''),
    note: signed ? '' : '基线没有有效签名（有人重算过基线，或者签名被改坏）',
  }
}

// ───────── 命令行 ─────────
// node lib/baseline.js check     看现在对不对
// node lib/baseline.js save      记一份新基线（在真终端里输口令）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd] = process.argv.slice(2)
  try {
    if (cmd === 'check') {
      console.log(JSON.stringify(checkBaseline(), null, 2))
    } else if (cmd === 'save') {
      if (!process.stdin.isTTY) throw new Error('这条要在真终端里手敲（管道和脚本会被拒）')
      const { createInterface } = await import('node:readline/promises')
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      let pass = ''
      try {
        pass = await rl.question('口令：')
      } finally {
        rl.close()
      }
      console.log(JSON.stringify(saveBaseline(pass), null, 2))
    } else {
      console.log('用法：node lib/baseline.js check | save')
      process.exitCode = 2
    }
  } catch (error) {
    console.error(String(error?.message ?? error))
    process.exitCode = 1
  }
}
