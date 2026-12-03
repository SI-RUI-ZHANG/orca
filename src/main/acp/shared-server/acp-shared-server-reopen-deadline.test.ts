import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it } from 'vitest'
import type { ProviderProcessExit } from '../../provider-process/managed-provider-process'
import { ACP_PROTOCOL_VERSION } from '../generated/acp-protocol.generated'
import { AcpScriptedAgent } from '../process/testing/acp-scripted-agent.test-support'
import { AcpRequestTimeoutError } from '../transport/acp-errors'
import { AcpSharedServerPool } from './acp-shared-server-pool'
import type { AcpSharedServerProcess } from './acp-shared-server-types'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

type Server = { agent: AcpScriptedAgent; process: AcpSharedServerProcess; stopped: boolean }

/** A shared server that never answers a reopen, as a wedged agent does; `answersClose: false`
 *  leaves its `session/close` unanswered too. */
function wedgedReopenServer(answersClose: boolean): Server {
  const agent = new AcpScriptedAgent()
  let sessions = 0
  agent.on('initialize', (frame) =>
    agent.reply(frame, {
      protocolVersion: ACP_PROTOCOL_VERSION,
      agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } }
    })
  )
  agent.on('session/new', (frame) => agent.reply(frame, { sessionId: `new-${++sessions}` }))
  agent.on('session/list', (frame) => agent.reply(frame, { sessions: [] }))
  if (answersClose) {
    agent.on('session/close', (frame) => agent.reply(frame, {}))
  }
  const child = Object.assign(new EventEmitter(), {
    pid: 44_000,
    stdout: agent.stdout,
    stdin: agent.stdin,
    stderr: new PassThrough()
  })
  const listeners = new Set<(exit: ProviderProcessExit) => void>()
  let exitStatus: ProviderProcessExit | null = null
  const server: Server = {
    agent,
    stopped: false,
    process: {
      child,
      get rootVerdict() {
        return exitStatus ? ('exited' as const) : ('live' as const)
      },
      spawnAbsence: null,
      get lastCloseResult() {
        return exitStatus ? { root: 'exited' as const, tree: 'exited' as const } : null
      },
      get exitStatus() {
        return exitStatus
      },
      stderrTail: () => '',
      onExit: (listener) => (exitStatus ? listener(exitStatus) : listeners.add(listener)),
      close: async () => {
        server.stopped = true
        exitStatus ??= { code: 0, signal: null, processless: false }
        agent.close()
        listeners.forEach((listener) => listener(exitStatus!))
        return { root: 'exited', tree: 'exited' }
      }
    }
  }
  return server
}

async function withPool(
  answersClose: boolean,
  run: (pool: AcpSharedServerPool, home: string, spawned: Server[]) => Promise<void>
): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'orca-shared-acp-reopen-'))
  dirs.push(home)
  const spawned: Server[] = []
  const pool = new AcpSharedServerPool({
    sessionCloseTimeoutMs: 50,
    spawnProcess: () => {
      const server = wedgedReopenServer(answersClose)
      spawned.push(server)
      return server.process
    }
  })
  try {
    await run(pool, home, spawned)
  } finally {
    await pool.closeAll()
    spawned.forEach((server) => server.agent.close())
  }
}

const openLease = (pool: AcpSharedServerPool, home: string) =>
  pool.open({
    agent: 'antigravity',
    dataDirectory: home,
    version: '1.5.22',
    launch: { command: 'agy', args: ['acp'], cwd: home, env: { HOME: home } },
    options: {}
  })

/** Reopens a saved session that the server never answers, under a 50ms deadline. */
async function timedOutReopen(
  lease: Awaited<ReturnType<typeof openLease>>,
  home: string,
  server: Server
) {
  const reopened = lease.start({
    cwd: home,
    mcpServers: [],
    sessionId: 'saved-session',
    resumePreference: 'resume',
    reopenTimeoutMs: 50
  })
  await expect(reopened).rejects.toBeInstanceOf(AcpRequestTimeoutError)
  await expect(reopened).rejects.toMatchObject({ method: 'session/resume' })
  const resume = server.agent.frames.find((frame) => frame.method === 'session/resume')
  expect(resume?.id).toEqual(expect.any(Number))
  // The deadline withdraws exactly the reopen it expired.
  await expect
    .poll(() => server.agent.frames.filter((frame) => frame.method === '$/cancel_request'))
    .toEqual([expect.objectContaining({ params: { requestId: resume?.id } })])
}

it("bounds a saved session's reopen on a shared server and keeps its sibling healthy", async () => {
  await withPool(true, async (pool, home, spawned) => {
    const sibling = await openLease(pool, home)
    expect((await sibling.start({ cwd: home, mcpServers: [] })).sessionId).toBe('new-1')
    const lease = await openLease(pool, home)
    await timedOutReopen(lease, home, spawned[0]!)
    expect(await lease.close()).toBe(true)
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.stopped).toBe(false)
    expect(sibling.closed).toBe(false)
    await expect(sibling.listSessions({})).resolves.toEqual({ sessions: [] })
    expect(await sibling.close()).toBe(true)
  })
})

it('stops a solo shared server that answers neither the reopen nor its close', async () => {
  await withPool(false, async (pool, home, spawned) => {
    const lease = await openLease(pool, home)
    await timedOutReopen(lease, home, spawned[0]!)
    // Only stopping the server proves the timed-out session closed.
    expect(await lease.close()).toBe(true)
    expect(spawned[0]!.stopped).toBe(true)
    expect(lease.exited).toBe(true)
    const next = await openLease(pool, home)
    expect(spawned).toHaveLength(2)
    expect((await next.start({ cwd: home, mcpServers: [] })).sessionId).toBe('new-1')
  })
})

it('leaves a wedged server running while a sibling chat still uses it', async () => {
  await withPool(false, async (pool, home, spawned) => {
    const sibling = await openLease(pool, home)
    await sibling.start({ cwd: home, mcpServers: [] })
    const lease = await openLease(pool, home)
    await timedOutReopen(lease, home, spawned[0]!)
    // Without proof the session closed, the lease stays unreleased rather than stop a live sibling.
    expect(await lease.close()).toBe(false)
    expect(spawned[0]!.stopped).toBe(false)
    expect(sibling.closed).toBe(false)
    await expect(sibling.listSessions({})).resolves.toEqual({ sessions: [] })
  })
})
