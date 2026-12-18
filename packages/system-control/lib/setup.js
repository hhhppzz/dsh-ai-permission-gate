// 系统控制 · 首次设置向导
//
// 一条命令把「配置、权限表、口令、基线」串起来：
//   node packages/system-control/lib/setup.js
//
// 口令仍然由 keys.js 在真终端里问，设置向导不接收、不保存口令。

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline/promises'
import { execFileSync, spawnSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const KEYS = join(HERE, 'keys.js')

/** 把 `~` 开头的路径展开成用户主目录。 */
export function expandHome(input) {
  const value = String(input ?? '').trim()
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

/** 初始权限表能安全写进 Markdown 表格的顶层名字。 */
export function safeTopLevelName(name) {
  const value = String(name ?? '')
  if (!value || value !== value.trim()) return false
  if (value.startsWith('.')) return false
  if (/[\r\n|\\]/.test(value)) return false
  return true
}

/** 从工作区顶层项里挑出初始只读行；隐藏项、权限表自身和兜底保留字不自动放行。 */
export function initialReadEntries(items, policyFileName = '权限表.md') {
  return items
    .filter((item) => ['file', 'directory'].includes(item.kind))
    .map((item) => item.name)
    .filter((name) => safeTopLevelName(name))
    .filter((name) => name !== policyFileName && name !== '兜底' && name !== '（兜底）' && name !== '*')
    .sort((a, b) => a.localeCompare(b))
    .map((name) => `${name}${items.find((item) => item.name === name)?.kind === 'directory' ? '/' : ''}`)
}

/** 一份可直接跑的初始权限表；只读顶层普通项，兜底全关。 */
export function initialPolicyText(heading = '权限表', entries = []) {
  const rows = entries.map((name) => `| ${name} | 工作 | √ | × | × | × |`)
  rows.push('| 兜底 | 工作 | × | × | × | × |')
  return [
    '# 系统控制权限表',
    '',
    `## ${heading}`,
    '',
    '| 路径 | 性质 | 读 | 写 | 建 | 删 |',
    '|---|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n')
}

function readExistingConfig(file) {
  if (!existsSync(file)) return {}
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`现有配置文件解析失败，未改动：${file}（${error?.message ?? error}）`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`现有配置文件不是对象，未改动：${file}`)
  }
  return parsed
}

function configFileOf() {
  return resolve(process.env.SYSTEM_CONTROL_CONFIG || join(homedir(), '.dsh', 'system-control', 'config.json'))
}

function defaultDataDir() {
  return resolve(process.env.SYSTEM_CONTROL_HOME || join(homedir(), '.dsh', 'system-control'))
}

function defaultPluginsDir() {
  return resolve(join(homedir(), '.dsh', 'dsh-go', 'plugins'))
}

function timezoneOf() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
  } catch {
    return 'Asia/Shanghai'
  }
}

function buildConfig(existing, workspace, policyFile) {
  return {
    ...existing,
    workspace,
    policyFile,
    policyTableHeading: existing.policyTableHeading || '权限表',
    dataDir: existing.dataDir || defaultDataDir(),
    pluginsDir: existing.pluginsDir || defaultPluginsDir(),
    extraCodeDirs: Array.isArray(existing.extraCodeDirs) ? existing.extraCodeDirs : [],
    sealedPaths: Array.isArray(existing.sealedPaths) ? existing.sealedPaths : [],
    timezone: existing.timezone || timezoneOf(),
    baselineWatchDirs: Array.isArray(existing.baselineWatchDirs) ? existing.baselineWatchDirs : ['lib'],
    backupFile: existing.backupFile || '/tmp/system-control-backup.md',
  }
}

async function ask(rl, text, fallback = '') {
  const label = fallback ? `${text} [${fallback}]: ` : `${text}: `
  const answer = (await rl.question(label)).trim()
  return answer || fallback
}

async function main() {
  if (!process.stdin.isTTY) {
    throw new Error('这条只能在真终端里手敲；管道或脚本不运行（口令仍由 keys.js 设置）。')
  }

  const configFile = configFileOf()
  const existing = readExistingConfig(configFile)
  const rl = createInterface({ input: process.stdin, output: process.stdout })

  try {
    console.log('系统控制 · 首次设置')
    console.log(`配置文件：${configFile}\n`)

    const workspace = resolve(expandHome(await ask(rl, '工作区目录', existing.workspace || process.cwd())))
    if (!existsSync(workspace) || !statSync(workspace).isDirectory()) {
      throw new Error(`工作区目录不存在：${workspace}`)
    }

    const sameWorkspace = existing.workspace && resolve(existing.workspace) === workspace
    const policyDefault = sameWorkspace && existing.policyFile ? existing.policyFile : join(workspace, '权限表.md')
    const policyFile = resolve(expandHome(await ask(rl, '权限表文件', policyDefault)))
    const policyExists = existsSync(policyFile)

    const config = buildConfig(existing, workspace, policyFile)
    console.log('\n将写入：')
    console.log(`  配置：${configFile}`)
    console.log(`  工作区：${workspace}`)
    console.log(`  权限表：${policyFile}${policyExists ? '（已存在，保留）' : '（新建）'}`)
    console.log(`  数据目录：${config.dataDir}`)
    console.log(`  插件目录：${config.pluginsDir}`)
    console.log('  模式：默认影子模式')
    console.log('\n权限表只会在缺失时新建：顶层普通文件/目录给只读，隐藏项和兜底全关。')

    const yes = (await ask(rl, '\n继续写入配置？', 'Y')).toLowerCase()
    if (!['y', 'yes', '是'].includes(yes)) {
      console.log('已取消，没有改动。')
      return
    }
    rl.close()

    mkdirSync(dirname(configFile), { recursive: true })
    writeFileSync(configFile, JSON.stringify(config, null, 2) + '\n')

    if (!policyExists) {
      const entries = readdirSync(workspace, { withFileTypes: true }).map((entry) => ({
        name: entry.name,
        kind: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other',
      }))
      const rows = initialReadEntries(entries, basename(policyFile))
      mkdirSync(dirname(policyFile), { recursive: true })
      writeFileSync(policyFile, initialPolicyText(config.policyTableHeading, rows))
      console.log(`权限表已生成：${policyFile}（${rows.length} 条只读规则 + 兜底）`)
    }

    const env = { ...process.env, SYSTEM_CONTROL_CONFIG: configFile }
    const state = JSON.parse(execFileSync(process.execPath, [KEYS, 'state'], { env, encoding: 'utf8' }))
    if (state.ready) {
      console.log(`\n口令已经设过，指纹 ${state.fp}；跳过钥匙初始化。`)
    } else {
      console.log('\n接下来由 keys.js 在终端里问口令；口令不进向导，也不写盘。')
      const result = spawnSync(process.execPath, [KEYS, 'init'], { env, stdio: 'inherit' })
      if (result.status !== 0) {
        console.error('\n钥匙初始化未完成。修好后重新运行本向导即可，已有配置和权限表会保留。')
        process.exitCode = 1
        return
      }
    }

    console.log('\n初始化完成。重启或重载 dsh-go 后，打开「系统控制」面板。')
    console.log('默认是影子模式：先只记账，确认没有问题后再切真拦。')
  } finally {
    rl.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(String(error?.message ?? error))
    process.exitCode = 1
  })
}
