// 系统控制 · 当日限额（本地计数器）
//
// 答「一天最多读几次／写几次」这类问题。纯本地：
//   limits.json —— 限额规则：
//     { "limits": [
//         { "path": "docs", "action": "read", "perDay": 5 },
//         { "path": "notes/", "action": "write", "perDay": 20 }
//     ] }
//   usage.json —— 今天的计数，过一天自动从零开始。
//
// 不联网、不计费、不动上下文。没配 limits 就完全不生效——默认是关的。

import { readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dataDir, timezone } from './paths.js'

const defaultLimits = () => join(dataDir(), 'limits.json')
const defaultUsage = () => join(dataDir(), 'usage.json')

export function limitsFile() {
  return process.env.SYSTEM_CONTROL_LIMITS || defaultLimits()
}
export function usageFile() {
  return process.env.SYSTEM_CONTROL_USAGE || defaultUsage()
}

/** 今天：YYYY-MM-DD（本地时区）。 */
export function todayKey(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone(), year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

/** 读规则（带 mtime 缓存）。 */
let limitsCache = { stamp: -1, list: [] }
export function loadLimits(file = limitsFile()) {
  let stamp = -1
  try {
    stamp = statSync(file).mtimeMs
  } catch {
    limitsCache = { stamp: -1, list: [] }
    return []
  }
  if (limitsCache.stamp === stamp) return limitsCache.list
  const data = readJson(file, null)
  const list = Array.isArray(data?.limits)
    ? data.limits
        .filter((l) => l && typeof l.path === 'string' && Number.isFinite(Number(l.perDay)) && Number(l.perDay) > 0)
        .map((l) => ({ path: l.path.replace(/\/+$/, ''), action: String(l.action ?? 'read'), perDay: Number(l.perDay) }))
    : []
  limitsCache = { stamp, list }
  return list
}

/** 读今天的计数；日期不对就当零。 */
export function loadUsage(file = usageFile()) {
  const data = readJson(file, null)
  const today = todayKey()
  if (!data || data.day !== today || typeof data.counts !== 'object' || !data.counts) {
    return { day: today, counts: {} }
  }
  return { day: today, counts: data.counts }
}

function saveUsage(usage, file = usageFile()) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(usage, null, 2) + '\n')
}

/** 命中的限额规则（最长路径优先）。 */
export function matchLimit(rel, action, list = loadLimits()) {
  if (!rel) return undefined
  const hits = list
    .filter((l) => rel === l.path || rel.startsWith(`${l.path}/`))
    .filter((l) => l.action === action || l.action === 'all')
    .sort((a, b) => b.path.length - a.path.length)
  return hits[0]
}

/**
 * 放行前查一次。
 * @returns {{blocked: boolean, used: number, perDay: number, path: string} | null} null = 没限额
 */
export function checkQuota(rel, action, opts = {}) {
  const limit = matchLimit(rel, action, opts.limits)
  if (!limit) return null
  const usage = opts.usage ?? loadUsage()
  const used = Number(usage.counts[`${limit.path}|${limit.action}`] ?? 0)
  return { blocked: used >= limit.perDay, used, perDay: limit.perDay, path: limit.path, action: limit.action }
}

/** 放行后记一次。没配限额的路径不写盘。 */
export function countUse(rel, action, opts = {}) {
  const limit = matchLimit(rel, action, opts.limits)
  if (!limit) return null
  const file = opts.file ?? usageFile()
  const usage = opts.usage ?? loadUsage(file)
  const key = `${limit.path}|${limit.action}`
  usage.counts[key] = Number(usage.counts[key] ?? 0) + 1
  saveUsage(usage, file)
  return { used: usage.counts[key], perDay: limit.perDay, path: limit.path }
}

/** 给面板看：今天的用量。 */
export function usageReport(opts = {}) {
  const limits = opts.limits ?? loadLimits()
  const usage = opts.usage ?? loadUsage()
  return limits.map((l) => ({
    path: l.path,
    action: l.action,
    perDay: l.perDay,
    used: Number(usage.counts[`${l.path}|${l.action}`] ?? 0),
  }))
}
