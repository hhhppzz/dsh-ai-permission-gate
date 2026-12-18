// 系统控制 · 层级推导
//
// 层级不看台账，只看路径结构。新建文件夹自动是 R3，放个 `管理.md` 进去
// 自动是 R2——这就是「我加文件夹或者加区自动适配」的实现方式。
//
//   R1 = 顶层：顶层文档与一级区目录本身
//   R2 = 区管理：各区的 `管理.md` / `说明.md`
//   R3 = 文件夹：所有层级目录一律 R3，不看深度
//   R4 = 文件：除区管理以外的所有文件
//
// 层级只回答「走到第几步才轮到它」，不回答「能不能读、能不能写」。
// 读写是另一个维度，按具体路径单独批，一个文件夹一个批。

import { statSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, isAbsolute } from 'node:path'

/**
 * 展开家目录写法：`~`、`~/x`、`~root/x`、`$HOME/x`、`$HOMEx`、`${HOME}/x`。
 * bash 会先展开，但插件拿到的是命令原文，得自己认，否则这些路径
 * 会被当成「工作区相对路径」去查表，落在兜底行上，救命后门就失效了。
 * `~~/x` 这种 shell 本身不展开的写法故意保持原样（当相对路径）。
 */
export function expandHome(target) {
  if (target === '~') return homedir()
  if (target.startsWith('~/')) return homedir() + target.slice(1)
  const user = /^~[A-Za-z0-9_.-]+(?=\/|$)/.exec(target)
  if (user) return homedir() + target.slice(user[0].length)
  if (target === '$HOME' || target === '${HOME}') return homedir()
  if (target.startsWith('$HOME')) return homedir() + target.slice('$HOME'.length)
  if (target.startsWith('${HOME}')) return homedir() + target.slice('${HOME}'.length)
  return target
}

/** 认作区台账的文件名。 */
export const INDEX_FILES = ['管理.md', '说明.md']

/** 层级，从浅到深。 */
export const LEVELS = ['R1', 'R2', 'R3', 'R4']

/** 层级含义（给拒绝理由用）。 */
export const LEVEL_TEXT = {
  R1: '顶层，开工就该看到',
  R2: '区管理，选了区才读',
  R3: '文件夹，选了文件夹才进',
  R4: '具体文件，说了要哪几份才开',
}

/** 绝对路径转工作区相对路径；不在工作区内返回 undefined。 */
export function toRelative(target, workspace) {
  if (typeof target !== 'string' || !target) return undefined
  // 先把家目录写法展开（~ / $HOME / ~root / ${HOME}x 都认），
  // 是个不存在的怪文件名，但用户十有八九是手滑，按分隔符处理更安全。
  const raw = expandHome(target).replace(/\\/g, '/')
  const ws = resolve(workspace)
  // 绝对路径和相对路径统一处理：相对路径按工作区根解析（bash 的 cwd 拿不到，这是已知缺口），
  // `..` 交给 resolve 按真实层数消解。
  // 早退版本只看「字符串是否以 .. 开头」，于是 `../workspace/x`、
  // 而内核照样能把它们落回工作区内部，等于四开关全绕过。必须真实解析。
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(ws, raw)
  if (abs === ws) return ''
  if (!abs.startsWith(ws + '/')) return undefined
  return abs.slice(ws.length + 1)
}

/**
 * 判断一个路径属于哪一层。
 * @param {string} relativePath 工作区相对路径（不带开头的 /）
 * @param {boolean} isDir 是否目录
 * @returns {'R1'|'R2'|'R3'|'R4'}
 */
export function levelOf(relativePath, isDir) {
  const parts = String(relativePath ?? '').split('/').filter(Boolean)
  if (parts.length === 0) return 'R1' // 工作区根本身
  if (parts.length === 1) return 'R1' // 顶层文件，或一级区目录
  if (parts.length === 2 && !isDir && INDEX_FILES.includes(parts[1])) return 'R2'
  if (isDir) return 'R3'
  return 'R4'
}

/**
 * 带磁盘探测的版本：路径不存在时（比如要新建的文件），
 * 按它的父目录 + 名字推——父目录是 R3，新文件就是 R4。
 * @param {string} target 绝对或工作区相对路径
 * @param {string} workspace 工作区根
 * @returns {{level: string, path: string, isDir: boolean} | null} 工作区外返回 null
 */
export function levelOfPath(target, workspace) {
  const rel = toRelative(target, workspace)
  if (rel === undefined) return null
  if (!rel) return { level: 'R1', path: '', isDir: true }

  let isDir = false
  try {
    isDir = statSync(join(workspace, rel)).isDirectory()
  } catch {
    // 不存在：当作文件处理，层级按路径结构算出来即可
    isDir = false
  }
  return { level: levelOf(rel, isDir), path: rel, isDir }
}

/**
 * 一次扫出全库每个条目的层级。
 * @param {string} workspace 工作区根
 * @param {(rel: string) => boolean} [skip] 返回 true 的路径连同其子项一起跳过
 * @returns {{path: string, level: string, isDir: boolean}[]}
 */
export function scanLevels(workspace, skip) {
  const out = []
  const walk = (dir, rel) => {
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (skip?.(childRel)) continue
      const isDir = entry.isDirectory()
      out.push({ path: childRel, level: levelOf(childRel, isDir), isDir })
      if (isDir) walk(join(dir, entry.name), childRel)
    }
  }
  walk(workspace, '')
  return out
}

// ───────── 挡位 0–3（横轴：这一阵子能摸多大范围） ─────────
//
// 跟 R1–R4 是两回事，别混：
//   R 级  = 这一动有多重（由路径结构推，固定不变）
//   挡位  = 这一阵子放开多宽（一次一给，用完回落）
//
//   0 = 不开挡位（只动点名的、或单独授权过的文件）—— 不是全拒
//   1 = 夹：一个文件夹，能到里面直接的文件，不许再往下钻
//   2 = 区：一个区，区内任意深度随便动
//   3 = 总：跨区，但每个区只到顶层（区目录、区管理、区里第一层）
// 旧的「W1–W4」和「1=总…4=文件」作废，别再照那个叫。

export const TIERS = [0, 1, 2, 3]

export const TIER_TEXT = {
  0: '不开挡位（只动点名的）',
  1: '夹（一个文件夹，到里面直接的文件）',
  2: '区（一个区，里面随便动）',
  3: '总（跨区，每个区只到顶层）',
}

/** 挡位几要口令：2/3 要，1 点「准」即可。 */
export function tierNeedsKey(tier) {
  return Number(tier) >= 2
}

/**
 * 挡位形状校验：`跨区 + 深钻` 这种组合一律造不出来。
 * @param {number} tier 1/2/3
 * @param {string} scope 挡位基准（1/2 必填；3 必须空 = 工作区根）
 */
export function checkTierShape(tier, scope) {
  const t = Number(tier)
  const s = String(scope ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!TIERS.includes(t) || t === 0) return { ok: false, why: '挡位只能是 1/2/3（0 等于不开，不用建）' }
  if (t === 3) {
    if (s) return { ok: false, why: '挡位 3（总）本来就跨整个工作区，不用也不许再带 scope' }
    return { ok: true, tier: 3, scope: '' }
  }
  if (!s) return { ok: false, why: '挡位 1/2 必须写清 scope（哪个夹／哪个区）；工作区根只许挡位 3' }
  if (!s.includes('/')) {
    if (t === 1) return { ok: false, why: `「${s}」是一个区，挡位 1 是「夹」，请指定区里的一个文件夹` }
    return { ok: true, tier: 2, scope: s }
  }
  if (t === 2) return { ok: false, why: `「${s}」是一个文件夹，挡位 2 是「区」，scope 请写到区名` }
  return { ok: true, tier: 1, scope: s }
}

/**
 * 挡位管不管得着这个路径。
 * @param {number} tier 1/2/3
 * @param {string} scope 挡位基准
 * @param {string} rel 工作区相对路径
 */
export function tierAllows(tier, scope, rel) {
  const t = Number(tier) || 0
  const target = String(rel ?? '').replace(/\/+$/, '')
  if (t <= 0 || !target) return false
  const base = String(scope ?? '').trim().replace(/^\/+|\/+$/g, '')
  if (t === 3) {
    // 总：整院都能进门，但每个区只到顶层（区、区管理、区里第一层）
    return target.split('/').filter(Boolean).length <= 2
  }
  if (!base) return false
  if (t === 2) return target === base || target.startsWith(base + '/')
  if (target === base) return true
  if (!target.startsWith(base + '/')) return false
  return !target.slice(base.length + 1).includes('/')
}

/** 给面板／回话的一行字：「2 级 · 区一」。 */
export function tierLabel(tier, scope) {
  const t = Number(tier) || 0
  if (t <= 0) return '0 级（没开）'
  return t === 3 ? '3 级 · 整个工作区' : `${t} 级 · ${scope || '?'}`
}
