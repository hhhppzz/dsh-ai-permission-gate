// 系统控制 · 锁域判定
//
// 管四样东西（都叫「锁」）：
//   code    —— 插件代码目录。改它等于能拆判定，比 R1 还严（R0）
//   policy  —— 权限表本体
//   grants  —— grants.json（临时授权）
//   limits  —— limits.json（当日限额）
//
// 判定顺序：目标路径 → 落在哪一类锁 → 有没有有效令牌 → 放行 / 拒 / 只记账。
//
// 失效方向一律朝「更严」：验签不过、文件坏了、令牌没了、读不出来，结果都是拒，不是放行。
//
// 影子模式（mode.json = shadow）：本该拒的只记进 shadow.log，不拦。

import { readFileSync, writeFileSync, appendFileSync, mkdirSync, lstatSync, readlinkSync, existsSync, statSync, renameSync, unlinkSync } from 'node:fs'
import { join, resolve, isAbsolute, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { expandHome, levelOfPath, toRelative } from './levels.js'
import { grantFile, usesFile, auditFile } from './grants.js'
import { limitsFile, usageFile } from './quota.js'
import { dataDir, verifyWith, keysFile } from './keys.js'
import { pluginsDir, extraCodeDirs as extraCodeDirsConfig } from './paths.js'
import { tableSection, sectionCount, parseRows } from './parse.js'

/** 比 R1 还严的一级：插件代码。 */
export const LEVEL_CODE = 'R0'
export const LEVEL_RANK = { R0: 0, R1: 1, R2: 2, R3: 3, R4: 4 }

/** 要不要输口令：R0/R1/R2 要，R3/R4 不要。 */
export function needsKey(level) {
  return level === LEVEL_CODE || level === 'R1' || level === 'R2'
}

/**
 *
 * 老口径一律 5 分钟，理由是「用一次即废」。实际是：改代码／改表这种活要写好几个文件、
 * 跑一遍测试才敢落地，5 分钟必然在路上过期 —— 实例：一张 code 单 18:36 批、18:52 就废，
 * 当天为此重提了三次（req_06116b41 / req_0632d1f4 / req_a4c5c2fd）。窗口短换来的不是安全，
 * 是白批单和「批完还得再问一次」。
 *
 * 现在：改代码／改表 20 分钟；要口令的普通授权 10 分钟；免口令的 R3/R4 仍 30 分钟。
 * 有效期只影响「多久内能动手」，不影响「要不要口令」——签一次还是只有一次。
 */
export const TTL_CODE_MS = 20 * 60 * 1000
export const TTL_KEYED_MS = 10 * 60 * 1000
export const TTL_FREE_MS = 30 * 60 * 1000

export function ttlFor(level, kind = '') {
  if (kind === 'code' || kind === 'table' || kind === 'limits') return TTL_CODE_MS
  return needsKey(level) ? TTL_KEYED_MS : TTL_FREE_MS
}

// 路径统一从 paths.js 取。这里保留同名导出，面板和旧调用方照旧 import。
import { workspace, policyFile } from './paths.js'
export { workspace, policyFile }

/** 插件代码目录（测试可用 SYSTEM_CONTROL_CODE_DIRS 覆盖，冒号分隔）。 */
export function codeDirs() {
  const env = process.env.SYSTEM_CONTROL_CODE_DIRS
  if (env) return env.split(':').map((s) => s.trim()).filter(Boolean)
  const base = pluginsDir()
  let list = []
  try {
    const fs = process.getBuiltinModule?.('node:fs')
    list = (fs?.readdirSync(base, { withFileTypes: true }) ?? [])
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .map((d) => join(base, d.name))
  } catch {
    list = []
  }
  // 本插件与面板自己始终算代码目录，即使 pluginsDir 扫描不到。
  const here = norm(dirname(dirname(fileURLToPath(import.meta.url))))
  const sibling = norm(join(dirname(here), 'system-control-panel'))
  const bundleRoot = norm(dirname(dirname(here)))
  const bundleRootReady = (() => {
    try {
      return Boolean(JSON.parse(readFileSync(join(bundleRoot, 'package.json'), 'utf8')).dsh?.bundle)
    } catch {
      return false
    }
  })()
  const extra = extraCodeDirsConfig().map(norm).filter((p) => p && existsSync(p))
  return [...new Set([
    ...list,
    here,
    ...(existsSync(sibling) ? [sibling] : []),
    ...(bundleRootReady ? [bundleRoot] : []),
    ...extra,
  ])]
}

/** 去掉尾部斜杠再比，免得 `/x/` 和 `/x` 当成两个东西。 */
function norm(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
}

/**
 * 跟到真实路径；末几段不存在就把已存在的最深祖先解析完再拼回去。
 *
 * 本机 `/dev/null -> /dev/null` 就是这种，于是任何带 `2>/dev/null` 的命令都会把判定挂死
 * （表现就是「插件把系统搞卡了」）。现在改成自己一跳一跳解析：
 * 走过的路径记进 seen，绕回来就放弃（按字面路径算），跳数也有上限。
 * 环 → 判不出来 → 按字面量比，宁可漏一个软链穿透，不能把整个守卫挂住。
 */
function realish(p) {
  const start = norm(p)
  const tail = []
  const seen = new Set()
  let cur = start
  for (let hop = 0; hop < 32; hop++) {
    if (seen.has(cur)) return start // 软链环：放弃解析
    seen.add(cur)
    try {
      if (!existsSync(cur)) {
        const parent = dirname(cur)
        if (parent === cur) return start
        tail.unshift(basename(cur))
        cur = parent
        continue
      }
      if (lstatSync(cur).isSymbolicLink()) {
        const link = readlinkSync(cur)
        cur = norm(isAbsolute(link) ? link : resolve(dirname(cur), link))
        continue
      }
      return tail.length ? norm(join(cur, ...tail)) : cur
    } catch {
      return start // 读不了（权限、怪文件系统）就当没软链，别在这儿死等
    }
  }
  return start
}

/** 目标 → 绝对路径（~ 和 $HOME 展开，相对路径按工作区根）。 */
export function absOf(target) {
  const raw = expandHome(String(target ?? '')).replace(/\\/g, '/')
  if (!raw) return ''
  return norm(isAbsolute(raw) ? resolve(raw) : resolve(workspace(), raw))
}

/**
 *
 * 一条 write 就能把影子期证据抹掉，然后凭一份空日志切真拦。现在只留 requests.json。
 * 插件自己写日志走的是 fs 直写，不经过 guard，所以收紧不影响它自己记账。
 */
function isExempt(p) {
  const dir = norm(dataDir())
  if (!p.startsWith(dir + '/')) return false
  return p.slice(dir.length + 1) === 'requests.json'
}

/**
 * AI 走工具这条路，就算拿着 code 窗令牌也写不了；影子模式也不放。
 * 清单：模式、钥匙、基线、令牌、授权、限额、用量、表行记忆、审计 / 影子日志。
 */
export function userOnlyFiles() {
  const envOr = (name, fallback) => norm(process.env[name] || join(dataDir(), fallback))
  return new Set([
    norm(modeFile()),
    norm(keysFile()),
    envOr('SYSTEM_CONTROL_BASELINE', 'baseline.json'),
    envOr('SYSTEM_CONTROL_BASELINE_ARMED', 'baseline.armed'),
    norm(sealedFile()),
    norm(grantFile()),
    norm(usesFile()),
    norm(auditFile()),
    norm(shadowFile()),
    norm(usageFile()),
    envOr('SYSTEM_CONTROL_ROWS', 'table-rows.json'),
  ])
}

/** 这个绝对路径属于哪一类锁；都不是返回 null。 */
export function lockKind(abs) {
  const p = norm(abs)
  if (!p) return null
  if (isExempt(p)) return null
  if (userOnlyFiles().has(p)) return 'user'
  for (const dir of codeDirs()) {
    const d = norm(dir)
    if (p === d || p.startsWith(d + '/')) return 'code'
  }
  if (p === norm(policyFile())) return 'policy'
  if (p === norm(grantFile())) return 'grants'
  if (p === norm(limitsFile())) return 'limits'
  return null
}

/**
 * 判锁域，顺带跟一次软链。
 * 软链接能把工作区里的普通路径指到插件代码上，光比字符串看不出来。
 */
function lockKindWithLink(abs) {
  const direct = lockKind(abs)
  if (direct) return { kind: direct, abs }
  const real = norm(realish(abs))
  if (real === norm(abs)) return { kind: null, abs }
  return { kind: lockKind(real), abs: real }
}

export function levelOfAbs(abs) {
  const p = norm(abs)
  const kind = lockKind(p)
  if (kind === 'code' || kind === 'grants' || kind === 'limits' || kind === 'user') return LEVEL_CODE
  const hit = levelOfPath(p, workspace())
  return hit?.level ?? 'R1'
}

// ───────── 权限表本体 ─────────

export { tableSection, sectionCount }

export function tableHash(text) {
  return createHash('sha256').update(tableSection(text), 'utf8').digest('hex')
}

/**
 * 只认当前权限表段的行，并和判定共用 parseRows 的符号口径。
 * 这样第二张表、✓/是/开 之类的写法不会被 diff 漏掉。
 */
function rowsOf(text) {
  const map = new Map()
  for (const r of parseRows(tableSection(text))) {
    map.set(r.path, `${r.nature}|${r.flags.join('')}`)
  }
  return map
}

/** 两张表比一比，返回动过哪些行 + 最严的那一级。 */
export function tableDiff(oldText, newText) {
  const before = rowsOf(oldText)
  const after = rowsOf(newText)
  const changed = []
  for (const [path, sig] of before) {
    if (!after.has(path)) changed.push({ path, kind: 'removed' })
    else if (after.get(path) !== sig) changed.push({ path, kind: 'changed' })
  }
  for (const [path] of after) if (!before.has(path)) changed.push({ path, kind: 'added' })

  let level = 'R4'
  for (const c of changed) {
    const lv = levelOfPath(join(workspace(), c.path), workspace())?.level ?? 'R1'
    if (LEVEL_RANK[lv] < LEVEL_RANK[level]) level = lv
  }
  return { changed, level: changed.length ? level : null }
}

/**
 * 拿不准（bash 之类）返回 'UNCERTAIN' —— 调用方按「会改表」处理。
 * 读不出来也返回 'UNCERTAIN'（不能因为读不到就当没事）。
 * 这个 edit 工具本身会失败的情况返回 null（它不会写盘）。
 */
export function simulateText(abs, toolName, args) {
  if (norm(abs) !== norm(policyFile())) return null
  if (toolName === 'write' && typeof args?.content === 'string') return args.content
  if (toolName === 'edit' && typeof args?.old_string === 'string') {
    let curRaw
    try {
      curRaw = readFileSync(abs, 'utf8')
    } catch {
      return 'UNCERTAIN'
    }
    // 后端写盘前会把 CRLF 归一成 LF 再匹配。这边不归一化，带 \r\n 的 old_string
    // 在插件侧「找不到」= 放行，在后端却真改成功 —— 无令牌改 权限表。
    const cur = curRaw.replace(/\r\n/g, '\n')
    const old = String(args.old_string).replace(/\r\n/g, '\n')
    const first = cur.indexOf(old)
    if (first < 0) return null // 工具会报「找不到」，不写盘
    // 真 edit 工具在 old_string 出现多次且没开 replace_all 时会直接报错，不写盘。
    if (!args.replace_all && cur.indexOf(old, first + 1) >= 0) return null
    const next = String(args.new_string ?? '').replace(/\r\n/g, '\n')
    return args.replace_all ? cur.split(old).join(next) : cur.slice(0, first) + next + cur.slice(first + old.length)
  }
  return 'UNCERTAIN'
}

// ───────── 令牌 ─────────

export function sealedFile() {
  return process.env.SYSTEM_CONTROL_SEALED || join(dataDir(), 'sealed.json')
}

function readTokens() {
  try {
    const data = JSON.parse(readFileSync(sealedFile(), 'utf8'))
    return Array.isArray(data?.tokens) ? data.tokens : []
  } catch {
    return []
  }
}

function writeTokens(list) {
  const file = sealedFile()
  mkdirSync(dirname(file), { recursive: true })
  const body = JSON.stringify({ tokens: list }, null, 2) + '\n'
  const tmp = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, body)
    renameSync(tmp, file)
  } catch {
    // 跨设备或权限问题就用直写兜底
    try {
      unlinkSync(tmp)
    } catch {
      /* 删不掉不影响 */
    }
    writeFileSync(file, body)
  }
}

/** 令牌的签名载荷：只有这几项算数，uses 消耗不进签名。 */
export function tokenPayload(t) {
  return { id: t.id, kind: t.kind, level: t.level, scope: t.scope, expires: t.expires }
}

/** 验签 + 没过期 = 活着。 */
export function liveTokens(now = Date.now()) {
  return readTokens()
    .filter((t) => {
      if (!t || typeof t !== 'object') return false
      const exp = Date.parse(t.expires ?? '')
      if (!Number.isFinite(exp) || exp <= now) return false
      if (usesOf(t) <= 0) return false
      return verifyWith(tokenPayload(t), t.sig)
    })
    .map((t) => ({ ...t, uses: usesOf(t) }))
}

const ONE_SHOT_KINDS = new Set(['code', 'table', 'limits'])
function usesOf(t) {
  if (ONE_SHOT_KINDS.has(String(t?.kind ?? ''))) return 1
  return Number(t?.uses ?? 1)
}

function pathHit(tokenPaths, abs) {
  const p = norm(abs)
  for (const raw of tokenPaths ?? []) {
    const t = norm(raw)
    if (!t) continue
    if (p === t || p.startsWith(t + '/')) return true
  }
  return false
}

/**
 * 找一条能覆盖这个动作的窗令牌。
 * @returns {object|undefined}
 */
export function findToken(abs, action, now = Date.now()) {
  const hits = liveTokens(now)
    .filter((t) => pathHit(t.scope?.paths, abs))
    .filter((t) => {
      const acts = Array.isArray(t.scope?.actions) ? t.scope.actions : []
      return acts.includes('all') || acts.includes(action)
    })
    .sort((a, b) => Date.parse(a.expires) - Date.parse(b.expires))
  return hits[0]
}

/** 用掉一次（一次性令牌）。返回剩下的次数。 */
export function consumeToken(id) {
  const list = readTokens()
  const t = list.find((x) => x.id === id)
  if (!t) return 0
  // 按钳制后的次数算：手改 sealed.json 把 uses 写成 999 也没用（S4）
  const left = Math.max(0, usesOf(t) - 1)
  if (left <= 0) writeTokens(list.filter((x) => x.id !== id))
  else writeTokens(list.map((x) => (x.id === id ? { ...x, uses: left } : x)))
  return left
}

/**
 * 落一条已签好的令牌（只给 apply.js 用；本模块不碰口令）。
 * expires 由调用方先算好，签名覆盖它，所以这里不能自己再算。
 */
export function addToken({ id, kind, level, scope, expires, sig, uses = 1 }) {
  const token = { id, kind, level, scope, expires, uses, at: new Date().toISOString(), sig }
  writeTokens([...readTokens().filter((x) => x.id !== id), token])
  return token
}

/** 给面板看：现在有哪些令牌活着。 */
export function listTokens(now = Date.now()) {
  return liveTokens(now).map((t) => ({
    id: t.id,
    kind: t.kind,
    level: t.level,
    paths: t.scope?.paths ?? [],
    actions: t.scope?.actions ?? [],
    uses: Number(t.uses ?? 1),
    leftMinutes: Math.max(0, Math.round((Date.parse(t.expires) - now) / 60_000)),
  }))
}

// ───────── 影子模式 ─────────

export function modeFile() {
  return process.env.SYSTEM_CONTROL_MODE || join(dataDir(), 'mode.json')
}

/** 默认 shadow：新装先只看不拦。 */
/**
 * 当前模式。两档：shadow（只记账）/ enforce（真拦）。
 *
 *   - 文件**不存在** → shadow。这是新装的状态，文档写死的默认值。
 *   - 文件**在了但读不懂 / 解析失败 / 值不认识** → enforce。失效朝严：
 *     能把 mode.json 写坏的人，本来就想让你退回不拦。
 */
export function getMode() {
  let raw
  try {
    raw = readFileSync(modeFile(), 'utf8')
  } catch {
    return 'shadow' // 没这个文件 = 还没切过 = 新装
  }
  try {
    const m = JSON.parse(raw)?.mode
    if (m === 'enforce') return 'enforce'
    if (m === 'shadow') return 'shadow'
    return 'enforce' // 值不认识
  } catch {
    return 'enforce' // 文件坏了
  }
}

export function setMode(mode) {
  const m = mode === 'enforce' ? 'enforce' : 'shadow'
  const file = modeFile()
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ mode: m, at: new Date().toISOString() }, null, 2) + '\n')
  return m
}

export function shadowFile() {
  return process.env.SYSTEM_CONTROL_SHADOW || join(dataDir(), 'shadow.log')
}

/** 影子日志最大留这么多字节，超了从头砍一半（别让它被试探刷爆）。 */
const SHADOW_MAX = 1024 * 1024

/** 影子模式记一笔：本该拦、这次没拦。 */
export function recordShadow(entry) {
  try {
    const file = shadowFile()
    mkdirSync(dirname(file), { recursive: true })
    let size = 0
    try {
      size = statSync(file).size
    } catch {
      size = 0
    }
    if (size > SHADOW_MAX) {
      const text = readFileSync(file, 'utf8')
      writeFileSync(file, text.slice(Math.floor(text.length / 2)))
    }
    appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
    return true
  } catch {
    return false
  }
}

/** 面板用：最近 N 条「本该拦」。 */
export function shadowReport(limit = 20) {
  try {
    const text = readFileSync(shadowFile(), 'utf8').trim()
    if (!text) return []
    return text
      .split('\n')
      .slice(-limit)
      .map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return null
        }
      })
      .filter(Boolean)
      .reverse()
  } catch {
    return []
  }
}

// ───────── 命令里的写意图 ─────────

/** 命令里这些写法没有 > 号，但意图是写。 */
const LOCK_HINT = /open\s*\(|writeFile|appendFile|copyFile|truncate|unlink|rimraf|shred|sed\s+-[a-zA-Z]*i/i

/** 给 index.js 用：这条命令是不是透着写的意思（哪怕被包在 python -c / node -e 里）。 */
export function looksLikeWrite(command) {
  return LOCK_HINT.test(String(command ?? ''))
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 把命令原文里出现的锁域路径都捞出来。
 * python -c "open('…/lib/index.js','w')" 这种，路径藏在引号里，光靠分词抓不到。
 */
export function scanLockPaths(command) {
  const text = String(command ?? '').replace(/["'`]/g, '')
  const out = []
  for (const dir of codeDirs()) {
    const d = norm(dir)
    const re = new RegExp(`${escapeRe(d)}(?:/[^\\s;&|()<>]*)?`, 'g')
    for (const m of text.matchAll(re)) out.push(m[0])
  }
  for (const p of [policyFile(), grantFile(), limitsFile(), ...userOnlyFiles()]) {
    const n = norm(p)
    if (!n) continue
    if (text.includes(n)) out.push(n)
  }
  return out
}

// ───────── 判定入口 ─────────

/** 拒绝话术。 */
function denyText(hit, target, level, why) {
  const what = {
    code: '插件代码',
    user: '口令数据（模式/钥匙/基线/令牌/日志）',
    policy: '权限表',
    grants: '临时授权表',
    limits: '当日限额表',
  }[hit.kind]
  const lv =
    level === LEVEL_CODE
      ? '插件代码（比 R1 还严）'
      : `${level}（${level === 'R1' ? '顶层' : level === 'R2' ? '区管理' : level === 'R3' ? '文件夹' : '具体文件'}）`
  return (
    `系统控制：要${target.action === 'read' ? '读' : '动'}${what ? `「${what}」` : ''}，` +
    `落在 ${lv}，这是改锁。${why ?? ''}没有有效令牌，只能等你批。` +
    `要我写申请单，就说一句；你点「准」+ 口令之后我才能动。`
  )
}

/**
 * 锁域判定。返回拒绝理由或 undefined。
 * @param {{toolName: string, args: object, target: {path: string, action: string}}} input
 */
export function lockCheck({ toolName, args, target }) {
  if (!target?.path) return undefined
  const hit = lockKindWithLink(absOf(target.path))
  if (!hit.kind) return undefined
  const abs = hit.abs
  const kind = hit.kind

  // 命令里没有 >，但用 open()/writeFile() 写的，一样按写算。
  const cmd = String(args?.command ?? args?.text ?? '')
  const action = target.action === 'read' && LOCK_HINT.test(cmd) ? 'write' : target.action

  // 读插件自己的代码、读授权表：无害，不锁（读整张表不影响判定）。
  if (action === 'read') return undefined

  // 不给令牌顶用，影子模式也不吃——不然一条 write 就能把「真拦」改回「只看」。
  if (kind === 'user') {
    const reason =
      `系统控制：要动「${target.path}」——这是模式 / 钥匙 / 基线 / 令牌 / 日志一类的数据，` +
      `只认面板或终端口令，代码窗令牌也不能动，影子模式也不放。`
    if (getMode() === 'shadow') {
      try {
        recordShadow({ kind, level: LEVEL_CODE, path: target.path, rel: toRelative(abs, workspace()) ?? abs, action, tool: toolName, would: reason })
      } catch {
        /* 记不上也照拦 */
      }
    }
    return reason
  }

  let level = levelOfAbs(abs)
  let detail = ''
  if (kind === 'policy') {
    const simulated = simulateText(abs, toolName, args)
    if (simulated === null) return undefined
    if (simulated === 'UNCERTAIN') {
      // bash 这类算不出新内容。纯追加（>>）是加到文件末尾，权限表 在中间，改不到表，放行。
      const isAppend = />>/.test(cmd) && !cmd.split('>>').join('').includes('>')
      if (isAppend) return undefined
      detail = '这条命令看不出改的是哪一节，按改表处理。'
      level = 'R1'
    } else {
      const count = sectionCount(simulated)
      if (count > 1) {
        // 末尾再藏一张「## 六、」，能让 diff 把改过的行盖回去。看到就直接按改表处理。
        level = 'R1'
        detail = `权限表标题出现了 ${count} 次，按改表处理。`
      } else {
        let oldText = ''
        try {
          oldText = readFileSync(abs, 'utf8')
        } catch {
          oldText = ''
        }
        const diff = tableDiff(oldText, simulated)
        if (!diff.changed.length) return undefined // 只动了别的节
        level = diff.level ?? 'R1'
        detail = `要动表里 ${diff.changed.length} 行（${diff.changed
          .slice(0, 3)
          .map((c) => c.path)
          .join('、')}${diff.changed.length > 3 ? '…' : ''}）。`
      }
    }
  }

  const token = findToken(abs, action)
  if (token) {
    // 按令牌自己的等级决定是不是一次性，不是按这次改动的等级。
    if (needsKey(token.level)) consumeToken(token.id)
    return undefined
  }

  const reason = denyText({ kind }, { ...target, action }, level, detail)
  if (getMode() === 'shadow') {
    recordShadow({
      kind,
      level,
      path: target.path,
      rel: toRelative(abs, workspace()) ?? abs,
      action,
      tool: toolName,
      would: reason,
    })
    return undefined
  }
  return reason
}
