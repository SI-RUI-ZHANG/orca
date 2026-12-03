import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it } from 'vitest'
import { ACP_PROTOCOL_VERSION } from '../generated/acp-protocol.generated'
import { AcpScriptedAgent } from '../process/testing/acp-scripted-agent.test-support'
import { AcpRequestTimeoutError } from '../transport/acp-errors'
import { AcpSharedServerPool } from './acp-shared-server-pool'
import type { AcpSharedServerProcess } from './acp-shared-server-types'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

/** A shared server that never answers a reopen, as a wedged agent does. */
function silentReopenServer(): AcpSharedServerProcess {
  const agent = new AcpScriptedAgent()
  agent.on('initialize', (frame) =>
    agent.reply(frame, {
      protocolVersion: ACP_PROTOCOL_VERSION,
      agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } }
    })
  )
  agent.on('session/close', (frame) => agent.reply(frame, {}))
  const child = Object.assign(new EventEmitter(), {
    pid: 44_000,
    stdout: agent.stdout,
    stdin: agent.stdin,
    stderr: new PassThrough()
  })
  return {
    child,
    rootVerdict: 'live',
    spawnAbsence: null,
    lastCloseResult: null,
    exitStatus: null,
    stderrTail: () => '',
    onExit: () => {},
    close: async () => {
      agent.close()
      return { root: 'exited', tree: 'exited' }
    }
  }
}

it("bounds a saved session's reopen on a shared server by the reopen's own deadline", async () => {
  const home = await mkdtemp(join(tmpdir(), 'orca-shared-acp-reopen-'))
  dirs.push(home)
  const pool = new AcpSharedServerPool({ spawnProcess: () => silentReopenServer() })
  const lease = await pool.open({
    agent: 'antigravity',
    dataDirectory: home,
    version: '1.5.22',
    launch: { command: 'agy', args: ['acp'], cwd: home, env: { HOME: home } },
    options: {}
  })
  const reopened = lease.start({
    cwd: home,
    mcpServers: [],
    sessionId: 'saved-session',
    resumePreference: 'resume',
    reopenTimeoutMs: 50
  })
  await expect(reopened).rejects.toBeInstanceOf(AcpRequestTimeoutError)
  await expect(reopened).rejects.toMatchObject({ method: 'session/resume' })
  await lease.close()
})
