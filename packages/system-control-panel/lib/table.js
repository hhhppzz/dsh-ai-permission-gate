// 系统控制 · 面板核心：读表 / 改一格 / 写回
//
// 三条红线：
//   1. 解析出 0 行就一格都不写；
//   2. 只改那一行的那一格，不重排、不动别的字节；
//   3. 写前备份，备份落点见 config.backupFile。

import { readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { parseRows, COLS } from '../../system-control/lib/parse.js'
import { policyFile, backupFile } from '../../system-control/lib/paths.js'

export { COLS }

export { parseRows }

/** 改一格：认勾/叉两套符号，翻完写回 √ ↔ ×。认不出就返回 null，一格都不动。 */
export function toggle(text, lineIndex, col) {
  const lines = String(text).split('\n')
  const raw = lines[lineIndex]
  if (raw === undefined) return null
  const cells = raw.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
  if (cells.length !== 6) return null
  const i = 2 + col
  if (i < 2 || i > 5) return null
  const on = /^(√|✓|是|Y|y|on|开)$/.test(cells[i].replace(/`/g, ''))
  const off = /^(×|✗|否|N|n|off|关)$/.test(cells[i].replace(/`/g, ''))
  if (!on && !off) return null
  cells[i] = on ? '×' : '√'
  lines[lineIndex] = raw.match(/^\s*/)[0] + '| ' + cells.join(' | ') + ' |'
  return lines.join('\n')
}

/** 读全表。 */
export function readTable() {
  const text = readFileSync(policyFile(), 'utf8')
  return { text, rows: parseRows(text) }
}

/** 写回（先备份）。 */
export function save(text) {
  const file = policyFile()
  const backup = backupFile()
  copyFileSync(file, backup)
  writeFileSync(file, text)
  return backup
}

/**
 * 一次性改一格并落盘。
 * @returns {{ok: boolean, rows?: object[], why?: string}}
 */
export function toggleAndSave(lineIndex, col) {
  const { text, rows } = readTable()
  if (rows.length === 0) return { ok: false, why: '权限表解析出 0 行，为免写坏，一格都不改' }
  const next = toggle(text, lineIndex, col)
  if (next === null) return { ok: false, why: '这一格认不出来，没动' }
  save(next)
  return { ok: true, rows: readTable().rows }
}
