// 系统控制 · 钥匙
//
// 一句话：口令不落盘，落盘的是「用口令加密的私钥」；判定只用公钥验签。
//
// 为什么不用对称密钥：对称密钥存盘 = 谁读到文件谁能签 = 等于没锁。
// 非对称才行：AI 拿到 keys.json 也只能看到一段 AES-256-GCM 的密文，
// 没口令解不开私钥，就签不出令牌。
//
// 你的操作只有两件事：
//   1. 一辈子一次：设定口令（输两遍）→ 生成密钥对，私钥加密存盘
//   2. 每次改锁：点「准」→ 输一遍口令 → 私钥在内存里解出来签一条令牌 → 用完丢弃
//
// 口令明文显示（面板没有密码模式），缓解：输完即清空、绝不写日志、绝不进对话、绝不写盘。
//
// 忘了口令：私钥永久解不开 = 再也签不出令牌 = 只能走救援（卸插件 / 终端手改 / 重置钥匙库）。
// 这是设计，不是 bug。

import { readFileSync, writeFileSync, mkdirSync, statSync, renameSync, unlinkSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import {
  randomBytes,
  scryptSync,
  createCipheriv,
  createDecipheriv,
  generateKeyPairSync,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
  createHash,
} from 'node:crypto'

/** 口令最短几位。 */
export const MIN_PASS = 6
/** 连错几次锁住。 */
export const MAX_TRIES = 3
/** 锁多久（毫秒）。 */
export const LOCK_MS = 5 * 60 * 1000

/** scrypt 参数。N 越大越慢，2^15 在这台机器约 60–100ms，够用又不烦。 */
const KDF = { N: 32768, r: 8, p: 1, maxmem: 96 * 1024 * 1024, len: 32 }

// ───────── 路径（全部延迟取，测试才能用环境变量改） ─────────

import { dataDir } from './paths.js'
export { dataDir }

export function keysFile() {
  return process.env.SYSTEM_CONTROL_KEYS || join(dataDir(), 'keys.json')
}

// ───────── 规范化（签名的字节必须两端一模一样） ─────────

/**
 * 把对象变成确定的字符串：key 排序、去掉 undefined。
 * 签名和验签必须用同一份字节，否则换个字段顺序就验不过。
 */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v)).join(',')}]`
  if (value && typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

// ───────── 读状态 ─────────

let cache = { file: '', stamp: -1, data: null }

/** 读钥匙库；没有就返回 null。 */
export function loadKeys() {
  const file = keysFile()
  let stamp = -1
  try {
    stamp = statSync(file).mtimeMs
  } catch {
    cache = { file, stamp: -1, data: null }
    return null
  }
  if (cache.file === file && cache.stamp === stamp) return cache.data
  let data = null
  try {
    data = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    data = null // 坏了当没设：全拒，不放行
  }
  cache = { file, stamp, data }
  return data
}

function saveKeys(data) {
  const file = keysFile()
  mkdirSync(dirname(file), { recursive: true })
  const body = JSON.stringify(data, null, 2) + '\n'
  const tmp = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, body, { mode: 0o600 })
    renameSync(tmp, file)
  } catch {
    try {
      unlinkSync(tmp)
    } catch {
      /* 删不掉不影响 */
    }
    writeFileSync(file, body, { mode: 0o600 })
  }
  cache = { file, stamp: -1, data }
}

/**
 * 钥匙的三态。
 * ready  —— 有，能用
 * broken —— 文件在但解不出来（被改坏 / 权限没了 / 换成了目录）
 * broken 必须按「拒」处理，不能当成 none 放行。
 */
export function keyHealth() {
  try {
    statSync(keysFile())
  } catch {
    return 'none'
  }
  const k = loadKeys()
  if (!k?.publicKey || !k?.privateKeyEnc) return 'broken'
  return 'ready'
}

export function isReady() {
  const k = loadKeys()
  return Boolean(k?.publicKey && k?.privateKeyEnc)
}

/** 公钥指纹（给面板显示，认得出是哪把钥匙）。 */
export function fingerprintOf(k = loadKeys()) {
  if (!k?.publicKey) return ''
  return createHash('sha256').update(Buffer.from(k.publicKey, 'base64')).digest('hex').slice(0, 12)
}

/** 给面板看的状态。 */
export function keyState(now = Date.now()) {
  const k = loadKeys()
  if (!k?.publicKey || !k?.privateKeyEnc) {
    return { ready: false, wrongTries: 0, lockedFor: 0, fp: '', createdAt: '' }
  }
  const lockedUntil = Number(k.lockedUntil ?? 0)
  return {
    ready: true,
    wrongTries: Number(k.wrongTries ?? 0),
    lockedFor: lockedUntil > now ? Math.ceil((lockedUntil - now) / 1000) : 0,
    fp: fingerprintOf(k),
    createdAt: String(k.createdAt ?? ''),
  }
}

// ───────── 加密 / 解密私钥 ─────────

function deriveKey(pass, salt) {
  return scryptSync(Buffer.from(String(pass), 'utf8'), salt, KDF.len, {
    N: KDF.N,
    r: KDF.r,
    p: KDF.p,
    maxmem: KDF.maxmem,
  })
}

function encryptPrivate(der, pass) {
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = deriveKey(pass, salt)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(der), cipher.final()])
  return {
    kdf: { algo: 'scrypt', N: KDF.N, r: KDF.r, p: KDF.p, salt: salt.toString('base64') },
    cipher: { algo: 'aes-256-gcm', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64') },
    privateKeyEnc: body.toString('base64'),
  }
}

function decryptPrivate(k, pass) {
  const salt = Buffer.from(k.kdf.salt, 'base64')
  const key = deriveKey(pass, salt)
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(k.cipher.iv, 'base64'))
  decipher.setAuthTag(Buffer.from(k.cipher.tag, 'base64'))
  const der = Buffer.concat([decipher.update(Buffer.from(k.privateKeyEnc, 'base64')), decipher.final()])
  return createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
}

// ───────── 设定 / 解 / 签 / 验 ─────────

/**
 * 设定口令（第一次）。已经设过就要求先 oldPass 才能换。
 * @returns {{fp: string}}
 */
export function initKeys(pass, again, oldPass) {
  const p1 = String(pass ?? '')
  if (p1.length < MIN_PASS) throw new Error(`口令至少 ${MIN_PASS} 位`)
  if (p1 !== String(again ?? '')) throw new Error('两遍口令不一样')

  if (isReady()) {
    if (!oldPass) throw new Error('钥匙已经设过了，换口令要先输旧口令')
    unlock(oldPass) // 旧口令不对会抛
  } else {
    // 钥匙库不在了，但别的痕迹还在 → 说明本来设过。这时候允许重设，
    // 等于「把 keys.json 删掉就能换一把自己知道的口令」，签名层整个作废。
    const dir = dataDir()
    const traces = ['baseline.json', 'sealed.json', 'requests.json'].filter((f) => existsSync(join(dir, f)))
    if (traces.length) {
      throw new Error(
        `钥匙库不见了，但 ${traces.join('、')} 还在——说明本来设过口令。` +
          `要重设请先在终端里手工删掉这些文件（AI 的工具调用走不到这条路）。`,
      )
    }
  }

  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const der = privateKey.export({ type: 'pkcs8', format: 'der' })
  const pub = publicKey.export({ type: 'spki', format: 'der' })
  const box = encryptPrivate(der, p1)

  const data = {
    v: 1,
    createdAt: new Date().toISOString(),
    algo: 'ed25519',
    publicKey: pub.toString('base64'),
    ...box,
    wrongTries: 0,
    lockedUntil: 0,
  }
  saveKeys(data)
  // 换钥匙 = 旧令牌全废：把密封令牌清掉（旧的签不出来了，留着也验不过，干脆清）
  try {
    writeFileSync(join(dataDir(), 'sealed.json'), JSON.stringify({ tokens: [] }, null, 2) + '\n')
  } catch {
    /* 清不掉不影响：旧令牌验签本来就过不了 */
  }
  return { fp: fingerprintOf(data) }
}

/**
 * 用口令解出私钥（只在内存里）。
 * 连错 MAX_TRIES 次锁 LOCK_MS。成功把计数清零。
 * @returns {import('node:crypto').KeyObject}
 */
export function unlock(pass) {
  const k = loadKeys()
  if (!k?.privateKeyEnc) throw new Error('还没设口令')
  const now = Date.now()
  if (Number(k.lockedUntil ?? 0) > now) {
    const left = Math.ceil((Number(k.lockedUntil) - now) / 1000)
    throw new Error(`口令锁了，${left} 秒后再试`)
  }
  let priv
  try {
    priv = decryptPrivate(k, String(pass ?? ''))
  } catch {
    const tries = Number(k.wrongTries ?? 0) + 1
    const next = { ...k, wrongTries: tries, lockedUntil: tries >= MAX_TRIES ? now + LOCK_MS : 0 }
    if (tries >= MAX_TRIES) next.wrongTries = 0
    saveKeys(next)
    if (tries >= MAX_TRIES) throw new Error(`口令错了 ${MAX_TRIES} 次，锁 5 分钟`)
    throw new Error(`口令不对，还能试 ${MAX_TRIES - tries} 次`)
  }
  if (Number(k.wrongTries ?? 0) !== 0) saveKeys({ ...k, wrongTries: 0, lockedUntil: 0 })
  return priv
}

/** 口令对不对（不抛，只回真假）。 */
export function checkPass(pass) {
  try {
    unlock(pass)
    return true
  } catch {
    return false
  }
}

/**
 * 用口令签一份载荷。
 * @returns {string} base64 签名
 */
export function signWith(pass, payload) {
  const priv = unlock(pass)
  return sign(null, Buffer.from(canonical(payload), 'utf8'), priv).toString('base64')
}

/** 用公钥验签。钥匙没设 / 签名坏了一律 false。 */
export function verifyWith(payload, sig) {
  const k = loadKeys()
  if (!k?.publicKey || typeof sig !== 'string' || !sig) return false
  try {
    const pub = createPublicKey({ key: Buffer.from(k.publicKey, 'base64'), format: 'der', type: 'spki' })
    return verify(null, Buffer.from(canonical(payload), 'utf8'), pub, Buffer.from(sig, 'base64'))
  } catch {
    return false
  }
}

// ───────── 命令行：只在真终端里跑 ─────────
// App 那边表单万一不认输入框，就用这条：自己在终端里敲，口令不进任何日志、不进对话。
// 必须是真的 TTY 才干活 —— `echo 'x\nx' | node lib/keys.js init` 这种管道会被拒，
// 否则 AI 也能用它给自己设一把口令。
async function runCli() {
  const [cmd] = process.argv.slice(2)
  if (cmd === 'state') {
    console.log(JSON.stringify(keyState(), null, 2))
    return
  }
  if (cmd !== 'init' && cmd !== 'reset') {
    console.log('用法：node lib/keys.js state | init | reset（都要在真终端里敲）')
    process.exitCode = 2
    return
  }
  if (!process.stdin.isTTY) {
    console.error('这条只能在真终端里手敲，管道/脚本会被拒（防止 AI 自己设口令）。')
    process.exitCode = 1
    return
  }
  const { createInterface } = await import('node:readline/promises')
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  let a = ''
  let b = ''
  try {
    a = await rl.question('口令（至少 6 位，字母数字中文都行）：')
    b = await rl.question('再输一遍：')
  } finally {
    rl.close()
  }
  if (cmd === 'reset') {
    // reset = 明确放弃旧钥匙（也就会丢掉已签发的令牌和基线）
    for (const f of ['sealed.json', 'baseline.json']) {
      try {
        unlinkSync(join(dataDir(), f))
      } catch {
        /* 本来就没有 */
      }
    }
  }
  const out = initKeys(a, b, process.env.SYSTEM_CONTROL_OLD_PASS)
  console.log(`设好了，指纹 ${out.fp}`)
  // 顺手记一份基线，省得还要再跑一次。
  // 注意：这里必须用动态导入，并且不要在模块顶层 await 它。baseline.js 会
  // 静态导入本模块；如果本模块还在顶层 await，就会和 baseline.js 互相等待，
  // Node 会报 unsettled top-level await，钥匙设好了但基线没记下。
  try {
    const { saveBaseline } = await import('./baseline.js')
    const made = saveBaseline(a)
    console.log(`基线也记下了（${made.files} 个文件）`)
  } catch (error) {
    console.log(`基线没记成：${error?.message ?? error}（等下单独跑 node lib/baseline.js save）`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((error) => {
    console.error(String(error?.message ?? error))
    process.exitCode = 1
  })
}
