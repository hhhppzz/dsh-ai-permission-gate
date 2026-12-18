// 系统控制 · 路径与配置（唯一来源）
//
// 所有可变的个人环境信息都从这里取：工作区、权限表、数据目录、锁域、时区等。
// 取值顺序：环境变量 → 配置文件 → 默认值。配置文件默认在
// ~/.dsh/system-control/config.json，可用 SYSTEM_CONTROL_CONFIG 指到别处。

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

function configPath() {
  return process.env.SYSTEM_CONTROL_CONFIG || join(homedir(), '.dsh', 'system-control', 'config.json')
}

let cached = { file: '', stamp: '', data: {} }

/** 读取配置文件；不存在或解析失败时按空配置处理。 */
export function config() {
  const file = configPath()
  let stamp = ''
  try {
    const st = statSync(file)
    stamp = `${st.mtimeMs}:${st.size}`
  } catch {
    stamp = ''
  }
  if (cached.file === file && cached.stamp === stamp) return cached.data
  let data = {}
  if (stamp) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed
    } catch {
      data = {}
    }
  }
  cached = { file, stamp, data }
  return data
}

function listOf(value) {
  return Array.isArray(value) ? value.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : []
}

function splitEnvList(value, sep = ':') {
  return String(value ?? '')
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean)
}

/** 工作区根。每次调用现取，测试才能把环境变量换掉。 */
export function workspace() {
  return (
    process.env.SYSTEM_CONTROL_WORKSPACE ||
    process.env.FOLDER_LOCK_WORKSPACE ||
    config().workspace ||
    join(homedir(), 'workspace')
  )
}

/** 插件自己的数据目录（keys / requests / audit / baseline 等都在这儿）。 */
export function dataDir() {
  return process.env.SYSTEM_CONTROL_HOME || config().dataDir || join(homedir(), '.dsh', 'system-control')
}

/** 权限表文件。 */
export function policyFile() {
  return (
    process.env.SYSTEM_CONTROL_POLICY ||
    process.env.FOLDER_LOCK_POLICY ||
    config().policyFile ||
    join(workspace(), '权限表.md')
  )
}

/** 权限表所在的二级标题（`## ` 后面的文字前缀）。 */
export function policyHeading() {
  return process.env.SYSTEM_CONTROL_POLICY_HEADING || config().policyTableHeading || '权限表'
}

/** 封存路径：命中且读开关关闭时，临时授权也不予放行。 */
export function sealedPaths() {
  if (process.env.SYSTEM_CONTROL_SEALED_PATHS) return splitEnvList(process.env.SYSTEM_CONTROL_SEALED_PATHS, ':')
  return listOf(config().sealedPaths)
}

/** 限额按哪个时区算「今天」。 */
export function timezone() {
  return process.env.SYSTEM_CONTROL_TIMEZONE || config().timezone || 'Asia/Shanghai'
}

/** dsh-go 插件目录：锁域扫描与基线默认扫这里。 */
export function pluginsDir() {
  return process.env.SYSTEM_CONTROL_PLUGINS_DIR || config().pluginsDir || join(homedir(), '.dsh', 'dsh-go', 'plugins')
}

/** 额外需要锁定的代码目录。 */
export function extraCodeDirs() {
  if (process.env.SYSTEM_CONTROL_EXTRA_CODE_DIRS) {
    return splitEnvList(process.env.SYSTEM_CONTROL_EXTRA_CODE_DIRS, ':')
  }
  return listOf(config().extraCodeDirs)
}

/** 基线要监视的插件子目录。 */
export function baselineWatchDirs() {
  const configured = listOf(config().baselineWatchDirs)
  return configured.length ? configured : ['lib']
}

/** 改权限表前的备份落点。 */
export function backupFile() {
  return process.env.SYSTEM_CONTROL_BACKUP_FILE || config().backupFile || '/tmp/system-control-backup.md'
}
