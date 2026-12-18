// 系统控制 · 权限表解析（核心与面板共用同一份口径）
//
// 权限表格式：
//   ## <policyTableHeading>
//   | 路径 | 性质 | 读 | 写 | 建 | 删 |
//   |---|---|---|---|---|---|
//   | 区/文件 | 工作 | √ | × | × | × |
//   | 兜底 | 工作 | × | × | × | × |
//
// 勾：√ ✓ 是 Y y on 开；叉：× ✗ 否 N n off 关。

import { policyHeading } from './paths.js'

export const COLS = ['读', '写', '建', '删']
export const ON_MARK = /^(√|✓|是|Y|y|on|开)$/
export const OFF_MARK = /^(×|✗|否|N|n|off|关)$/

function escapeRe(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 当前配置的「## 二级标题」匹配式。 */
export function sectionHead() {
  return new RegExp(`^##\\s*${escapeRe(policyHeading())}`)
}

export function tableSection(text) {
  const head = sectionHead()
  const out = []
  let inside = false
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (head.test(line)) {
      inside = true
      out.push(raw)
      continue
    }
    if (inside && /^##\s/.test(line)) break
    if (inside) out.push(raw)
  }
  return out.join('\n')
}

/** 权限表标题出现几次。多于一次按「藏了第二张表」处理。 */
export function sectionCount(text) {
  const head = sectionHead()
  return String(text ?? '')
    .split(/\r?\n/)
    .filter((l) => head.test(l.trim())).length
}

/**
 * 解析权限表行。
 * @returns {{line:number, path:string, nature:string, flags:string[]}[]}
 *   path 已去掉反引号、首尾空白和尾部斜杠；兜底行统一成「兜底」。
 */
export function parseRows(text) {
  const head = sectionHead()
  const rows = []
  const lines = String(text ?? '').split('\n')
  let inside = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (head.test(line)) {
      inside = true
      continue
    }
    if (inside && /^##\s/.test(line)) {
      inside = false
      continue
    }
    if (!inside || !line.startsWith('|')) continue
    if (/^[|\s:-]+$/.test(line)) continue
    const cells = line
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((c) => c.replace(/`/g, '').trim())
    if (cells.length !== 6) continue
    if (!ON_MARK.test(cells[2]) && !OFF_MARK.test(cells[2])) continue
    let path = cells[0].replace(/\/+$/, '')
    if (!path || path === '路径') continue
    if (path === '兜底' || path === '（兜底）' || path === '*') path = '兜底'
    rows.push({
      line: i,
      path,
      nature: cells[1],
      flags: cells.slice(2, 6).map((c) => (ON_MARK.test(c) ? '√' : '×')),
    })
  }
  return rows
}

/**
 * @returns {{path:string, nature:string, read:boolean, write:boolean, create:boolean, delete:boolean}[]}
 */
export function parsePolicy(text) {
  const rules = parseRows(text).map((r) => ({
    path: r.path === '兜底' ? '' : r.path,
    nature: r.nature,
    read: r.flags[0] === '√',
    write: r.flags[1] === '√',
    create: r.flags[2] === '√',
    delete: r.flags[3] === '√',
  }))
  rules.sort((a, b) => b.path.length - a.path.length)
  return rules
}
