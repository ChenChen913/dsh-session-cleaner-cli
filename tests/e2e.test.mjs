/**
 * End-to-end tests for dsh-session-cleaner: build a scratch DSH_HOME fixture
 * (same on-disk shape as a real harness home: sessions/<scope>/<id> dirs,
 * storages/workspace.json, storages/session_projcache.json), then drive the
 * CLI as a subprocess and assert both filesystem and registry outcomes.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, writeFileSync, rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'

const CLI = fileURLToPath(new URL('../dsh-session-cleaner.mjs', import.meta.url))

/**
 * Run the CLI with file-redirected stdio (no pipes, so it also works inside
 * constrained sandboxes), then return the collected stdout/stderr.
 */
function run(args, { input } = {}) {
  const ioDir = mkdtempSync(join(tmpdir(), 'dsh-cli-io-'))
  const outPath = join(ioDir, 'out.txt')
  const errPath = join(ioDir, 'err.txt')
  const outFd = openSync(outPath, 'w')
  const errFd = openSync(errPath, 'w')
  let inFd
  if (input !== undefined) {
    const inPath = join(ioDir, 'in.txt')
    writeFileSync(inPath, input)
    inFd = openSync(inPath, 'r')
  }
  const result = spawnSync(process.execPath, [CLI, ...args], {
    stdio: [inFd ?? 'ignore', outFd, errFd],
  })
  closeSync(outFd)
  closeSync(errFd)
  if (inFd !== undefined) closeSync(inFd)
  result.stdout = readFileSync(outPath, 'utf8')
  result.stderr = readFileSync(errPath, 'utf8')
  rmSync(ioDir, { recursive: true, force: true })
  return result
}

/** A fresh scratch home with two workspaces, four session dirs, one ghost id. */
function makeHome() {
  const home = join(mkdtempSync(join(tmpdir(), 'dsh-cleaner-')), 'home')
  mkdirSync(join(home, 'storages'), { recursive: true })
  const desktop = join(home, 'Desktop')
  const project = join(home, 'my-project')
  const sessions = join(home, 'sessions')
  for (const [scope, id, content] of [
    ['scope-desktop', 'session-one', 'log-one'],
    ['scope-desktop', 'session-two', 'log-two'],
    ['scope-project', 'session-three', 'log-three'],
    ['scope-project', 'child-1234', 'subagent-log'],
  ]) {
    const dir = join(sessions, scope, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'session.jsonl.zstd'), content)
  }
  const workspaceJson = {
    unit: { name: 'workspace', version: 2 },
    global: {
      initialized: true,
      workspaceIds: ['ws-1', 'ws-2'],
      archivedSessionIds: ['session-two'],
    },
    tables: {
      workspaces: {
        'ws-1': {
          path: desktop,
          title: 'Desktop',
          sessionIds: ['session-one', 'session-two', 'session-ghost'],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        'ws-2': {
          path: project,
          title: 'Project',
          sessionIds: ['session-three'],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    },
  }
  const cacheJson = {
    unit: { name: 'session_projcache', version: 3 },
    global: null,
    tables: {
      sessions: {
        'session-one': { identity: { createdAt: 1, cwd: desktop }, rows: { title: { ver: 1, seq: 1, val: '会话一号' } } },
        'session-two': { identity: { createdAt: 2, cwd: desktop }, rows: { title: { ver: 1, seq: 1, val: '会话二号' } } },
        'session-three': { identity: { createdAt: 3, cwd: project }, rows: { title: { ver: 1, seq: 1, val: '会话三号' } } },
      },
    },
  }
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify(workspaceJson, null, 2))
  writeFileSync(join(home, 'storages', 'session_projcache.json'), JSON.stringify(cacheJson, null, 2))
  return home
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

test('list renders workspaces, titles, ghost and ungrouped entries', () => {
  const home = makeHome()
  const result = run(['list', '--home', home])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /【Desktop】/)
  assert.match(result.stdout, /会话一号/)
  assert.match(result.stdout, /会话二号/)
  assert.match(result.stdout, /已归档/)
  assert.match(result.stdout, /幽灵/)
  assert.match(result.stdout, /未分组会话/)
  rmSync(home, { recursive: true, force: true })
})

test('delete moves dirs to trash and syncs workspace.json, archive set and projcache', () => {
  const home = makeHome()
  const result = run(['delete', 'session-one', 'session-two', '--home', home, '--yes', '--force'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /已移入回收站/)

  // Session dirs gone from sessions/, present under trash/
  assert.equal(existsSync(join(home, 'sessions', 'scope-desktop', 'session-one')), false)
  assert.equal(existsSync(join(home, 'sessions', 'scope-desktop', 'session-two')), false)
  const trashRoot = join(home, 'trash')
  const trashBatches = readdirSync(trashRoot)
  assert.equal(trashBatches.length, 1)
  const batchDir = join(trashRoot, trashBatches[0])
  assert.equal(existsSync(join(batchDir, 'session-one', 'session.jsonl.zstd')), true)
  assert.equal(existsSync(join(batchDir, 'session-two', 'session.jsonl.zstd')), true)
  const manifest = readJson(join(batchDir, 'manifest.json'))
  assert.equal(manifest.items.length, 2)
  assert.equal(manifest.items.find(i => i.id === 'session-two').archived, true)

  // workspace.json: ids removed, archive set updated, ghost untouched
  const ws = readJson(join(home, 'storages', 'workspace.json'))
  assert.deepEqual(ws.tables.workspaces['ws-1'].sessionIds, ['session-ghost'])
  assert.deepEqual(ws.tables.workspaces['ws-2'].sessionIds, ['session-three'])
  assert.deepEqual(ws.global.archivedSessionIds, [])
  assert.notEqual(ws.tables.workspaces['ws-1'].updatedAt, '2026-01-01T00:00:00.000Z')

  // projcache entries removed
  const cache = readJson(join(home, 'storages', 'session_projcache.json'))
  assert.equal(cache.tables.sessions['session-one'], undefined)
  assert.equal(cache.tables.sessions['session-two'], undefined)
  assert.ok(cache.tables.sessions['session-three'])

  // backup of both registry files exists
  const backups = readdirSync(join(home, 'storages', 'backups'))
  assert.equal(backups.length, 1)
  assert.equal(existsSync(join(home, 'storages', 'backups', backups[0], 'workspace.json')), true)

  // the run's mutex lock is released afterwards
  assert.equal(existsSync(join(home, '.dsh-session-cleaner.lock')), false)
  rmSync(home, { recursive: true, force: true })
})

test('restore brings dirs back, re-attaches to the workspace and restores the archive flag', () => {
  const home = makeHome()
  const deleted = run(['delete', 'session-two', '--home', home, '--yes', '--force'])
  assert.equal(deleted.status, 0, deleted.stderr)
  const batchTs = readdirSync(join(home, 'trash'))[0]

  const restored = run(['restore', batchTs, '--home', home, '--force'])
  assert.equal(restored.status, 0, restored.stderr)

  assert.equal(existsSync(join(home, 'sessions', 'scope-desktop', 'session-two', 'session.jsonl.zstd')), true)
  const ws = readJson(join(home, 'storages', 'workspace.json'))
  assert.ok(ws.tables.workspaces['ws-1'].sessionIds.includes('session-two'))
  assert.deepEqual(ws.global.archivedSessionIds, ['session-two'])
  assert.equal(existsSync(join(home, 'trash', batchTs)), false)
  rmSync(home, { recursive: true, force: true })
})

test('delete --purge removes data permanently without trash', () => {
  const home = makeHome()
  const result = run(['delete', 'session-three', '--home', home, '--yes', '--force', '--purge'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(existsSync(join(home, 'sessions', 'scope-project', 'session-three')), false)
  assert.equal(existsSync(join(home, 'trash')), false)
  rmSync(home, { recursive: true, force: true })
})

test('prune-ghosts strips registry ids whose session dirs are gone', () => {
  const home = makeHome()
  const result = run(['prune-ghosts', '--home', home, '--yes', '--force'])
  assert.equal(result.status, 0, result.stderr)
  const ws = readJson(join(home, 'storages', 'workspace.json'))
  assert.deepEqual(ws.tables.workspaces['ws-1'].sessionIds, ['session-one', 'session-two'])
  rmSync(home, { recursive: true, force: true })
})

test('interactive flow: pick workspace, select all, confirm DELETE, quit', () => {
  const home = makeHome()
  const result = run(['--home', home, '--force'], { input: '1\nall\nDELETE\nq\n' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /输入编号进入工作区/)
  const batches = readdirSync(join(home, 'trash'))
  assert.equal(batches.length, 1)
  const manifest = readJson(join(home, 'trash', batches[0], 'manifest.json'))
  // Workspace 1 had two real sessions (one ghost); "all" deletes both real ones.
  assert.equal(manifest.items.length, 2)
  rmSync(home, { recursive: true, force: true })
})

test('refuses to delete while something listens on port 3080', async (t) => {
  const home = makeHome()
  let server
  try {
    server = net.createServer()
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(3080, '127.0.0.1', resolve)
    })
  } catch (error) {
    // Port already occupied (e.g. a real harness): the tool must still refuse.
    if (error?.code !== 'EADDRINUSE') throw error
  }
  try {
    const result = run(['delete', 'session-one', '--home', home, '--yes'])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /正在运行/)
  } finally {
    if (server !== undefined) await new Promise(resolve => server.close(resolve))
  }
  rmSync(home, { recursive: true, force: true })
})

test('unknown session id fails cleanly without touching the registry', () => {
  const home = makeHome()
  const before = readJson(join(home, 'storages', 'workspace.json'))
  const result = run(['delete', 'session-nope', '--home', home, '--yes', '--force'])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /没有可删除的会话/)
  const after = readJson(join(home, 'storages', 'workspace.json'))
  assert.deepEqual(after, before)
  rmSync(home, { recursive: true, force: true })
})

test('a live lock from another cleaner blocks mutating commands', () => {
  const home = makeHome()
  writeFileSync(
    join(home, '.dsh-session-cleaner.lock'),
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
  )
  const result = run(['delete', 'session-one', '--home', home, '--yes', '--force'])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /另一个 dsh-session-cleaner 进程/)
  // Registry untouched by the refused run.
  const ws = readJson(join(home, 'storages', 'workspace.json'))
  assert.deepEqual(ws.tables.workspaces['ws-1'].sessionIds, ['session-one', 'session-two', 'session-ghost'])
  rmSync(home, { recursive: true, force: true })
})

test('a stale lock is taken over and released after the run', () => {
  const home = makeHome()
  writeFileSync(
    join(home, '.dsh-session-cleaner.lock'),
    JSON.stringify({ pid: 2147483647, startedAt: '2020-01-01T00:00:00.000Z' }),
  )
  const result = run(['delete', 'session-one', '--home', home, '--yes', '--force'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(existsSync(join(home, '.dsh-session-cleaner.lock')), false)
  rmSync(home, { recursive: true, force: true })
})

test('--pid-file pointing at a live pid refuses deletion', () => {
  const home = makeHome()
  const pidFile = join(home, 'fake-dsh.pid')
  writeFileSync(pidFile, String(process.pid))
  const result = run(['delete', 'session-one', '--home', home, '--yes', '--pid-file', pidFile])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /仍然存活/)
  rmSync(home, { recursive: true, force: true })
})

test('mutating commands refuse a home that does not look like DSH_HOME', () => {
  const bogus = mkdtempSync(join(tmpdir(), 'dsh-bogus-'))
  const result = run(['delete', 'session-one', '--home', bogus, '--yes', '--force'])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /不像是有效的 DSH_HOME/)
  rmSync(bogus, { recursive: true, force: true })
})

test('trash list keeps incomplete batches instead of silently deleting them', () => {
  const home = makeHome()
  const batchTs = '2020-01-01T00-00-00-000Z'
  const batchDir = join(home, 'trash', batchTs, 'session-x')
  mkdirSync(batchDir, { recursive: true })
  writeFileSync(join(batchDir, 'session.jsonl.zstd'), 'data')
  const result = run(['trash', 'list', '--home', home])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /不完整/)
  assert.equal(existsSync(join(home, 'trash', batchTs)), true)
  rmSync(home, { recursive: true, force: true })
})
