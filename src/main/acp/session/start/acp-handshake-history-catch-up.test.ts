import { beforeEach, describe, expect, it, vi } from 'vitest'
import { catchUpAcpHistory } from '../../history/acp-history-catch-up'
import { acpLaunchSpecFor } from '../../launch/acp-launch-registry'
import { catchUpAcpReopenedHistory } from './acp-handshake-history-catch-up'

vi.mock('../../history/acp-history-catch-up', () => ({ catchUpAcpHistory: vi.fn(async () => {}) }))

const SAVED = 'ses_saved'
const spec = acpLaunchSpecFor('opencode')!
// What the agent sent while the reopen was open, as the lane kept it.
const frames = [
  {
    method: 'session/update',
    params: {
      sessionId: SAVED,
      update: {
        sessionUpdate: 'user_message_chunk',
        messageId: 'msg-live',
        content: { type: 'text', text: 'Live, not replayed' }
      }
    }
  }
]

type ReopenedStart = Parameters<typeof catchUpAcpReopenedHistory>[0]
type Opened = Parameters<typeof catchUpAcpReopenedHistory>[1]

// The gate reads only the launch's spec and resume ID and the acquire's sink and chat ID.
const start = {
  acquire: { identity: { sessionId: 'chat-1' }, events: {} },
  launch: { spec, resume: { sessionId: SAVED } },
  child: {},
  signal: new AbortController().signal,
  deps: {}
}

function reopenedWith(kind: 'load' | 'resume') {
  const started: Opened['started'] =
    kind === 'load'
      ? { kind, sessionId: SAVED, response: {} }
      : { kind, sessionId: SAVED, response: {} }
  return catchUpAcpReopenedHistory(
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the gate and the mocked catch-up read none of the start's omitted fields.
    start as unknown as ReopenedStart,
    { replayed: frames, started, takeover: null, assertStarting: () => {} }
  )
}

describe("a reopened chat's history catch-up", () => {
  beforeEach(() => vi.mocked(catchUpAcpHistory).mockClear())

  it('catches up from what a session/load replayed', async () => {
    expect(spec.historyCatchUp).toBeDefined()
    await reopenedWith('load')
    expect(catchUpAcpHistory).toHaveBeenCalledOnce()
    expect(vi.mocked(catchUpAcpHistory).mock.calls[0]?.[0]).toMatchObject({
      frames,
      providerSessionId: SAVED
    })
  })

  it('imports nothing that arrived while a session/resume opened the same session', async () => {
    await reopenedWith('resume')
    expect(catchUpAcpHistory).not.toHaveBeenCalled()
  })
})
