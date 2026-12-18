// 系统控制 · 临时授权
//
// 人点头之后写一条带过期时间的授权，只在权限表拒绝时才起作用；
// 到点自动失效，不用记着关。别的路径照旧锁死。
//
// 两层：
//   磁盘层 —— grants.json，每条带签名。设了口令之后，没签名的条目一律不认
//            （AI 手写一条进去也白写，它签不出来）。
//   内存层 —— R3/R4 的授权（文件夹、单文件）不落盘，只在当前进程里活着。
//            这样「点准就生效」不用输口令；重启即失，反正本来只有 30 分钟。
//
//   「插件目录是 R0，AI 写不进来」这个前提只在工具路径成立；
//   用 /tmp 脚本进程内写文件，门禁看不见 —— 而签名层本来就是为了防这个。
//   所以退回内存层：重启后重批一次，比让授权表变成「谁写谁算」好。
//
// 四条硬限制（缺一条这层就形同虚设）：
//   1. 封存永不自动 —— 表里点名且「读 ×」的路径，授权一律无效（由 index.js 判，见 isSealed）
//   2. 不许开父目录 —— 一级路径（区根、顶层文件）不许授权，只能授到具体文件夹/文件
//   3. 不许自续 —— 同一条没过期就不许再写；同时最多 MAX_GRANTS 条；单条 ≤ MAX_MINUTES 分钟
//
// 文件在数据目录：grants.json 与 audit.log（工作区外，不被自己的权限表拦）。
// 可用环境变量 SYSTEM_CONTROL_GRANTS / SYSTEM_CONTROL_AUDIT 覆盖，测试用。

import { readFileSync, writeFileSync, appendFileSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { isReady, verifyWith } from './keys.js'
import { dataDir } from './paths.js'
import { checkTierShape, tierLabel, tierNeedsKey } from './levels.js'

export const MAX_GRANTS = 100
export const MAX_MINUTES = 240
/** 默认时长（分钟）——「按时间」那种授权用这个。 */
export const DEFAULT_MINUTES = 30
/** 一条授权最多能用几次——「按次」那种授权用这个。 */
export const MAX_USES = 20

export const ACTIONS = ['read', 'write', 'create', 'delete']

export function grantFile() {
  return process.env.SYSTEM_CONTROL_GRANTS || join(dataDir(), 'grants.json')
}
/** 「按次授权」已经用掉几次。单独存，不进签名（用了就变的东西没法签）。 */
export function usesFile() {
  return process.env.SYSTEM_CONTROL_USES || join(dataDir(), 'grant-uses.json')
}

function readUses() {
  try {
    const j = JSON.parse(readFileSync(usesFile(), 'utf8'))
    return j && typeof j === 'object' ? j : {}
  } catch {
    return {}
  }
}

function writeUses(map) {
  try {
    mkdirSync(dirname(usesFile()), { recursive: true })
    writeFileSync(usesFile(), JSON.stringify(map, null, 2) + '\n')
  } catch {
    // 写不进去就先按内存算，下次启动会归零（代价：那条按次授权可能多放一次）
  }
}

/**
 * 用掉一次「按次授权」。到了上限就把这条授权撤掉。
 * @returns {{left: number, revoked: boolean}}
 */
export function consumeGrant(grant) {
  const total = Number(grant?.uses ?? 0)
  if (!Number.isFinite(total) || total <= 0) return { left: Infinity, revoked: false }
  const id = String(grant.id ?? grant.path ?? '')
  const map = readUses()
  const used = Number(map[id] ?? 0) + 1
  map[id] = used
  writeUses(map)
  audit({ op: 'use', path: grant.path, actions: grant.actions, uses: `${used}/${total}`, id })
  if (used >= total) {
    revokeGrants(grant.path)
    return { left: Math.max(0, total - used), revoked: true }
  }
  return { left: total - used, revoked: false }
}

export function auditFile() {
  // 审计文件统一走 dataDir()，不自己拼插件目录。
  return process.env.SYSTEM_CONTROL_AUDIT || join(dataDir(), 'audit.log')
}

/** 丢掉过期条目。没有 expires 的一律不认——不许有永久授权。 */
export function liveGrants(list, now = Date.now()) {
  if (!Array.isArray(list)) return []
  return list.filter((g) => {
    if (!g || typeof g.path !== 'string') return false
    const t = Date.parse(g.expires ?? '')
    return Number.isFinite(t) && t > now
  })
}

// ───────── 内存层（R3/R4 免口令授权） ─────────

/** 只在当前进程里活着的授权。重启即空。 */
const memory = []

/** 加一条内存授权（只给面板批准 R3/R4 用）。 */
export function addMemoryGrant(entry) {
  const clean = {
    path: String(entry.path).replace(/\/+$/, ''),
    actions: Array.isArray(entry.actions) ? entry.actions : [],
    minutes: Number(entry.minutes ?? DEFAULT_MINUTES),
    expires: String(entry.expires),
    at: String(entry.at ?? new Date().toISOString()),
    id: String(entry.id ?? ''),
    uses: Number(entry.uses ?? 0) || 0,
    said: String(entry.said ?? '').slice(0, 200),
    source: 'human',
    memory: true,
  }
  memory.push(clean)
  audit({ op: 'add', path: clean.path, actions: clean.actions, minutes: clean.minutes, said: clean.said, source: 'human-memory' })
  return clean
}

/** 内存层里活着的条目。 */
export function memoryGrants(now = Date.now()) {
  const alive = liveGrants(memory, now)
  memory.length = 0
  memory.push(...alive)
  return alive
}

/** 撤掉内存层里某条（或全部）。 */
export function revokeMemory(path) {
  const clean = path ? String(path).trim().replace(/\/+$/, '') : ''
  const keep = memory.filter((g) => (clean ? g.path !== clean : false))
  const removed = memory.length - keep.length
  memory.length = 0
  memory.push(...keep)
  return removed
}

// ───────── 签名 ─────────

/**
 * 一条授权的签名载荷。
 * 只签这几项：路径、动作、时长、到期、时间、单号。
 * 改任何一个字段都得重签，所以 AI 手改 grants.json 改不动。
 */
export function grantPayload(g) {
  const base = {
    path: String(g.path ?? ''),
    actions: Array.isArray(g.actions) ? g.actions : [],
    minutes: Number(g.minutes ?? DEFAULT_MINUTES),
    expires: String(g.expires ?? ''),
    at: String(g.at ?? ''),
    id: String(g.id ?? ''),
  }
  // 挡位多签两项：改了级数或范围，签名就对不上（AI 手改 grants.json 也白改）
  if (g.tier !== undefined) {
    base.tier = Number(g.tier)
    base.scope = String(g.scope ?? '')
  }
  return base
}

// ───────── 磁盘层 ─────────

/** 读授权（带 mtime 缓存：判定可能每秒上千次）。只在钥匙已设时验签。 */
let cache = { key: '', list: [] }

function readDisk(file) {
  let st
  try {
    st = statSync(file)
  } catch {
    cache = { key: '', list: [] }
    return []
  }
  const ready = isReady()
  // 缓存键必须带上 size 和 ready：内容变了 mtime 可能被改回去，
  const key = `${file}|${st.mtimeMs}|${st.size}|${ready ? 1 : 0}`
  if (cache.key === key) return cache.list
  let list = []
  try {
    list = liveGrants(JSON.parse(readFileSync(file, 'utf8'))?.grants)
  } catch {
    list = [] // 文件坏了当没有：宁可关着，不可乱开
  }
  if (ready) list = list.filter((g) => verifyWith(grantPayload(g), g.sig))
  cache = { key, list }
  return list
}

/** 磁盘层 + 内存层，合起来才是"现在有效的授权"。 */
export function loadGrants(file = grantFile(), now = Date.now()) {
  return [...readDisk(file), ...memoryGrants(now)]
}

/**
 * 命中返回授权条目。最长路径优先。
 * @param {string} rel 工作区相对路径
 * @param {'read'|'write'|'create'|'delete'} action
 */
export function matchGrant(rel, action, list = loadGrants()) {
  if (!rel) return undefined
  const hits = list
    .filter((g) => {
      if (g.kind === 'tier') return false // 挡位是另一层，别当普通授权用
      const p = g.path.replace(/\/+$/, '')
      return rel === p || rel.startsWith(`${p}/`)
    })
    .sort((a, b) => b.path.length - a.path.length)
  for (const g of hits) {
    const actions = Array.isArray(g.actions) ? g.actions : []
    if (actions.includes('all') || actions.includes(action)) return g
  }
  return undefined
}

export function saveGrants(list, file = grantFile()) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ grants: liveGrants(list) }, null, 2) + '\n')
  cache = { key: '', list: [] }
}

/** 审计：一行一条，只追加，不改。 */
export function audit(entry) {
  try {
    mkdirSync(dirname(auditFile()), { recursive: true })
    appendFileSync(auditFile(), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
  } catch {
    // 日志写不进去不该挡住判定；但调用方会拿到 false
    return false
  }
  return true
}

/** 纯机械校验（和权限表无关的部分）。 */
export function checkMechanical({ path, actions, minutes, uses = 0, file = grantFile() }) {
  const clean = String(path ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (!clean) return { ok: false, why: '授权路径为空' }
  // 一级「目录」不许整体授权（防止一句「去 01」就把整个区放开）；
  // 但一级「文件」可以——它只是一个点，风险等同普通文件。用有没有扩展名区分。
  if (!clean.includes('/') && !/\.[A-Za-z0-9]{1,8}$/.test(clean)) {
    return { ok: false, why: `「${clean}」是一级目录，不许整体授权（要放开整区请改权限表）` }
  }
  const use = (Array.isArray(actions) ? actions : [actions])
    .map((a) => String(a).trim())
    .filter((a) => a === 'all' || ACTIONS.includes(a))
  if (use.length === 0) return { ok: false, why: `动作不合法（只能是 ${ACTIONS.join('/')} 或 all）` }
  if (use.includes('all')) return { ok: false, why: '不允许 all：必须逐个写清读/写/建/删' }

  const mins = Number(minutes ?? DEFAULT_MINUTES)
  if (!Number.isFinite(mins) || mins <= 0) return { ok: false, why: '时长必须是正数分钟' }
  if (mins > MAX_MINUTES) return { ok: false, why: `单条授权最多 ${MAX_MINUTES} 分钟` }

  const alive = loadGrants(file)
  const same = alive.find((g) => g.path.replace(/\/+$/, '') === clean && g.actions.join() === use.join())
  if (same) {
    const left = Math.max(0, Math.round((Date.parse(same.expires) - Date.now()) / 60_000))
    return {
      ok: false,
      why: `「${clean}」这条授权还在（还剩 ${left} 分钟），不许自续——等它过期，或先 revoke 再重新申请`,
    }
  }
  if (alive.length >= MAX_GRANTS) {
    return { ok: false, why: `已有 ${alive.length} 条授权（上限 ${MAX_GRANTS}），先 revoke 掉不用的` }
  }
  const times = Number(uses ?? 0) || 0
  if (times < 0 || times > MAX_USES) return { ok: false, why: `按次授权最多 ${MAX_USES} 次` }
  return { ok: true, path: clean, actions: use, minutes: mins, uses: times }
}

/**
 * 写一条磁盘授权。
 * 设了口令之后必须有 sig（apply.js 批准时才给），否则这条将来验不过，等于没写。
 */
export function addGrant({ path, actions, minutes, said = '', source = 'ai', sig = '', id = '', expires = '', at = '', uses = 0 }, file = grantFile()) {
  const check = checkMechanical({ path, actions, minutes, file })
  if (!check.ok) throw new Error(check.why)
  const list = readDisk(file).filter((g) => g.sig || !isReady())
  const entry = {
    path: check.path,
    actions: check.actions,
    minutes: check.minutes,
    expires: expires || new Date(Date.now() + check.minutes * 60_000).toISOString(),
    at: at || new Date().toISOString(),
    id: id || '',
    uses: Number(uses ?? 0) || 0,
    said: String(said ?? '').slice(0, 200),
    source,
  }
  if (sig) entry.sig = sig
  list.push(entry)
  saveGrants(list, file)
  audit({ op: 'add', path: check.path, actions: check.actions, minutes: check.minutes, said: String(said ?? '').slice(0, 200), source })
  return list
}

/** 批准时用：直接写一条已经签好名的授权。 */
export function writeSignedGrant(entry, file = grantFile()) {
  return addGrant({ ...entry, sig: entry.sig }, file)
}

/** 撤销：给路径撤那条，不给全撤。 */
export function revokeGrants(path, file = grantFile()) {
  const clean = path ? String(path).trim().replace(/\/+$/, '') : ''
  revokeMemory(clean)
  const before = readDisk(file)
  const list = clean ? before.filter((g) => g.path !== clean) : []
  saveGrants(list, file)
  audit({ op: 'revoke', path: clean || '*', removed: before.length - list.length, source: 'ai' })
  return list
}

/** 人话摘要。 */
export function describe(list = loadGrants(), now = Date.now()) {
  return list.filter((g) => g.kind !== 'tier').map((g) => ({
    path: g.path,
    actions: g.actions,
    minutesLeft: Math.max(0, Math.round((Date.parse(g.expires) - now) / 60_000)),
    uses: Number(g.uses ?? 0) || 0,
    expires: g.expires,
    said: g.said || '',
    source: g.source || '',
    memory: Boolean(g.memory),
  }))
}

// ───────── 挡位（横轴：这一阵子放开多宽） ─────────
//
// 挡位不是新造一套，就是授权条目多带三个字段：
//   kind:'tier'  tier:1|2|3  scope:'哪个夹／哪个区'（3 级是空 = 整个工作区）
//   1 级（夹）点「准」即生效 → 只活在当前进程的内存层，重启即失
//   2/3 级要口令 → 带签名落盘
// 到期自动落（loadGrants 已经按 expires 剪掉了）；「收」= revokeTiers() 全撤。
// 同时只许开一条：开第二条先收。

/** 活着的挡位（已经按 expires 剪过）。 */
export function liveTiers(list = loadGrants(), now = Date.now()) {
  return (Array.isArray(list) ? list : []).filter((g) => g && g.kind === 'tier' && Number(g.tier) > 0)
}

/** 现在开着的挡位（同时只认一条：最新建的那条）。 */
export function currentTier(now = Date.now()) {
  const list = liveTiers(loadGrants(), now).sort((a, b) => Date.parse(b.at ?? '') - Date.parse(a.at ?? ''))
  return list[0]
}

/** 给面板看的一行：`2 级 · 区一 · 剩 12 分钟`。 */
export function describeTier(now = Date.now()) {
  const t = currentTier(now)
  if (!t) return { tier: 0, scope: '', text: tierLabel(0), minutesLeft: 0, memory: false }
  const left = Math.max(0, Math.round((Date.parse(t.expires) - now) / 60_000))
  return {
    tier: Number(t.tier),
    scope: String(t.scope ?? ''),
    text: `${tierLabel(t.tier, t.scope)} · 剩 ${left} 分钟`,
    minutesLeft: left,
    memory: Boolean(t.memory),
  }
}

/**
 * 落一条挡位。有 sig 才落盘（2/3 级），没 sig 只进内存（1 级）。
 * 签名必须算在「将来落盘的那份字段」上，所以这里不做任何改写 —— 字段原样存。
 */
export function writeTierEntry(entry, file = grantFile()) {
  const shape = checkTierShape(entry?.tier, entry?.scope)
  if (!shape.ok) throw new Error(shape.why)
  const alive = liveTiers(loadGrants(file))
  if (alive.length) {
    throw new Error(`已经开着挡位（${describeTier().text}），先「收」再开新的`)
  }
  const now = Date.now()
  const minutes = Number(entry.minutes ?? DEFAULT_MINUTES) || DEFAULT_MINUTES
  const full = {
    kind: 'tier',
    tier: shape.tier,
    scope: shape.scope,
    path: shape.scope,
    actions: Array.isArray(entry.actions) && entry.actions.length ? entry.actions.slice() : ACTIONS.slice(),
    minutes,
    expires: String(entry.expires || new Date(now + minutes * 60_000).toISOString()),
    at: String(entry.at || new Date(now).toISOString()),
    id: String(entry.id || ''),
    uses: 0,
    said: String(entry.said ?? '').slice(0, 200),
    source: 'human',
  }
  if (entry.sig) {
    full.sig = entry.sig
    saveGrants([...readDisk(file).filter((g) => g.kind !== 'tier'), full], file)
  } else {
    full.memory = true
    memory.push(full)
  }
  audit({ op: 'tier', tier: full.tier, scope: full.scope, minutes: full.minutes, source: full.memory ? 'human-memory' : 'human-disk', said: full.said })
  return full
}

/** 「收」：把挡位全撤，普通的限时授权一条都不动。 */
export function revokeTiers(file = grantFile()) {
  const before = readDisk(file)
  const kept = before.filter((g) => g.kind !== 'tier')
  if (kept.length !== before.length) saveGrants(kept, file)
  const keptMem = memory.filter((g) => g.kind !== 'tier')
  const removedMem = memory.length - keptMem.length
  memory.length = 0
  memory.push(...keptMem)
  audit({ op: 'tier-revoke', removed: before.length - kept.length + removedMem, source: 'human' })
  return { removed: before.length - kept.length + removedMem }
}

/**
 * 在真终端里开挡位（2/3 级的口令只在这儿敲，不进对话、不进面板）。
 * node lib/grants.js tier 2 "区一" 30
 */
export async function openTier({ tier, scope, minutes = DEFAULT_MINUTES, said = '终端开的' }) {
  const shape = checkTierShape(tier, scope)
  if (!shape.ok) throw new Error(shape.why)
  // 1 级免口令，只活在「判定所在的那个进程」的内存层里。命令行的每条命令都是一个新进程，
  // 开完这条进程就退了 —— 所以 1 级只能在面板点「准」（那个进程是引擎本身）。
  if (shape.tier === 1) {
    throw new Error('挡位 1（夹）请在面板点「准」开；命令行开的活不过这条命令，进程一退就没了')
  }
  const mins = Math.min(Number(minutes) || DEFAULT_MINUTES, MAX_MINUTES)
  const expires = new Date(Date.now() + mins * 60_000).toISOString()
  const at = new Date().toISOString()
  const id = `tier_${Date.now().toString(36)}`
  const entry = { tier: shape.tier, scope: shape.scope, minutes: mins, expires, at, id, said }
  if (tierNeedsKey(shape.tier)) {
    if (!isReady()) throw new Error('还没设口令，2/3 级开不了')
    if (!process.stdin.isTTY) throw new Error('开 2/3 级挡位要在真终端里敲口令（管道和脚本会被拒）')
    const { createInterface } = await import('node:readline/promises')
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    let pass = ''
    try {
      pass = await rl.question(`开到 ${tierLabel(shape.tier, shape.scope)} 的口令：`)
    } finally {
      rl.close()
    }
    if (!checkPass(pass)) throw new Error('口令不对')
    entry.sig = signWith(pass, grantPayload({ path: shape.scope, actions: ACTIONS.slice(), minutes: mins, expires, at, id, tier: shape.tier, scope: shape.scope }))
  }
  const full = writeTierEntry(entry)
  return { tier: full.tier, scope: full.scope, text: describeTier().text }
}

// ───────── 命令行 ─────────
// node lib/grants.js list | revoke "路径" | clear | audit [n]
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, ...rest] = process.argv.slice(2)
  try {
    if (cmd === 'add') {
      const [path, actions, minutes, said] = rest
      const { addRequest } = await import('./apply.js')
      const out = addRequest({
        kind: 'grant',
        target: path,
        actions: String(actions ?? '').split(','),
        minutes: Number(minutes ?? DEFAULT_MINUTES),
        said: said ?? '',
        why: '命令行直接申请',
      })
      console.log(JSON.stringify(out, null, 2))
      console.log('（只写了申请单，等人在面板点准）')
    } else if (cmd === 'tier') {
      const [t, sc, mins] = rest
      const out = await openTier({ tier: t, scope: sc, minutes: mins })
      console.log(JSON.stringify(out, null, 2))
    } else if (cmd === 'tiers') {
      const d = describeTier()
      console.log(d.tier ? JSON.stringify(d, null, 2) : '（现在没开挡位，等于挡位 0）')
    } else if (cmd === 'release') {
      console.log(JSON.stringify(revokeTiers(), null, 2) + ' —— 已落回挡位 0')
    } else if (cmd === 'list') {
      const d = describe()
      console.log(d.length ? JSON.stringify(d, null, 2) : '（当前没有临时授权）')
    } else if (cmd === 'revoke') {
      revokeGrants(rest[0])
      console.log(JSON.stringify(describe(), null, 2))
    } else if (cmd === 'clear') {
      revokeGrants()
      console.log('已清空全部临时授权')
    } else if (cmd === 'audit') {
      const n = Number(rest[0] ?? 20)
      const lines = readFileSync(auditFile(), 'utf8').trim().split('\n').slice(-n)
      console.log(lines.join('\n'))
    } else {
      console.log('用法：node lib/grants.js add <路径> <read,write…> [分钟] [原话] | tier <1|2|3> ["scope"] [分钟] | tiers | release | list | revoke <路径> | clear | audit [条数]')
      process.exitCode = 2
    }
  } catch (error) {
    console.error(String(error?.message ?? error))
    process.exitCode = 1
  }
}
