import { existsSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type * as QueuedRig from '../../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { antigravityChat } from './acp-antigravity-chat-rig.test-fixture'

const opened: { root: string; disposed: number }[] = []

// Every rig the fixture opens fails its restart, the last setup step before the chat is returned.
vi.mock(
  '../../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture',
  async (importOriginal) => {
    const actual: typeof QueuedRig = await importOriginal()
    return {
      ...actual,
      createQueuedMessageTestRig: async (
        ...args: Parameters<typeof actual.createQueuedMessageTestRig>
      ) => {
        const rig = await actual.createQueuedMessageTestRig(...args)
        const record = { root: rig.root, disposed: 0 }
        opened.push(record)
        const dispose = rig.dispose
        rig.dispose = async () => {
          record.disposed += 1
          await dispose()
        }
        rig.quitRestartHostProcess = async () => {
          throw new Error('restart failed')
        }
        return rig
      }
    }
  }
)

// Drives a real host through its attach, idle exit and restart; waits share the rig's bound.
describe('an Antigravity chat whose setup fails', { timeout: 30_000 }, () => {
  it('closes the rig it opened and rejects with the setup failure', async () => {
    await expect(antigravityChat({ scripts: [] })).rejects.toThrow('restart failed')
    expect(opened).toHaveLength(1)
    expect(opened[0]?.disposed).toBe(1)
    expect(existsSync(opened[0]!.root)).toBe(false)
  })
})
