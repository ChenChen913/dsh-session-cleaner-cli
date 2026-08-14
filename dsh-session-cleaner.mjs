#!/usr/bin/env node
/**
 * dsh-session-cleaner — DeepSeek Harness 会话清理工具（独立脚本，零依赖）
 *
 * 解决的问题：DSH 的会话持久化是纯追加式设计，GUI 里只有"归档"（仅隐藏），
 * 没有任何删除入口。本工具在工作区账目（storages/workspace.json）与会话
 * 日志目录（sessions/<scope>/<id>）两层上同步删除会话。
 *
 * 安全设计：
 *  - 检测到 DSH Web 服务正在运行（127.0.0.1:3080 或 dsh.pid 进程存活）时拒绝删除
 *  - 默认把会话目录移入 ~/.dsh/trash/<时间戳>/，可用 restore 找回；--purge 直接抹除
 *  - 写 workspace.json / session_projcache.json 前先在 storages/backups/ 备份
 *  - 同一 DSH_HOME 上的修改操作互斥（.dsh-session-cleaner.lock），防并发互踩账目
 *  - 账目里"幽灵"条目（目录已丢失的 id）可单独 prune-ghosts 清理
 *
 * 跨平台：Windows / macOS / Linux 均可运行（Node.js ≥ 18），无任何原生依赖；
 * 服务存活检测 = 端口探测 + 进程 0 信号探测，不依赖平台命令。
 *
 * 仓库：https://github.com/ChenChen913/dsh-session-cleaner-cli
 *
 * 用法：
 *   node dsh-session-cleaner.mjs                      交互式：选工作区 → 勾选会话删除
 *   node dsh-session-cleaner.mjs list                 列出全部工作区与会话
 *   node dsh-session-cleaner.mjs delete <id> [id...]  直接删除（仍要输入 DELETE 确认）
 *   node dsh-session-cleaner.mjs restore <批次>        恢复某次删除（trash list 查批次）
 *   node dsh-session-cleaner.mjs trash list|empty      查看/清空回收站
 *   node dsh-session-cleaner.mjs prune-ghosts          清理账目中数据已缺失的幽灵 id
 *   通用参数：--home <DSH_HOME>  --pid-file <路径>  --yes  --dry-run  --purge  --force
 *
 * 推荐在 Windows Terminal / 支持 UTF-8 的终端里运行。
 */

import { promises as fs, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'
import { createInterface } from 'node:readline'

const GUI_PORT = 3080
const TRASH_CONFIRM = 'DELETE'

// ---------------------------------------------------------------- 基础工具

/** 打印错误并退出。 */
function fail(message) {
  console.error(`[错误] ${message}`)
  process.exit(1)
}

/** 控制台宽度对齐：CJK 字符按 2 列计算后 pad。 */
function pad(s, width) {
  const len = [...String(s)].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2e80 ? 2 : 1), 0)
  return String(s) + ' '.repeat(Math.max(0, width - len))
}

function truncate(s, width) {
  let out = ''
  let len = 0
  for (const ch of String(s)) {
    const w = ch.charCodeAt(0) > 0x2e80 ? 2 : 1
    if (len + w > width) { out += '…'; break }
    out += ch
    len += w
  }
  return out
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let v = bytes
  let i = -1
  do { v /= 1024; i++ } while (v >= 1024 && i < units.length - 1)
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`
}

function formatTime(ms) {
  if (!ms) return '-'
  const d = new Date(ms)
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

async function readJson(path) {
  try {
    const text = await fs.readFile(path, 'utf8')
    return JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw new Error(`读取 ${path} 失败: ${error.message}`)
  }
}

/** 原子写：先写临时文件再改名，避免写一半损坏账目。 */
async function writeJsonAtomic(path, value) {
  const tmp = `${path}.tmp-${process.pid}`
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await fs.rename(tmp, path)
}

// 常驻 readline 接口 + 行队列：line 监听器始终挂着，任何时刻到达的行要么
// 立即答应当前提问，要么进队列等下一次提问——管道输入（一次性灌入全部行）
// 和真实终端逐行输入都正确。
let sharedRl
const pendingLines = []
let pendingWaiter = null

function ensureRl() {
  if (sharedRl !== undefined) return
  sharedRl = createInterface({ input: process.stdin, output: process.stdout })
  sharedRl.on('line', line => {
    if (pendingWaiter !== null) {
      const waiter = pendingWaiter
      pendingWaiter = null
      waiter(line)
    } else {
      pendingLines.push(line)
    }
  })
  sharedRl.on('close', () => {
    if (pendingWaiter !== null) {
      const waiter = pendingWaiter
      pendingWaiter = null
      waiter('')
    }
  })
}

function ask(question) {
  ensureRl()
  process.stdout.write(question)
  return new Promise(resolve => {
    if (pendingLines.length > 0) {
      resolve(pendingLines.shift().trim())
      return
    }
    pendingWaiter = resolve
  })
}

// ---------------------------------------------------------------- 参数解析

function parseArgs(argv) {
  const args = { _: [], home: undefined, pidFile: undefined, yes: false, dryRun: false, purge: false, force: false, workspace: undefined }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--home') args.home = argv[++i]
    else if (a === '--pid-file') args.pidFile = argv[++i]
    else if (a === '--yes' || a === '-y') args.yes = true
    else if (a === '--dry-run') args.dryRun = true
    else if (a === '--purge') args.purge = true
    else if (a === '--force') args.force = true
    else if (a === '--workspace' || a === '-w') args.workspace = argv[++i]
    else args._.push(a)
  }
  return args
}

function resolveHome(args) {
  const raw = args.home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return resolve(raw)
}

// ---------------------------------------------------------------- 运行状态检测

/** 127.0.0.1:3080 是否在监听（DSH Web GUI 存活的主要信号）。 */
function portListening(port, host = '127.0.0.1') {
  return new Promise(resolve => {
    const socket = net.connect({ port, host })
    socket.setTimeout(700)
    socket.on('connect', () => { socket.destroy(); resolve(true) })
    socket.on('timeout', () => { socket.destroy(); resolve(false) })
    socket.on('error', () => resolve(false))
  })
}

/**
 * 跨平台进程存活检测：向 pid 发 0 信号（只探测，不终止进程）。
 * ESRCH 表示进程不存在；EPERM 表示存在但无权限（同样视为存活）。
 */
function pidAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** 尽力找到 dsh.pid：当前目录、同级 deepseek-harness、家目录等常见位置 + 用户显式指定的路径。 */
function candidatePidFiles(extraPidFile) {
  const home = homedir()
  const files = [
    join(process.cwd(), 'dsh.pid'),
    join(process.cwd(), 'deepseek-harness', 'dsh.pid'),
    join(home, 'deepseek-harness', 'dsh.pid'),
    join(home, 'Desktop', 'deepseek-harness', 'dsh.pid'),
  ]
  if (extraPidFile !== undefined) files.unshift(resolve(extraPidFile))
  return [...new Set(files)]
}

async function serverRunning(pidFile) {
  const reasons = []
  if (await portListening(GUI_PORT)) reasons.push(`端口 ${GUI_PORT} 有服务在监听（Web GUI 正在运行）`)
  for (const file of candidatePidFiles(pidFile)) {
    if (!existsSync(file)) continue
    const pid = (await fs.readFile(file, 'utf8')).trim()
    if (pid && pidAlive(pid)) reasons.push(`dsh.pid 指向的进程 ${pid} 仍然存活 (${file})`)
  }
  return reasons
}

/** DSH_HOME 有效性守卫：修改类操作前确认它长得像一个真实的 DSH 数据目录。 */
function assertLooksLikeDshHome(home) {
  if (existsSync(join(home, 'sessions')) || existsSync(join(home, 'storages'))) return
  fail(`"${home}" 不像是有效的 DSH_HOME（既没有 sessions/ 也没有 storages/）。\n`
    + '  请用 --home 指定正确的数据目录，或检查 DSH_HOME 环境变量。')
}

// ---------------------------------------------------------------- 互斥锁

const LOCK_NAME = '.dsh-session-cleaner.lock'

/**
 * 修改类操作互斥：防止两个 cleaner 实例同时改写 workspace.json 互相覆盖。
 * 锁文件记录持有者 pid；持有者退出后锁成为陈旧锁（死 pid），下次运行自动接管。
 */
async function acquireLock(home) {
  const lockPath = join(home, LOCK_NAME)
  let existing
  try {
    existing = JSON.parse(await fs.readFile(lockPath, 'utf8'))
  } catch {
    existing = undefined // 不存在或损坏都视为无锁，覆盖即可
  }
  if (existing !== undefined && pidAlive(existing.pid)) {
    fail(`检测到另一个 dsh-session-cleaner 进程（pid ${existing.pid}）正在修改同一 DSH_HOME，已停止。\n`
      + `  若确认没有其他进程在运行，删除 ${lockPath} 后重试。`)
  }
  await fs.writeFile(lockPath, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`, 'utf8')
  return async function releaseLock() {
    try {
      const current = JSON.parse(await fs.readFile(lockPath, 'utf8'))
      if (current.pid === process.pid) await fs.rm(lockPath, { force: true })
    } catch {
      // 锁已被其他进程接管或已删除
    }
  }
}

// ---------------------------------------------------------------- 扫描与账目

/** 递归统计目录体积与最新修改时间。 */
async function dirStats(dir) {
  let size = 0
  let mtimeMs = 0
  const walk = async path => {
    for (const entry of await fs.readdir(path, { withFileTypes: true })) {
      const full = join(path, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) {
        const st = await fs.stat(full)
        size += st.size
        mtimeMs = Math.max(mtimeMs, st.mtimeMs)
      }
    }
  }
  await walk(dir)
  return { size, mtimeMs }
}

/** 扫描 sessions/<scope>/<id> 全部会话目录。返回 Map<id, 会话信息>。 */
async function scanSessionDirs(home) {
  const root = join(home, 'sessions')
  const map = new Map()
  let scopes
  try {
    scopes = await fs.readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return map
    throw new Error(`无法读取 ${root}: ${error.message}`)
  }
  for (const scope of scopes) {
    if (!scope.isDirectory()) continue
    const scopeDir = join(root, scope.name)
    for (const entry of await fs.readdir(scopeDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = join(scopeDir, entry.name)
      let stats
      try {
        stats = await dirStats(dir)
      } catch (error) {
        // 单个会话目录不可读不应拖垮整个列表：标记后继续扫描其余会话。
        stats = { size: 0, mtimeMs: 0, error: String(error?.message ?? error) }
      }
      map.set(entry.name, { id: entry.name, scope: scope.name, scopeDir, dir, ...stats })
    }
  }
  return map
}

/** 从投影缓存取会话标题；没有则返回 null。 */
function titleOf(cache, id) {
  const value = cache?.tables?.sessions?.[id]?.rows?.title?.val
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** 汇总当前视图：工作区（含幽灵标记）、未分组会话、回收站概览。 */
async function buildView(home) {
  const dirs = await scanSessionDirs(home)
  const ws = await readJson(join(home, 'storages', 'workspace.json'))
  const cache = await readJson(join(home, 'storages', 'session_projcache.json'))
  const archived = new Set(ws?.global?.archivedSessionIds ?? [])
  const table = ws?.tables?.workspaces ?? {}
  const accounted = new Set()
  const workspaces = []
  for (const wsId of ws?.global?.workspaceIds ?? Object.keys(table)) {
    const record = table[wsId]
    if (record === undefined) continue
    const sessions = (record.sessionIds ?? []).map(id => {
      accounted.add(id)
      const d = dirs.get(id)
      return {
        id,
        title: titleOf(cache, id) ?? '（无标题）',
        size: d?.size ?? 0,
        mtimeMs: d?.mtimeMs ?? 0,
        archived: archived.has(id),
        ghost: d === undefined,
        unreadable: d?.error !== undefined,
      }
    })
    workspaces.push({ id: wsId, title: record.title ?? basenamePath(record.path), path: record.path, sessions })
  }
  const ungrouped = [...dirs.entries()]
    .filter(([id]) => !accounted.has(id))
    .map(([id, d]) => ({
      id,
      title: titleOf(cache, id) ?? '（无标题）',
      size: d.size,
      mtimeMs: d.mtimeMs,
      archived: archived.has(id),
      ghost: false,
      scope: d.scope,
      unreadable: d.error !== undefined,
    }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  const trash = await trashSummary(home)
  return { workspaces, ungrouped, archived, dirs, trash }
}

function basenamePath(path) {
  return String(path).split(/[\\/]/).filter(Boolean).pop() ?? String(path)
}

/** 会话在账目中属于哪个工作区（用于幽灵 id 的定位与展示）。 */
function workspaceOf(ws, id) {
  for (const record of Object.values(ws?.tables?.workspaces ?? {})) {
    if (record.sessionIds?.includes(id)) return record
  }
  return undefined
}

// ---------------------------------------------------------------- 展示

function printSessionRow(index, s, showArchived = true) {
  const flags = [
    showArchived && s.archived ? '已归档' : '',
    s.ghost ? '幽灵' : '',
    s.unreadable ? '不可读' : '',
  ].filter(Boolean).join('/')
  const marker = index === undefined ? '   ' : pad(String(index), 3)
  console.log(
    ` ${marker}  ${pad(truncate(s.title, 44), 44)} ${pad(formatSize(s.size), 10)} ${pad(formatTime(s.mtimeMs), 17)}  ${flags}`,
  )
}

async function printView(view, home, workspaceFilter) {
  console.log(`\nDSH_HOME: ${home}\n`)
  if (workspaceFilter !== undefined) {
    const ws = view.workspaces.find(w => w.title === workspaceFilter || w.path === workspaceFilter)
    if (ws === undefined) fail(`没有标题或路径匹配 "${workspaceFilter}" 的工作区`)
    printOneWorkspace(ws)
    return
  }
  for (const ws of view.workspaces) printOneWorkspace(ws)
  if (view.ungrouped.length > 0) {
    console.log(`\n【未分组会话】(不在任何工作区账目中，常见于子代理会话) — ${view.ungrouped.length} 个`)
    for (const s of view.ungrouped) printSessionRow(undefined, s)
  }
  printTrash(view.trash)
}

function printOneWorkspace(ws) {
  const total = ws.sessions.reduce((n, s) => n + s.size, 0)
  console.log(`\n【${ws.title}】 ${ws.path}`)
  console.log(`  共 ${ws.sessions.length} 个会话，合计 ${formatSize(total)}\n`)
  for (const s of ws.sessions) printSessionRow(undefined, s)
}

async function trashSummary(home) {
  const root = join(home, 'trash')
  const batches = []
  let entries
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return { batches }
    throw error
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const batchDir = join(root, entry.name)
    const manifest = await readJson(join(batchDir, 'manifest.json'))
    const items = manifest?.items ?? []
    const { size } = await dirStats(batchDir).catch(() => ({ size: 0 }))
    // manifest 缺失 = 上次运行中断留下的不完整批次：数据可能真实存在，
    // 不自动删除，标记后由用户显式 trash empty 处理。
    batches.push({ ts: entry.name, count: items.length, size, manifest, incomplete: manifest === undefined })
  }
  batches.sort((a, b) => b.ts.localeCompare(a.ts))
  return { batches }
}

function printTrash(trash) {
  if (trash.batches.length === 0) return
  const count = trash.batches.reduce((n, b) => n + b.count, 0)
  const size = trash.batches.reduce((n, b) => n + b.size, 0)
  console.log(`\n【回收站】 ${count} 个会话，合计 ${formatSize(size)}`)
  for (const b of trash.batches) {
    const mark = b.incomplete ? '（不完整批次，trash list 查看）' : ''
    console.log(`  批次 ${b.ts} — ${b.count} 个${mark}`)
  }
}

// ---------------------------------------------------------------- 删除核心

/** 备份两份账目文件到 storages/backups/<时间戳>/。 */
async function backupRegistry(home) {
  const storages = join(home, 'storages')
  const backups = join(storages, 'backups', new Date().toISOString().replace(/[:.]/g, '-'))
  for (const name of ['workspace.json', 'session_projcache.json']) {
    const src = join(storages, name)
    if (existsSync(src)) {
      await fs.mkdir(backups, { recursive: true })
      await fs.copyFile(src, join(backups, name))
    }
  }
  return backups
}

/**
 * 删除一组会话：目录移入回收站（或 --purge 直接删除），并从 workspace.json
 * 的 sessionIds / archivedSessionIds 以及投影缓存中摘除。
 * @returns 每个 id 的处理结果。
 */
async function deleteSessions(home, ids, { purge, dryRun, force, yes, pidFile }) {
  const idSet = new Set(ids)
  if (idSet.size === 0) fail('没有指定要删除的会话 id')
  assertLooksLikeDshHome(home)

  if (!dryRun && !force) {
    const running = await serverRunning(pidFile)
    if (running.length > 0) {
      fail(
        `检测到 DeepSeek Harness 正在运行，此时删除会损坏运行中的服务状态。\n`
        + `  证据：${running.join('；')}\n`
        + `  请先关闭 GUI（Windows: 运行 stop-dsh.cmd；macOS/Linux: 停止 dsh web 进程），再执行删除，之后重新启动。\n`
        + `  （确认没有服务在运行时可用 --force 强制继续，风险自负）`,
      )
    }
  }

  const view = await buildView(home)
  const wsPath = join(home, 'storages', 'workspace.json')
  const cachePath = join(home, 'storages', 'session_projcache.json')
  const ws = await readJson(wsPath)
  const cache = await readJson(cachePath)

  const results = []
  for (const id of ids) {
    const d = view.dirs.get(id)
    const record = workspaceOf(ws, id)
    if (d === undefined && record === undefined) {
      results.push({ id, ok: false, note: '找不到该会话（数据目录和账目都没有）' })
      continue
    }
    results.push({ id, ok: true, dir: d, record, archived: view.archived.has(id), title: titleOf(cache, id) })
  }

  const planned = results.filter(r => r.ok)
  if (planned.length === 0) fail('没有可删除的会话')

  // 删除前预览
  console.log('\n将要删除以下会话：')
  for (const r of planned) {
    console.log(`  - ${r.id}  「${r.title ?? '（无标题）'}」 ${r.dir === undefined ? '(幽灵条目，仅清理账目)' : `(${formatSize(r.dir.size)})`}`)
  }

  if (!yes) {
    const answer = await ask(`\n共 ${planned.length} 个会话。输入 ${TRASH_CONFIRM} 确认执行，其他任意键取消：`)
    if (answer !== TRASH_CONFIRM) {
      console.log('已取消。')
      return
    }
  }
  if (dryRun) {
    console.log('\n[dry-run] 未做任何修改。')
    return
  }

  const release = await acquireLock(home)
  try {

  // 1) 会话目录 → 回收站 / 直接删除
  const ts = new Date().toISOString().replace(/[:.]/g, '-')
  const trashDir = join(home, 'trash', ts)
  const manifest = { createdAt: new Date().toISOString(), items: [] }
  let moved = 0
  for (const r of planned) {
    if (r.dir === undefined) continue
    const target = join(trashDir, r.id)
    if (purge) {
      await fs.rm(r.dir.dir, { recursive: true, force: true })
      r.disposed = 'purged'
    } else {
      await fs.mkdir(target, { recursive: true })
      for (const name of await fs.readdir(r.dir.dir)) {
        await fs.rename(join(r.dir.dir, name), join(target, name))
      }
      await fs.rm(r.dir.dir, { recursive: true, force: true })
      const rest = await fs.readdir(r.dir.scopeDir).catch(() => [])
      if (rest.length === 0) await fs.rm(r.dir.scopeDir, { recursive: true, force: true }).catch(() => {})
      r.disposed = 'trashed'
    }
    moved++
    manifest.items.push({
      id: r.id,
      scope: r.dir.scope,
      workspacePath: r.record?.path ?? null,
      archived: r.archived,
      title: r.title,
    })
  }

  // manifest 必须在账目写入之前落盘：即使账目写入失败，回收站里的数据也
  // 保持可恢复（restore 依赖 manifest 重建挂载关系）。
  if (!purge && moved > 0) {
    await fs.writeFile(join(trashDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  }

  // 2) 账目更新（有账目文件才写；纯幽灵时也要写）
  const needWsWrite = ws !== undefined && planned.some(r => r.record !== undefined || ws.global?.archivedSessionIds?.some(id => idSet.has(id)))
  const needCacheWrite = cache !== undefined && planned.some(r => cache.tables?.sessions?.[r.id] !== undefined)

  if (needWsWrite || needCacheWrite || moved > 0) {
    const backupDir = await backupRegistry(home).catch(error => {
      console.warn(`[警告] 备份失败（继续执行）: ${error.message}`)
      return undefined
    })
    if (backupDir !== undefined) console.log(`\n账目已备份到 ${backupDir}`)
  }

  if (needWsWrite) {
    let recordChanges = 0
    for (const record of Object.values(ws.tables.workspaces)) {
      if (record.sessionIds?.some(id => idSet.has(id))) {
        record.sessionIds = record.sessionIds.filter(id => !idSet.has(id))
        record.updatedAt = new Date().toISOString()
        recordChanges++
      }
    }
    if (ws.global?.archivedSessionIds?.length > 0) {
      ws.global.archivedSessionIds = ws.global.archivedSessionIds.filter(id => !idSet.has(id))
    }
    await writeJsonAtomic(wsPath, ws)
    console.log(`workspace.json 已更新（${recordChanges} 个工作区记录摘除会话 id）。`)
  }
  if (needCacheWrite) {
    for (const r of planned) delete cache.tables.sessions[r.id]
    await writeJsonAtomic(cachePath, cache)
    console.log('session_projcache.json 已更新（投影缓存条目已移除）。')
  }

  if (!purge && moved > 0) {
    console.log(`\n${moved} 个会话目录已移入回收站: ${trashDir}`)
    console.log(`如需找回: node dsh-session-cleaner.mjs restore ${ts}`)
    console.log('确认无误后可清空: node dsh-session-cleaner.mjs trash empty')
  } else if (purge && moved > 0) {
    console.log(`\n${moved} 个会话目录已彻底删除（--purge，不可恢复）。`)
  }
  for (const r of results.filter(x => !x.ok)) {
    console.warn(`[跳过] ${r.id}: ${r.note}`)
  }
  console.log('\n完成。重新启动 GUI（start-dsh.cmd）后侧边栏列表即为最新状态。')
  } finally {
    await release()
  }
}

// ---------------------------------------------------------------- 恢复 / 回收站 / 幽灵清理

async function restoreBatch(home, batchTs, onlyIds, { force = false, pidFile } = {}) {
  assertLooksLikeDshHome(home)
  if (!force) {
    const running = await serverRunning(pidFile)
    if (running.length > 0) {
      fail(`DeepSeek Harness 正在运行，恢复同样会破坏运行中状态。请先关闭 GUI（Windows: stop-dsh.cmd；macOS/Linux: 停止 dsh web 进程）。`)
    }
  }
  const release = await acquireLock(home)
  try {
  const batchDir = join(home, 'trash', batchTs)
  const manifest = await readJson(join(batchDir, 'manifest.json'))
  if (manifest === undefined) fail(`找不到回收站批次 ${batchTs}（manifest.json 不存在）`)
  const wanted = onlyIds === undefined ? manifest.items : manifest.items.filter(item => onlyIds.includes(item.id))
  if (wanted.length === 0) fail('该批次中没有要恢复的会话')

  const wsPath = join(home, 'storages', 'workspace.json')
  const cachePath = join(home, 'storages', 'session_projcache.json')
  const ws = await readJson(wsPath)

  let restored = 0
  for (const item of wanted) {
    const src = join(batchDir, item.id)
    const dst = join(home, 'sessions', item.scope, item.id)
    if (!existsSync(src)) {
      console.warn(`[跳过] ${item.id}: 回收站中已无该目录（可能已被清空）`)
      continue
    }
    await fs.mkdir(join(home, 'sessions', item.scope), { recursive: true })
    await fs.rename(src, dst)
    if (ws !== undefined) {
      const record = Object.values(ws.tables.workspaces).find(r => r.path === item.workspacePath)
      if (record !== undefined && !record.sessionIds.includes(item.id)) {
        record.sessionIds = [item.id, ...record.sessionIds]
        record.updatedAt = new Date().toISOString()
      }
      if (item.archived && ws.global !== undefined && !(ws.global.archivedSessionIds ?? []).includes(item.id)) {
        ws.global.archivedSessionIds = [...(ws.global.archivedSessionIds ?? []), item.id]
      }
    }
    restored++
  }
  if (ws !== undefined) {
    await backupRegistry(home)
    await writeJsonAtomic(wsPath, ws)
  }
  const remaining = manifest.items.filter(item => !wanted.some(w => w.id === item.id) && existsSync(join(batchDir, item.id)))
  if (remaining.length === 0) {
    await fs.rm(batchDir, { recursive: true, force: true })
  } else {
    await fs.writeFile(
      join(batchDir, 'manifest.json'),
      `${JSON.stringify({ ...manifest, items: remaining }, null, 2)}\n`,
      'utf8',
    )
  }
  console.log(`\n已恢复 ${restored} 个会话。重启 GUI 后即重新出现在侧边栏。`)
  } finally {
    await release()
  }
}

async function trashList(home) {
  const { batches } = await trashSummary(home)
  if (batches.length === 0) {
    console.log('回收站是空的。')
    return
  }
  for (const b of batches) {
    if (b.incomplete) {
      console.log(`\n批次 ${b.ts} — 不完整（manifest.json 缺失，可能是运行中断）`)
      console.log('  该批次无法用 restore 恢复；确认数据无用后可 trash empty 清空，')
      console.log('  或手动检查目录内容后再决定。')
      continue
    }
    console.log(`\n批次 ${b.ts} — ${b.count} 个会话，合计 ${formatSize(b.size)}`)
    for (const item of b.manifest?.items ?? []) {
      console.log(`  ${item.id}  「${item.title ?? '（无标题）'}」 ${item.archived ? '[原已归档]' : ''}`)
    }
    console.log(`  恢复: node dsh-session-cleaner.mjs restore ${b.ts}`)
  }
  console.log('\n清空: node dsh-session-cleaner.mjs trash empty')
}

async function trashEmpty(home, yes) {
  assertLooksLikeDshHome(home)
  const root = join(home, 'trash')
  if (!existsSync(root)) {
    console.log('回收站本来就是空的。')
    return
  }
  if (!yes) {
    const answer = await ask(`将彻底删除 ${root} 下所有内容（不可恢复）。输入 ${TRASH_CONFIRM} 确认：`)
    if (answer !== TRASH_CONFIRM) {
      console.log('已取消。')
      return
    }
  }
  const release = await acquireLock(home)
  try {
    await fs.rm(root, { recursive: true, force: true })
  } finally {
    await release()
  }
  console.log('回收站已清空。')
}

async function pruneGhosts(home, { yes, dryRun, force, pidFile }) {
  assertLooksLikeDshHome(home)
  if (!dryRun && !force) {
    const running = await serverRunning(pidFile)
    if (running.length > 0) fail(`DeepSeek Harness 正在运行，请先关闭 GUI 再清理幽灵条目（Windows: stop-dsh.cmd；macOS/Linux: 停止 dsh web 进程）。`)
  }
  const wsPath = join(home, 'storages', 'workspace.json')
  const ws = await readJson(wsPath)
  if (ws === undefined) {
    console.log('没有 workspace.json，无需清理。')
    return
  }
  const dirs = await scanSessionDirs(home)
  let recordChanges = 0
  let pruned = 0
  for (const record of Object.values(ws.tables.workspaces)) {
    const before = record.sessionIds?.length ?? 0
    record.sessionIds = (record.sessionIds ?? []).filter(id => dirs.has(id))
    const after = record.sessionIds.length
    if (before !== after) {
      pruned += before - after
      record.updatedAt = new Date().toISOString()
      recordChanges++
    }
  }
  const archiveBefore = ws.global?.archivedSessionIds?.length ?? 0
  if (archiveBefore > 0) {
    ws.global.archivedSessionIds = ws.global.archivedSessionIds.filter(id => dirs.has(id))
  }
  const archivePruned = archiveBefore - (ws.global?.archivedSessionIds?.length ?? 0)
  if (dryRun) {
    console.log(`[dry-run] 将摘除 ${pruned} 个账目幽灵 id、${archivePruned} 个归档集幽灵 id。`)
    return
  }
  if (pruned === 0 && archivePruned === 0) {
    console.log('账目很干净，没有幽灵条目。')
    return
  }
  if (!yes) {
    const answer = await ask(`将摘除 ${pruned} 个账目幽灵 id 和 ${archivePruned} 个归档集幽灵 id。输入 ${TRASH_CONFIRM} 确认：`)
    if (answer !== TRASH_CONFIRM) {
      console.log('已取消。')
      return
    }
  }
  const release = await acquireLock(home)
  try {
    await backupRegistry(home)
    await writeJsonAtomic(wsPath, ws)
  } finally {
    await release()
  }
  console.log(`已摘除 ${pruned} 个账目幽灵 id 和 ${archivePruned} 个归档集幽灵 id（${recordChanges} 个工作区记录被更新）。`)
}

// ---------------------------------------------------------------- 交互模式

/** 解析用户多选输入："1,3 5" / "1-4" / "all"。 */
function parseSelection(input, count) {
  const tokens = input.split(/[\s,，、]+/).filter(Boolean)
  const chosen = new Set()
  for (const token of tokens) {
    if (/^(all|a|\*)$/i.test(token)) {
      for (let i = 1; i <= count; i++) chosen.add(i)
      continue
    }
    const range = /^(\d+)-(\d+)$/.exec(token)
    if (range !== null) {
      const from = Number(range[1])
      const to = Number(range[2])
      if (from > to) return undefined
      for (let i = from; i <= to; i++) {
        if (i < 1 || i > count) return undefined
        chosen.add(i)
      }
      continue
    }
    if (!/^\d+$/.test(token)) return undefined
    const n = Number(token)
    if (n < 1 || n > count) return undefined
    chosen.add(n)
  }
  return chosen.size === 0 ? undefined : [...chosen].sort((a, b) => a - b)
}

async function interactive(home, args) {
  while (true) {
    const view = await buildView(home)
    console.log(`\nDSH_HOME: ${home}`)
    console.log('')
    view.workspaces.forEach((ws, i) => {
      const ghosts = ws.sessions.filter(s => s.ghost).length
      console.log(`  ${pad(String(i + 1), 3)} ${pad(truncate(ws.title, 30), 30)} ${pad(String(ws.sessions.length), 4)} 个会话${ghosts > 0 ? `（${ghosts} 个幽灵）` : ''}  ${ws.path}`)
    })
    console.log(`  ${pad('u', 3)} ${pad('未分组会话', 30)} ${pad(String(view.ungrouped.length), 4)} 个`)
    console.log(`  ${pad('t', 3)} ${pad('回收站', 30)} ${view.trash.batches.length > 0 ? `${view.trash.batches.length} 个批次` : '空'}`)
    console.log('  q   退出')
    const choice = (await ask('\n输入编号进入工作区（u/t/q）：')).toLowerCase()
    if (choice === 'q') {
      console.log('再见。')
      return
    }
    if (choice === 't') {
      await trashList(home)
      const act = await ask('\n输入要恢复的批次时间戳（回车跳过，输入 empty 清空）：')
      if (act === 'empty') await trashEmpty(home, args.yes)
      else if (act !== '') await restoreBatch(home, act, undefined, { force: args.force, pidFile: args.pidFile })
      continue
    }
    if (choice === 'u') {
      await interactiveSessions(home, view.ungrouped, undefined, args)
      continue
    }
    const index = Number(choice)
    if (!Number.isInteger(index) || index < 1 || index > view.workspaces.length) {
      console.log('无效选择。')
      continue
    }
    await interactiveSessions(home, view.workspaces[index - 1].sessions, view.workspaces[index - 1], args)
  }
}

async function interactiveSessions(home, sessions, workspace, args) {
  const heading = workspace === undefined ? '未分组会话' : `工作区【${workspace.title}】`
  console.log(`\n${heading} 共 ${sessions.length} 个会话\n`)
  sessions.forEach((s, i) => printSessionRow(i + 1, s))
  if (sessions.length === 0) {
    console.log('（空）')
    return
  }
  const input = await ask('\n输入要删除的编号（如 1,3 或 2-5 或 all；回车返回）：')
  if (input === '') return
  const chosen = parseSelection(input, sessions.length)
  if (chosen === undefined) {
    console.log('无效输入。')
    return
  }
  const ids = chosen.map(i => sessions[i - 1].id)
  await deleteSessions(home, ids, { purge: args.purge, dryRun: args.dryRun, force: args.force, yes: args.yes, pidFile: args.pidFile })
}

// ---------------------------------------------------------------- 主入口

const HELP = `dsh-session-cleaner — DeepSeek Harness 会话删除工具

用法：
  node dsh-session-cleaner.mjs                      交互式：选工作区 → 勾选会话删除
  node dsh-session-cleaner.mjs list                列出全部工作区与会话
  node dsh-session-cleaner.mjs list -w <标题>       只看某个工作区
  node dsh-session-cleaner.mjs delete <id> [...]    删除指定会话（仍需确认；--yes 跳过确认）
  node dsh-session-cleaner.mjs restore <批次ts>     恢复某次删除（批次见 trash list）
  node dsh-session-cleaner.mjs trash list          查看回收站
  node dsh-session-cleaner.mjs trash empty         清空回收站
  node dsh-session-cleaner.mjs prune-ghosts        摘除账目中数据已缺失的幽灵 id

通用参数：
  --home <目录>     DSH_HOME 位置（默认 $env:DSH_HOME 或 ~/.dsh）
  --pid-file <路径> 额外指定 dsh.pid 位置（服务存活检测用，跨平台）
  --dry-run       只预览，不做任何修改
  --purge         删除时直接抹除数据（不入回收站）
  --yes           跳过所有确认（危险，谨慎使用）
  --force         跳过"服务正在运行"检测（危险，仅在确认 GUI 已关闭时使用）

跨平台（Windows / macOS / Linux）：
  注意：删除前请先关闭 GUI——Windows 运行 stop-dsh.cmd；
  macOS / Linux 在运行 \`dsh web\` 的终端按 Ctrl+C，或 kill 对应进程。
  项目主页：https://github.com/ChenChen913/dsh-session-cleaner-cli`

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const home = resolveHome(args)

  if (args._.length === 0) {
    await interactive(home, args)
    return
  }
  const [command, ...rest] = args._

  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(HELP)
    return
  }

  switch (command) {
    case 'list': {
      const view = await buildView(home)
      await printView(view, home, args.workspace)
      return
    }
    case 'delete': {
      await deleteSessions(home, rest, { purge: args.purge, dryRun: args.dryRun, force: args.force, yes: args.yes, pidFile: args.pidFile })
      return
    }
    case 'restore': {
      const batchTs = rest[0]
      if (batchTs === undefined) fail('restore 需要回收站批次时间戳（trash list 查看）')
      await restoreBatch(home, batchTs, rest.length > 1 ? rest.slice(1) : undefined, { force: args.force, pidFile: args.pidFile })
      return
    }
    case 'trash': {
      if (rest[0] === 'empty') await trashEmpty(home, args.yes)
      else await trashList(home)
      return
    }
    case 'prune-ghosts': {
      await pruneGhosts(home, { yes: args.yes, dryRun: args.dryRun, force: args.force, pidFile: args.pidFile })
      return
    }
    default: {
      fail(`未知命令 "${command}"。运行 node dsh-session-cleaner.mjs help 查看用法。`)
    }
  }
}

// 仅当作为主模块执行时才启动 CLI；作为库被 import（package.json 的
// main/exports 入口，供插件生态扫描器识别）时不产生副作用。
// 用规范化后的绝对路径比较，避免 Windows 大小写/路径拼写差异误判。
const isMain = process.argv[1] !== undefined
  && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  main().then(() => {
    sharedRl?.close()
  }).catch(error => {
    sharedRl?.close()
    console.error(`[错误] ${error?.stack ?? error}`)
    process.exit(1)
  })
}
