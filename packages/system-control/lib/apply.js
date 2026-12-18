// 系统控制 · 申请与批准
//
// 这条链是整套东西的唯一入口：
//   AI 想改锁 → 只能写一张申请单（requests.json，无签名，不生效）
//   人看到 → 点「准」→（R0/R1/R2 输口令）→ 插件替你落地
//
// 落地方式按类型分三种：
//   grant  开限时授权 —— R3/R4 写内存（重启即失）；R0/R1/R2 带签名写盘
//   table  改权限表  —— 插件自己改文件，AI 的手不碰权限表
//   code   改插件代码 / limits 改限额 —— 发一张窗令牌，AI 在窗内自己写，用完即废
//
// 批准由插件执行而不是让 AI 做完再验：AI 只要碰文件就有绕的路，
// 申请单里写清要改哪一格改成什么，批准时插件照着改。

import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  LEVEL_CODE,
  absOf,
  addToken,
  getMode,
  levelOfAbs,
  lockKind,
  needsKey,
  policyFile,
  setMode,
  tableHash,
  tokenPayload,
  ttlFor,
  workspace,
} from './seal.js'
import { grantPayload, writeSignedGrant, addMemoryGrant, writeTierEntry, audit, ACTIONS, DEFAULT_MINUTES, MAX_MINUTES } from './grants.js'
import { canonical, checkPass, isReady, signWith } from './keys.js'
import { levelOfPath, checkTierShape, tierLabel, tierNeedsKey } from './levels.js'
import { dataDir, backupFile } from './paths.js'
import { limitsFile } from './quota.js'
import { parseRows } from './parse.js'
import { pathToFileURL } from 'node:url'
import { homedir } from 'node:os'

/** 待批上限：防止被刷屏。 */
export const MAX_PENDING = 1000
/** 一张申请单最多等多久（过了自动作废）。 */
export const REQUEST_TTL_MS = 24 * 60 * 60 * 1000

/** 申请单放插件目录下（工作区外，顺手改权限的地方不在这）。 */
export function storeFile() {
  return process.env.SYSTEM_CONTROL_REQUESTS || join(dataDir(), 'requests.json')
}

function readStore() {
  try {
    const data = JSON.parse(readFileSync(storeFile(), 'utf8'))
    return Array.isArray(data?.requests) ? data.requests : []
  } catch {
    return []
  }
}

function writeStore(list) {
  const file = storeFile()
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ requests: list }, null, 2) + '\n')
}

/** 丢掉过期和已经处理完太久的。 */
function prune(list, now = Date.now()) {
  return list.filter((r) => {
    if (!r || typeof r !== 'object') return false
    if (r.status !== 'pending') return false
    const at = Date.parse(r.at ?? '')
    if (!Number.isFinite(at)) return false
    return now - at < REQUEST_TTL_MS
  })
}

/** 待批清单。 */
export function loadRequests(now = Date.now()) {
  return prune(readStore(), now)
}

export function pendingCount() {
  return loadRequests().length
}

/** 给面板看的人话版。 */
export function describeRequests(now = Date.now()) {
  purgeExpired(now)
  return loadRequests(now).map((r) => ({
    id: r.id,
    kind: r.kind,
    level: realLevelOf(r),
    target: r.target,
    actions: r.actions ?? [],
    minutes: r.minutes ?? 0,
    said: r.said ?? '',
    why: r.why ?? '',
    at: r.at,
    needsKey: needsKey(realLevelOf(r)),
    summary: summarize(r),
    // 面板点「准」前带来的冻结记号：请求在展示后被改过，就拒绝执行（防换单）。
    token: canonical(r),
  }))
}

const KIND_TEXT = { grant: '开限时授权', table: '改权限表', code: '改插件代码', limits: '改当日限额', tier: '开挡位' }
const ACTION_TEXT = { read: '读', write: '写', create: '建', delete: '删' }

function summarize(r) {
  if (r.kind === 'grant') {
    const acts = (r.actions ?? []).map((a) => ACTION_TEXT[a] ?? a).join('/')
    return `开「${r.target}」的${acts}，${r.minutes} 分钟`
  }
  if (r.kind === 'table') {
    const p = r.payload ?? {}
    if (p.addRow) {
      const f = Array.isArray(p.addRow.flags) ? p.addRow.flags : []
      return `表里加一行「${p.addRow.path}」（${p.addRow.nature ?? '工作'}，${f.join(' ')}）`
    }
    if (p.delRow) return `表里删掉一行「${r.target}」`
    if (p.nature !== undefined) return `表里「${r.target}」的性质改成「${p.nature}」`
    const val = p.value === '√' ? '开' : p.value === '×' ? '关' : JSON.stringify(p.value)
    return `表里「${r.target}」的「${['读', '写', '建', '删'][p.col] ?? '?'}」改成${val}`
  }
  if (r.kind === 'tier') return `开挡位：${tierLabel(r.payload?.tier, r.payload?.scope)}，${r.minutes} 分钟`
  if (r.kind === 'limits') return '改当日限额（limits.json）'
  if (r.kind === 'code') return `改插件代码「${r.target}」`
  return r.kind
}

// ───────── 写申请单 ─────────

/**
 * AI 提申请。这里做的所有校验都只是"别提一张没意义的单"，不是权限判定。
 * @returns {{id: string, level: string, needsKey: boolean, summary: string}}
 */
export function addRequest({ kind, target, actions = [], minutes = 30, said = '', why = '', payload = {} }) {
  if (!['grant', 'table', 'code', 'limits', 'tier'].includes(kind)) throw new Error('申请类型只能是 grant/table/code/limits/tier')

  const pending = loadRequests()
  if (pending.length >= MAX_PENDING) throw new Error(`待批已经有 ${pending.length} 条（上限 ${MAX_PENDING}），先等处理`)

  let level = 'R4'
  let cleanTarget = String(target ?? '').trim()
  let useActions = (Array.isArray(actions) ? actions : String(actions ?? '').split(','))
    .map((a) => String(a).trim())
    .filter((a) => ['read', 'write', 'create', 'delete'].includes(a))

  if (kind === 'grant') {
    if (!cleanTarget) throw new Error('要授权哪条路径？')
    const hit = levelOfPath(join(workspace(), cleanTarget), workspace())
    if (!hit) throw new Error('只能申请工作区内的路径')
    if (!hit.path) throw new Error('不能申请工作区根')
    level = hit.level
    if (!useActions.length) throw new Error('要授哪几个动作（read/write/create/delete）')
    const mins = Number(minutes ?? 30)
    if (!Number.isFinite(mins) || mins <= 0) throw new Error('时长必须是正数分钟')
    if (mins > 240) throw new Error('单条申请最多 240 分钟（4 小时）')
    minutes = mins
  } else if (kind === 'table') {
    const p = payload ?? {}
    if (p.addRow) {
      if (!p.addRow.path) throw new Error('加行要给路径')
      if (String(p.addRow.path).includes('|') || String(p.addRow.nature ?? '').includes('|')) {
        throw new Error('路径和性质里不能有 |（会把表格撑坏）')
      }
      const flags = Array.isArray(p.addRow.flags) ? p.addRow.flags : ['√', '×', '×', '×']
      if (flags.length !== 4 || flags.some((f) => !['√', '×'].includes(f))) {
        throw new Error('四格只能是 √ 或 ×')
      }
      level = levelOfPath(join(workspace(), p.addRow.path), workspace())?.level ?? 'R1'
      cleanTarget = p.addRow.path
    } else {
      const rows = parseRows(safeReadPolicy())
      const row = rows.find((r) => r.path === cleanTarget)
      if (!row) {
        throw new Error(
          `表里没有「${cleanTarget}」这一行。要加新行用 addRequest({ kind: 'table', payload: { addRow: { path, nature, flags } } })，` +
            `或在终端跑 node lib/apply.js addrow "<路径>" 工作 √ √ √ ×；只想改已有行就先把路径写成表里那个样子。`,
        )
      }
      if (p.delRow) {
        if (cleanTarget === '兜底') throw new Error('兜底行不能删')
      } else if (p.nature !== undefined) {
        if (!['工作', '玩闹'].includes(String(p.nature))) throw new Error('性质只能是 工作 或 玩闹')
      } else {
        const col = Number(p.col)
        if (!Number.isInteger(col) || col < 0 || col > 3) throw new Error('col 只能是 0–3（读/写/建/删）')
        if (!['√', '×'].includes(p.value)) throw new Error('值只能是 √ 或 ×')
      }
      level = levelOfPath(join(workspace(), cleanTarget), workspace())?.level ?? 'R1'
    }
  } else if (kind === 'tier') {
    const p = payload ?? {}
    const shape = checkTierShape(p.tier, p.scope)
    if (!shape.ok) throw new Error(shape.why)
    // 1 级点准即可；2/3 级要口令 —— 用 R1 这个挡位表示「要口令」，和 needsKey 对齐
    level = tierNeedsKey(shape.tier) ? 'R1' : 'R4'
    cleanTarget = shape.scope || '整个工作区'
    const mins = Number(minutes ?? DEFAULT_MINUTES)
    if (!Number.isFinite(mins) || mins <= 0) throw new Error('挡位时长必须是正数分钟')
    if (mins > MAX_MINUTES) throw new Error(`单个挡位最多 ${MAX_MINUTES} 分钟（4 小时）`)
    minutes = mins
    payload = { tier: shape.tier, scope: shape.scope }
  } else if (kind === 'limits') {
    level = LEVEL_CODE
    cleanTarget = 'limits.json'
  } else if (kind === 'code') {
    level = LEVEL_CODE
    if (!cleanTarget) throw new Error('要改哪个文件？')
  }

  // 第二张批下去还会撞「同一条不许自续」。
  const ageKey = (list) => [...new Set(list ?? [])].sort().join(',')
  const dup = pending.find(
    (r) =>
      r.kind === kind &&
      String(r.target ?? '') === cleanTarget &&
      ageKey(r.actions) === ageKey(useActions) &&
      Number(r.minutes ?? 0) === Number(minutes ?? 30) &&
      canonical(r.payload ?? {}) === canonical(payload ?? {}),
  )
  if (dup) {
    return {
      id: dup.id,
      level: dup.level,
      needsKey: needsKey(dup.level),
      summary: summarize(dup),
      kind: KIND_TEXT[dup.kind] ?? dup.kind,
      already: true,
    }
  }

  const req = {
    id: `req_${randomUUID().slice(0, 8)}`,
    at: new Date().toISOString(),
    kind,
    level,
    target: cleanTarget,
    actions: useActions,
    minutes: Number(minutes ?? 30),
    said: String(said ?? '').slice(0, 200),
    why: String(why ?? '').slice(0, 300),
    payload: payload ?? {},
    status: 'pending',
  }

  const all = readStore().filter((r) => r.status === 'pending' && prune([r]).length)
  writeStore([...all, req])
  return { id: req.id, level, needsKey: needsKey(level), summary: summarize(req), kind: KIND_TEXT[kind] ?? kind }
}

function safeReadPolicy() {
  try {
    return readFileSync(policyFile(), 'utf8')
  } catch {
    return ''
  }
}

// ───────── 批准 / 驳回 ─────────

function markDone(id, status) {
  const list = readStore().map((r) => (r.id === id ? { ...r, status, decidedAt: new Date().toISOString() } : r))
  writeStore(list)
  const done = list.find((r) => r.id === id)
  if (done) {
    audit({
      op: status,
      id: done.id,
      kind: done.kind,
      level: realLevelOf(done),
      target: done.target,
      summary: summarize(done),
      source: 'human',
    })
  }
}

/** 驳回：不需要口令（关着永远比开着安全）。 */
export function rejectRequest(id) {
  const req = loadRequests().find((r) => r.id === id)
  if (!req) throw new Error('这张申请单不在了（可能过期了）')
  markDone(id, 'rejected')
  return { ok: true, summary: summarize(req) }
}

/**
 * 批准前再查一遍申请内容。
 * requests.json 对 AI 是敞开的：申请单可能被手改过（✓ 隐身行、换时长、塞 'all' 动作……）。
 * addRequest 时的校验只防手滑，批准时必须照着同一把尺再量一次。
 */
function assertApprovable(req) {
  if (req.kind === 'table') {
    const p = req.payload ?? {}
    if (p.addRow) {
      const row = p.addRow
      if (typeof row.path !== 'string' || !row.path.trim()) throw new Error('加行缺路径')
      if (/[|\r\n]/.test(row.path) || /[|\r\n]/.test(String(row.nature ?? ''))) {
        throw new Error('路径和性质里不能有 | 或换行')
      }
      const flags = row.flags ?? ['√', '×', '×', '×']
      if (!Array.isArray(flags) || flags.length !== 4 || flags.some((f) => f !== '√' && f !== '×')) {
        throw new Error('四格只能是 √ 或 ×')
      }
    } else if (p.delRow) {
      if (String(req.target ?? '') === '兜底') throw new Error('兜底行不能删')
      if (!parseRows(safeReadPolicy()).some((r) => r.path === String(req.target ?? ''))) {
        throw new Error('表里没有这一行')
      }
    } else if (p.nature !== undefined) {
      if (!['工作', '玩闹'].includes(String(p.nature))) throw new Error('性质只能是 工作 或 玩闹')
      if (!parseRows(safeReadPolicy()).some((r) => r.path === String(req.target ?? ''))) {
        throw new Error('表里没有这一行')
      }
    } else {
      const col = Number(p.col)
      if (!Number.isInteger(col) || col < 0 || col > 3) throw new Error('col 只能是 0–3')
      if (p.value !== '√' && p.value !== '×') throw new Error('值只能是 √ 或 ×')
      if (!parseRows(safeReadPolicy()).some((r) => r.path === String(req.target ?? ''))) {
        throw new Error('表里没有这一行')
      }
    }
    return
  }
  if (req.kind === 'grant') {
    const acts = Array.isArray(req.actions) ? req.actions : []
    if (!acts.length || acts.some((a) => !ACTIONS.includes(a))) throw new Error('授权动作只能是 read/write/create/delete')
    const mins = Number(req.minutes)
    if (!Number.isFinite(mins) || mins <= 0 || mins > MAX_MINUTES) throw new Error(`时长只能是 1–${MAX_MINUTES} 分钟`)
    if (!String(req.target ?? '').trim()) throw new Error('授权缺路径')
    if (!levelOfPath(join(workspace(), String(req.target)), workspace())) throw new Error('只能申请工作区内的路径')
    return
  }
  if (req.kind === 'tier') {
    const shape = checkTierShape(req.payload?.tier, req.payload?.scope)
    if (!shape.ok) throw new Error(shape.why)
    const mins = Number(req.minutes)
    if (!Number.isFinite(mins) || mins <= 0 || mins > MAX_MINUTES) throw new Error(`时长只能是 1–${MAX_MINUTES} 分钟`)
    return
  }
  if (req.kind === 'code') {
    if (!String(req.target ?? '').trim()) throw new Error('要改哪个文件？')
  }
}

/**
 * 批准。R0/R1/R2 必须先过口令。
 * 层级**当场重算**，不信申请单里写的那份——申请单是 AI 写的，可以造假。
 * @param {string} id
 * @param {string} pass 口令（R3/R4 用不到，传空）
 */
export function approveRequest(id, pass = '') {
  const req = loadRequests().find((r) => r.id === id)
  if (!req) throw new Error('这张申请单不在了（可能过期了）')
  assertApprovable(req)

  const level = realLevelOf(req)
  const needKey = needsKey(level) || ['code', 'limits'].includes(req.kind)
  if (isReady() && needKey) {
    if (!pass) throw new Error('这一条要口令')
    checkPass(pass) || throwPass()
  }

  const fixed = { ...req, level }
  if (req.kind === 'grant') return approveGrant(fixed, pass, needKey)
  if (req.kind === 'tier') return approveTier(fixed, pass, needKey)
  if (req.kind === 'table') return approveTable(fixed)
  return approveWindow(fixed, pass)
}

/** 按申请内容重算层级，不看申请单自报的那一格。 */
export function realLevelOf(req) {
  if (req.kind === 'code' || req.kind === 'limits') return LEVEL_CODE
  if (req.kind === 'table') {
    if (req.payload?.addRow) {
      return levelOfPath(join(workspace(), req.payload.addRow.path), workspace())?.level ?? 'R1'
    }
    return levelOfPath(join(workspace(), req.target), workspace())?.level ?? 'R1'
  }
  if (req.kind === 'grant') {
    return levelOfPath(join(workspace(), req.target), workspace())?.level ?? 'R4'
  }
  if (req.kind === 'tier') return tierNeedsKey(req.payload?.tier) ? 'R1' : 'R4'
  return 'R1'
}

function throwPass() {
  throw new Error('口令不对')
}

/** 开一条限时授权。R3/R4 走内存，R0/R1/R2 带签名写盘。
 *  「谁写谁算」，而 AI 用 /tmp 脚本进程内写文件是门禁看不见的。退回内存层。 */
function approveGrant(req, pass, needKey) {
  // 签名必须算在「将来落盘的那个字符串」上，否则带尾斜杠的申请签发即死。
  const cleanTarget = String(req.target ?? '').trim().replace(/\/+$/, '')
  const expires = new Date(Date.now() + Number(req.minutes ?? 30) * 60_000).toISOString()
  const at = new Date().toISOString()
  const payload = { path: cleanTarget, actions: req.actions, minutes: Number(req.minutes ?? 30), expires, at, id: req.id }

  if (needKey && isReady()) {
    const sig = signWith(pass, grantPayload(payload))
    writeSignedGrant({ ...payload, said: req.said, source: 'human', sig, uses: Number(req.uses ?? 0) })
  } else {
    addMemoryGrant({ ...payload, said: req.said, source: 'human', uses: Number(req.uses ?? 0) })
  }
  markDone(req.id, 'approved')
  return { ok: true, summary: summarize(req), mode: needKey ? 'disk' : 'memory' }
}

/**
 * 开挡位：1 级走内存（点准即生效），2/3 级带签名落盘。
 * 签名算在「将来落盘的那份字段」上 —— 字段顺序/内容必须一模一样，否则签发即死。
 */
function approveTier(req, pass, needKey) {
  const shape = checkTierShape(req.payload?.tier, req.payload?.scope)
  if (!shape.ok) throw new Error(shape.why)
  const minutes = Math.min(Number(req.minutes ?? DEFAULT_MINUTES), MAX_MINUTES)
  const expires = new Date(Date.now() + minutes * 60_000).toISOString()
  const at = new Date().toISOString()
  const entry = { tier: shape.tier, scope: shape.scope, minutes, expires, at, id: req.id, said: req.said }
  if (needKey && isReady()) {
    entry.sig = signWith(pass, grantPayload({
      path: shape.scope,
      actions: ACTIONS.slice(),
      minutes,
      expires,
      at,
      id: req.id,
      tier: shape.tier,
      scope: shape.scope,
    }))
  }
  const full = writeTierEntry(entry)
  markDone(req.id, 'approved')
  return { ok: true, summary: summarize(req), mode: full.sig ? 'disk' : 'memory' }
}

/** 改权限表：插件自己动手，AI 不碰权限表。 */
function approveTable(req) {
  const file = policyFile()
  const text = safeReadPolicy()
  if (!text) throw new Error('读不到权限表，一格都没改')

  let next = null
  if (req.payload?.addRow) {
    next = insertRow(text, {
      path: req.payload.addRow.path,
      nature: req.payload.addRow.nature || '工作',
      flags: Array.isArray(req.payload.addRow.flags) ? req.payload.addRow.flags : ['√', '×', '×', '×'],
      after: req.payload.addRow.after,
    })
  } else if (req.payload?.delRow) {
    next = deleteRow(text, req.target)
  } else if (req.payload?.nature !== undefined) {
    next = setNature(text, req.target, req.payload.nature)
  } else {
    next = setCell(text, req.target, Number(req.payload?.col), req.payload?.value)
  }
  if (next === null) throw new Error('这一行认不出来，一格都没改')

  try {
    copyFileSync(file, backupFile())
  } catch {
    /* 备份失败也照改，但会少一道回滚 */
  }
  writeFileSync(file, next)
  markDone(req.id, 'approved')
  return { ok: true, summary: summarize(req), tableHash: tableHash(next) }
}

/** 发窗令牌：AI 在窗内自己动手，用完即废。 */
function approveWindow(req, pass) {
  const abs = req.kind === 'code' ? absOf(req.target) : limitsFile()
  if (req.kind === 'code' && lockKind(abs) !== 'code') {
    throw new Error(`「${req.target}」不在插件目录里，不能发代码令牌`)
  }
  const level = levelOfAbs(abs)
  const expires = new Date(Date.now() + ttlFor(level, req.kind)).toISOString()
  const scope = { paths: [abs], actions: ['write', 'create', 'delete'] }
  const sig = isReady() ? signWith(pass, tokenPayload({ id: req.id, kind: req.kind, level, scope, expires })) : ''
  if (!sig) throw new Error('还没设口令，发不出令牌')
  addToken({ id: req.id, kind: req.kind, level, scope, expires, sig, uses: needsKey(level) ? 1 : 3 })
  markDone(req.id, 'approved')
  return { ok: true, summary: summarize(req), window: true }
}

// ───────── 直接改表用的小工具 ─────────

/** 把某一行某一格写成指定值。 */
export function setCell(text, rowPath, col, value) {
  const lines = String(text).split('\n')
  for (const r of parseRows(text)) {
    if (r.path !== rowPath) continue
    const raw = lines[r.line]
    const indent = raw.match(/^\s*/)?.[0] ?? ''
    const cells = raw.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
    if (cells.length !== 6) return null
    cells[2 + col] = value
    lines[r.line] = `${indent}| ${cells.join(' | ')} |`
    return lines.join('\n')
  }
  return null
}

/** 删掉表里一行（兜底行不许删）。 */
export function deleteRow(text, rowPath) {
  if (rowPath === '兜底') return null
  const lines = String(text).split('\n')
  const hit = parseRows(text).find((r) => r.path === rowPath)
  if (!hit) return null
  lines.splice(hit.line, 1)
  return lines.join('\n')
}

/** 改表里一行的性质（玩 / 工作）。 */
export function setNature(text, rowPath, nature) {
  if (!['工作', '玩闹'].includes(String(nature))) return null
  const lines = String(text).split('\n')
  for (const r of parseRows(text)) {
    if (r.path !== rowPath) continue
    const raw = lines[r.line]
    const indent = raw.match(/^\s*/)?.[0] ?? ''
    const cells = raw.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
    if (cells.length !== 6) return null
    cells[1] = String(nature)
    lines[r.line] = `${indent}| ${cells.join(' | ')} |`
    return lines.join('\n')
  }
  return null
}

/**
 *   1. 给了 after：插在表里那条路径的下一行；after 找不到就不插（返回 null）；
 *   2. 没给 after：按同组落位——路径有 / 的取第一段当组名，没有 / 的算「顶层文档」，
 *      找该组最后一行，插它后面；
 *   3. 该组还没有行：照老规矩插到兜底前；没兜底就接在最后一行后面。
 */
export function insertRow(text, { path, nature, flags, after }) {
  const lines = String(text).split('\n')
  const rows = parseRows(text)
  const clean = (p) => String(p ?? '').replace(/`/g, '').trim()
  const cleanPath = clean(path)
  if (!cleanPath || cleanPath.includes('\n') || cleanPath.includes('|')) return null
  const bare = (p) => clean(p).replace(/\/+$/, '')
  const fs = process.getBuiltinModule?.('node:fs')
  const pathMod = process.getBuiltinModule?.('node:path')
  if (rows.some((r) => bare(r.path) === bare(cleanPath))) return null
  const fallback = rows.find((r) => r.path === '兜底')
  const hasChild = (p) => rows.some((x) => bare(x.path).startsWith(p + '/'))
  const isDirOnDisk = (p) => {
    try {
      return Boolean(fs && pathMod && fs.statSync(pathMod.join(workspace(), p)).isDirectory())
    } catch {
      return false
    }
  }
  const groupOfRow = (r) => {
    const p = bare(r.path)
    if (p.includes('/')) return p.split('/')[0]
    return hasChild(p) || isDirOnDisk(p) ? p : ''
  }
  const newBare = bare(cleanPath)
  const newIsZone = cleanPath.endsWith('/') || newBare.includes('/') || isDirOnDisk(newBare) || hasChild(newBare)
  const group = newIsZone ? newBare.split('/')[0] : ''
  const line = `| ${cleanPath} | ${nature} | ${flags.join(' | ')} |`
  if (after !== undefined && after !== null && String(after).trim() !== '') {
    const anchor = rows.find((r) => bare(r.path) === bare(after))
    if (!anchor || bare(anchor.path) === '兜底') return null
    if (groupOfRow(anchor) !== group) return null
    lines.splice(anchor.line + 1, 0, line)
    return lines.join('\n')
  }
  let anchor = null
  for (const r of rows) {
    if (r.path === '兜底') continue
    if (groupOfRow(r) === group) anchor = r
  }
  if (anchor) {
    lines.splice(anchor.line + 1, 0, line)
    return lines.join('\n')
  }
  if (fallback) {
    lines.splice(fallback.line, 0, line)
  } else {
    const last = rows[rows.length - 1]
    if (!last) return null
    lines.splice(last.line + 1, 0, line)
  }
  return lines.join('\n')
}

// ───────── 影子 / 真拦 切换 ─────────

/** 切模式。切 enforce 要口令（这是改锁）。 */
export function setModeSafe(mode, pass = '') {
  const target = mode === 'enforce' ? 'enforce' : 'shadow'
  // 两个方向都要口令。切真拦是把闸门打开，切「只看」是把闸门关掉 ——
  if (isReady()) {
    if (!pass) {
      throw new Error(target === 'enforce' ? '切真拦要口令' : '切「只看」要口令（这一下等于把闸门关掉）')
    }
    checkPass(pass) || throwPass()
  }
  const from = getMode()
  const now = setModeRaw(target)
  try {
    audit({ op: 'mode', from, to: now, source: 'apply' })
  } catch {
    /* 留痕失败不挡切换本身 */
  }
  return { mode: now }
}

/**
 * 清掉盘上已经过期的窗口令牌与限时授权。
 *
 * 判定时本来就不认过期条目（liveTokens / loadGrants 都按 expires 剪），
 * 但文件里留着的**带签名**条目，遇到系统时钟往回调就会重新"活着"。
 * 面板一开就顺手扫一遍，死条目直接抹掉。
 */
export function purgeExpired(now = Date.now()) {
  const sweep = (path, key) => {
    try {
      const data = JSON.parse(readFileSync(path, 'utf8'))
      const list = Array.isArray(data?.[key]) ? data[key] : []
      const kept = list.filter((t) => Number.isFinite(Date.parse(t?.expires ?? '')) && Date.parse(t.expires) > now)
      if (kept.length === list.length) return 0
      writeFileSync(path, JSON.stringify({ ...data, [key]: kept }, null, 2) + '\n')
      return list.length - kept.length
    } catch {
      return 0
    }
  }
  return {
    sealed: sweep(process.env.SYSTEM_CONTROL_SEALED || join(dataDir(), 'sealed.json'), 'tokens'),
    grants: sweep(process.env.SYSTEM_CONTROL_GRANTS || join(dataDir(), 'grants.json'), 'grants'),
  }
}

function setModeRaw(mode) {
  return setMode(mode)
}

// ───────── 命令行 ─────────
// AI 提申请只到这里：node lib/apply.js add grant "路径" read,write 30 "原话" "理由"
//   node lib/apply.js list
//   node lib/apply.js approve <id>
//   node lib/apply.js table "<行路径>" <0-3> <√|×>
//   node lib/apply.js addrow "<新路径>" 工作 √ √ √ ×
//   node lib/apply.js mode shadow|enforce
//   node lib/apply.js key state|init
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, ...rest] = process.argv.slice(2)

  /** 在真终端里读一行口令。管道/脚本一律拒，免得 AI 自己给自己批。 */
  const askPass = async (hint = '口令：') => {
    if (!process.stdin.isTTY) throw new Error('这条要在真终端里手敲（管道和脚本会被拒）')
    const { createInterface } = await import('node:readline/promises')
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      return await rl.question(hint)
    } finally {
      rl.close()
    }
  }

  try {
    if (cmd === 'add') {
      const [kind, target, a1, a2, a3, a4] = rest
      if (kind === 'grant') {
        console.log(JSON.stringify(addRequest({ kind, target, actions: String(a1 ?? '').split(','), minutes: Number(a2 ?? 30), said: a3 ?? '', why: a4 ?? '' }), null, 2))
      } else if (kind === 'table') {
        const col = Number(a1)
        console.log(JSON.stringify(addRequest({ kind, target, minutes: Number(a3 ?? 60), said: a4 ?? '', payload: { col, value: a2 } }), null, 2))
      } else if (kind === 'tier') {
        // 参数位：target=级数，a1=scope，a2=分钟，a3=原话
        console.log(JSON.stringify(addRequest({ kind, target: a1 ?? '', minutes: Number(a2 ?? DEFAULT_MINUTES), said: a3 ?? '', why: '开挡位', payload: { tier: Number(target), scope: a1 ?? '' } }), null, 2))
      } else if (kind === 'code' || kind === 'limits') {
        console.log(JSON.stringify(addRequest({ kind, target, minutes: Number(a1 ?? 5), said: a2 ?? '', why: a3 ?? '' }), null, 2))
      } else {
        console.log('类型只能是 grant / table / code / limits')
        process.exitCode = 2
      }
    } else if (cmd === 'list') {
      const list = describeRequests()
      console.log(list.length ? JSON.stringify(list, null, 2) : '（没有待批申请）')
    } else if (cmd === 'approve') {
      const id = rest[0]
      if (!id) throw new Error('要给申请单号：node lib/apply.js approve req_xxxxxxxx')
      const req = describeRequests().find((p) => p.id === id)
      if (!req) throw new Error('这张申请单不在了（可能过期）')
      const pass = req.needsKey ? await askPass(`批准「${req.summary}」的口令：`) : ''
      const out = approveRequest(id, pass)
      console.log(JSON.stringify(out, null, 2))
    } else if (cmd === 'table') {
      const [rowPath, colRaw, val] = rest
      if (!rowPath || colRaw === undefined || !val) throw new Error('用法：table "<行路径>" <0-3> <√|×>')
      const col = Number(colRaw)
      const level = levelOfPath(join(workspace(), rowPath), workspace())?.level ?? 'R1'
      const pass = needsKey(level) ? await askPass(`改「${rowPath}」的口令：`) : ''
      if (pass || needsKey(level)) {
        if (!checkPass(pass)) throw new Error('口令不对')
      }
      const id = addRequest({ kind: 'table', target: rowPath, payload: { col, value: val }, minutes: 60, said: '终端直接改的', why: '终端改表' }).id
      const out = approveRequest(id, pass)
      console.log(JSON.stringify(out, null, 2))
    } else if (cmd === 'addrow') {
      // 行不存在就报「表里没有这一行」，AI 只能猜 payload 猜十几轮。
      const [rowPath, nature, f0, f1, f2, f3] = rest
      if (!rowPath) throw new Error('用法：addrow "<路径>" [性质] [读] [写] [建] [删]，例：addrow "区一/某某.md" 工作 √ √ √ ×')
      const flags = [f0, f1, f2, f3].map((x) => (x === '√' ? '√' : '×'))
      const level = levelOfPath(join(workspace(), rowPath), workspace())?.level ?? 'R1'
      const pass = needsKey(level) ? await askPass(`给「${rowPath}」加表行的口令：`) : ''
      if (needsKey(level) && !checkPass(pass)) throw new Error('口令不对')
      const id = addRequest({
        kind: 'table',
        payload: { addRow: { path: rowPath, nature: nature || '工作', flags } },
        minutes: 60,
        said: '终端直接加的表行',
        why: '终端加权限表行',
      }).id
      console.log(JSON.stringify(approveRequest(id, pass), null, 2))
    } else if (cmd === 'mode') {
      const want = rest[0] === 'enforce' ? 'enforce' : 'shadow'
      const pass = await askPass(want === 'enforce' ? '切真拦的口令：' : '切「只看」的口令（等于关闸门）：')
      console.log(JSON.stringify(setModeSafe(want, pass), null, 2))
    } else {
      console.log('用法：add grant|table|code|limits|tier … | list | approve <id> | table "<路径>" <0-3> <√|×> | addrow "<路径>" [性质] [读] [写] [建] [删] | mode shadow|enforce')
      process.exitCode = 2
    }
  } catch (error) {
    console.error(String(error?.message ?? error))
    process.exitCode = 1
  }
}
