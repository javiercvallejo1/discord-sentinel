// What one monitor tick decides, and what it reads from the screen.
import { describe, expect, test } from 'bun:test'
import {
  adoptionVerdict,
  classifyScreen,
  decideTick,
  FAILURE_TYPES,
  MESSAGES,
  renderMessage,
} from './sentinel.ts'
import { t0, minute, activeBase, tick } from './test-helpers.ts'

const dead = { sessionActive: false, readyAt: undefined, now: t0 + minute }

describe('decideTick', () => {
  test('1: hands the gateway to a session that appeared while idle', () => {
    expect(tick({ status: 'idle' })).toEqual({ transition: 'handoff' })
  })

  test('2a: relaunches fresh when a pinned launch dies before it is ready', () => {
    expect(tick({ ...dead, launchedPinned: true })).toEqual({ transition: 'respawn-fresh' })
    expect(tick({ ...dead, launchedPinned: true, now: t0 + 2 * minute - 1 })).toEqual({ transition: 'respawn-fresh' })
  })

  test('2b: reports any other launch that dies before it is ready', () => {
    const reported = { transition: 'reclaim' as const, notify: 'wake_lost' }
    expect(tick(dead)).toEqual(reported)
    expect(tick({ ...dead, launchedPinned: true, freshRetried: true })).toEqual(reported)
  })

  test('2c: reclaims quietly after a session that was ready, or that this daemon did not launch', () => {
    expect(tick({ sessionActive: false, launchedPinned: true })).toEqual({ transition: 'reclaim' })
    expect(tick({ ...dead, expectReady: false })).toEqual({ transition: 'reclaim' })
  })

  test('2a, 2b: only within two minutes of the launch; later it is a plain reclaim', () => {
    const late = { ...dead, now: t0 + 3 * minute }
    expect(tick(late)).toEqual({ transition: 'reclaim' })
    expect(tick({ ...late, launchedPinned: true })).toEqual({ transition: 'reclaim' })
    expect(tick({ ...dead, launchedPinned: true, now: t0 + 2 * minute })).toEqual({ transition: 'reclaim' })
  })

  test('2b: reports any session that dies with the waking DM unanswered, ready or not, however late', () => {
    const lost = { transition: 'reclaim' as const, notify: 'wake_lost' }
    expect(tick({ sessionActive: false, wakePending: true })).toEqual(lost)
    expect(tick({ ...dead, wakePending: true, now: t0 + 3_600_000 })).toEqual(lost)
    expect(tick({ sessionActive: false, wakePending: true, expectReady: false })).toEqual(lost)
    expect(tick({ ...dead, wakePending: true, launchedPinned: true })).toEqual({ transition: 'respawn-fresh' })
  })

  test('3: ends a session whose screen is gone on two listings, not on one', () => {
    expect(tick({ screenMisses: 2 })).toEqual({ kill: 'stale-screen' })
    expect(tick({ screenMisses: 1 })).toEqual({})
  })

  test('4: honours a sleep request', () => {
    expect(tick({ sleepRequested: true })).toEqual({ kill: 'sleep' })
  })

  test('4: ends a session for /new, which wins over /sleep, but not over a stale screen', () => {
    expect(tick({ newRequested: true })).toEqual({ kill: 'new' })
    expect(tick({ newRequested: true, sleepRequested: true })).toEqual({ kill: 'new' })
    expect(tick({ newRequested: true, screenMisses: 2 })).toEqual({ kill: 'stale-screen' })
    expect(tick({ newRequested: true, screen: 'trust-prompt' })).toEqual({ kill: 'new' })
    // A switch is checked right after new.
    expect(tick({ switchRequested: true })).toEqual({ kill: 'switch' })
    expect(tick({ switchRequested: true, newRequested: true })).toEqual({ kill: 'new' })
    expect(tick({ switchRequested: true, sleepRequested: true })).toEqual({ kill: 'sleep' })
    expect(tick({ switchRequested: true, screenMisses: 2 })).toEqual({ kill: 'stale-screen' })
    expect(tick({ switchRequested: true, screen: 'trust-prompt' })).toEqual({ kill: 'switch' })
    expect(tick({ switchRequested: true, status: 'idle', sessionActive: false })).toEqual({})
  })

  test('5: ends a session stuck on the trust prompt and says so', () => {
    expect(tick({ screen: 'trust-prompt' })).toEqual({ kill: 'trust-prompt', notify: 'trust_prompt' })
  })

  test('6: ends a session stuck on the usage-limit prompt, unless auto recovery is off', () => {
    const stuck = { screen: 'rate-limit' as const, transcriptStill: true }
    expect(tick(stuck)).toEqual({ kill: 'rate-limit', notify: 'rate_limit_prompt' })
    expect(tick({ ...stuck, autoRecoverRateLimit: false })).toEqual({})
  })

  describe('6: what makes the prompt on screen count', () => {
    const ended = { kill: 'rate-limit' as const, notify: 'rate_limit_prompt' }
    const turn = t0 + 2 * minute
    // The failure is already reported, so only rule 6 is in question.
    const prompt = { screen: 'rate-limit' as const, failureHandledAt: turn + minute }
    const limited = { type: 'rate_limit', at: turn }

    test('never after a clean turn with nothing written since', () => {
      const clean = { ...prompt, turnEndedAt: turn }
      for (const transcript of [turn - 1, turn + 3000, undefined]) {
        expect(tick({ ...clean, transcriptStill: true, transcriptMtime: transcript })).toEqual({})
      }
      expect(tick({ ...clean, transcriptStill: true, transcriptMtime: turn, failure: { type: 'rate_limit', at: turn - 1 } })).toEqual({})
    })

    test('never without a transcript time or a usage-limit failure', () => {
      expect(tick(prompt)).toEqual({})
      expect(tick({ ...prompt, turnEndedAt: turn, transcriptMtime: turn + minute })).toEqual({})  // it is still writing
    })

    test('during a turn whose transcript has gone silent', () => {
      expect(tick({ ...prompt, transcriptStill: true, transcriptMtime: turn + 3001, turnEndedAt: turn })).toEqual(ended)
      expect(tick({ ...prompt, transcriptStill: true, transcriptMtime: turn })).toEqual(ended)  // the first turn
    })

    // failure.json and turn-ended carry the same time for a failed turn.
    test('after a turn that failed on the usage limit, with nothing written since', () => {
      expect(tick({ ...prompt, turnEndedAt: turn, failure: limited })).toEqual(ended)
      expect(tick({ ...prompt, failure: limited })).toEqual(ended)  // no turn-ended at all
      expect(tick({ ...prompt, turnEndedAt: turn, failure: limited, transcriptMtime: turn + 3000 })).toEqual(ended)
      expect(tick({ ...prompt, turnEndedAt: turn + 1, failure: limited })).toEqual({})  // a clean turn since
    })

    test('never while idle after a turn that failed for another reason', () => {
      for (const type of ['server_error', 'billing_error']) {
        const idle = { ...prompt, turnEndedAt: turn, failure: { type, at: turn }, transcriptMtime: turn }
        expect(tick({ ...idle, transcriptStill: true })).toEqual({})
        expect(tick({ ...idle, turnEndedAt: undefined, transcriptStill: true })).toEqual({})
      }
    })

    // Writing again, so the usage limit no longer holds it: only silence counts.
    test('judges a session writing again after a failure like any turn in progress', () => {
      const writing = { ...prompt, turnEndedAt: turn, failure: limited, transcriptMtime: turn + 3001 }
      expect(tick(writing)).toEqual({})
      expect(tick({ ...writing, transcriptStill: true })).toEqual(ended)
      expect(tick({ ...writing, failure: { type: 'server_error', at: turn }, transcriptStill: true })).toEqual(ended)
    })
  })

  test('7: reports a failed turn once', () => {
    const failure = { type: 'billing_error', at: t0 + minute }
    expect(tick({ failure })).toEqual({ notify: 'failure_billing_error' })
    expect(tick({ failure, failureHandledAt: failure.at })).toEqual({})
  })

  test('7: has a message for every failure type, and ends the sessions that cannot recover', () => {
    const own = ['rate_limit', 'authentication_failed', 'billing_error', 'model_not_found']
    const account = ['oauth_org_not_allowed', 'account_on_hold']
    const fatal = ['authentication_failed', ...account]
    expect(FAILURE_TYPES).toHaveLength(11)
    for (const type of FAILURE_TYPES) {
      const notify = own.includes(type) ? `failure_${type}` : account.includes(type) ? 'failure_account' : 'failure_other'
      expect(tick({ failure: { type, at: t0 + minute } }))
        .toEqual(fatal.includes(type) ? { notify, kill: 'auth' } : { notify })
    }
  })

  test('8: ends a session older than its timeout', () => {
    expect(tick({ timeoutHours: 1, now: t0 + 60 * minute })).toEqual({ kill: 'timeout' })
    expect(tick({ timeoutHours: 1, now: t0 + 59 * minute })).toEqual({})
  })

  test('9: ends a session idle since its last turn', () => {
    const idle = { idleTimeoutMinutes: 5, stoppedAt: t0 + minute, transcriptMtime: t0 + minute + 3000 }
    expect(tick({ ...idle, now: t0 + 6 * minute })).toEqual({ kill: 'idle' })
    expect(tick({ ...idle, now: t0 + 6 * minute - 1 })).toEqual({})
    expect(tick({ ...idle, transcriptMtime: t0 + minute + 3001, now: t0 + 6 * minute })).toEqual({})
    expect(tick({ ...idle, transcriptMtime: undefined, now: t0 + 60 * minute })).toEqual({})  // no signal
    expect(tick({ ...idle, stoppedAt: undefined, now: t0 + 60 * minute })).toEqual({})
  })

  test('9: a busy session is not idle: the transcript moved after the last Stop', () => {
    expect(tick({ idleTimeoutMinutes: 5, stoppedAt: t0, transcriptMtime: t0 + minute, now: t0 + 60 * minute })).toEqual({})
  })

  test('10: reports once a launch that has not become ready after two minutes', () => {
    const waiting = { readyAt: undefined, now: t0 + 2 * minute }
    expect(tick(waiting)).toEqual({ notify: 'not_ready' })
    expect(tick({ ...waiting, now: t0 + 2 * minute - 1 })).toEqual({})
    expect(tick({ ...waiting, notReadyNotified: true })).toEqual({})
  })

  test('10: never reports a session that predates this daemon as not ready', () => {
    expect(tick({ expectReady: false, readyAt: undefined, now: t0 + 86_400_000 })).toEqual({})
  })

  test('11: otherwise does nothing', () => {
    expect(tick({})).toEqual({})
    expect(tick({ status: 'idle', sessionActive: false })).toEqual({})
    for (const status of ['spawning', 'connecting', 'disconnecting', 'errored'] as const) {
      expect(tick({ status, sleepRequested: true })).toEqual({})
      expect(tick({ status, ...dead })).toEqual({})
    }
  })

  test('the first matching row wins', () => {
    expect(tick({ screenMisses: 2, sleepRequested: true })).toEqual({ kill: 'stale-screen' })
    expect(tick({ sleepRequested: true, screen: 'trust-prompt' })).toEqual({ kill: 'sleep' })
    expect(tick({ sleepRequested: true, idleTimeoutMinutes: 1, stoppedAt: t0 })).toEqual({ kill: 'sleep' })
  })
})

describe('decideTick for a /continue request', () => {
  test('ends the session, after /new and before a switch or a sleep', () => {
    expect(tick({ continueRequested: true })).toEqual({ kill: 'continue' })
    expect(tick({ continueRequested: true, sleepRequested: true })).toEqual({ kill: 'continue' })
    expect(tick({ continueRequested: true, switchRequested: true })).toEqual({ kill: 'continue' })
    expect(tick({ continueRequested: true, newRequested: true })).toEqual({ kill: 'new' })
    expect(tick({ continueRequested: true, screenMisses: 2 })).toEqual({ kill: 'stale-screen' })
  })
})

describe('classifyScreen', () => {
  test('recognises the workspace-trust prompt', () => {
    expect(classifyScreen('Quick safety check: Is this a project you created or one you trust?\n  Yes, I trust this folder')).toBe('trust-prompt')
  })

  test('recognises the usage-limit prompt, through ANSI colour codes', () => {
    expect(classifyScreen("You've hit your limit\n /rate-limit-options")).toBe('rate-limit')
    expect(classifyScreen("\x1b[31mYou've hit your limit\x1b[0m\n /rate-limit-options")).toBe('rate-limit')
  })

  test('needs both lines of a prompt, so a mention in a conversation is not one', () => {
    expect(classifyScreen('❯ ')).toBeNull()
    expect(classifyScreen("You've hit your limit")).toBeNull()
    expect(classifyScreen('Yes, I trust this folder')).toBeNull()
  })
})

describe('owner-facing copy', () => {
  test('has a message for every key decideTick can return', () => {
    const returned = FAILURE_TYPES.map(type => decideTick({ ...activeBase, failure: { type, at: t0 + minute } }).notify!)
    for (const key of ['wake_ack', 'wake_cooldown', 'wake_lost', 'new_done', 'already_idle', 'rate_limit_prompt', 'trust_prompt', 'not_ready',
      'sync_done', 'sync_failed', 'reconcile_failed', 'failure_exited', ...returned]) {
      expect(MESSAGES[key]).toBeString()
      expect(renderMessage(key, { label: 'A', bot: 'a', project: '/p', model: 'm', type: 'x', version: '1' })).not.toContain('{')
    }
    expect(MESSAGES.died_before_ready).toBeUndefined()
  })

  test('words a lost wake, a DM during the cooldown and other failures', () => {
    expect(renderMessage('wake_lost', { label: 'A' }))
      .toBe('⚠️ **A** exited before answering your message. Run /doctor, then DM the bot again.')
    expect(renderMessage('wake_cooldown', { label: 'A' }))
      .toBe('One moment: **A** is still settling from its last session. Send that again in a few seconds.')
    expect(renderMessage('failure_other', { label: 'A', type: 'server_error' }))
      .toBe('⚠️ **A**: a turn failed (server_error). The session is still up; send your message again.')
  })

  test('words the answers to /new and /sleep', () => {
    expect(renderMessage('new_done', { label: 'A' })).toBe(
      "**A** will start a new conversation with your next message. The previous one is kept on disk and the bot's memory files are untouched.")
    expect(renderMessage('already_idle', { label: 'A' })).toBe('**A** is already asleep. Send any message to wake it.')
  })

  test('says a failure ended the session when the session is gone', () => {
    expect(renderMessage('failure_exited', { label: 'A', type: 'server_error' }))
      .toBe('⚠️ **A**: a turn failed (server_error) and the session has ended. DM the bot again.')
  })

  test('says an account failure ended the session', () => {
    expect(renderMessage('failure_account', { label: 'A', type: 'account_on_hold' }))
      .toBe('⚠️ **A**: Claude rejected the account (account_on_hold). I ended the session. Check your Claude account, then DM the bot again.')
  })

  test('words the sync results', () => {
    expect(renderMessage('sync_failed', { version: '2.0.0' }))
      .toBe('⚠️ Discord Sentinel could not update to v2.0.0 and is still running the previous version. Run /doctor.')
    expect(renderMessage('reconcile_failed', {}))
      .toBe('⚠️ Discord Sentinel could not reinstall its dependencies. Run /doctor.')
    expect(renderMessage('sync_done', { version: '2.0.0' }))
      .toBe('🔄 Discord Sentinel updated to v2.0.0. Restarting to load it.')
  })

  test('names the folder to trust', () => {
    expect(renderMessage('trust_prompt', { label: 'A', project: '/p' })).toContain('`/p`')
  })
})

describe('adoptionVerdict', () => {
  test('calls a lock stale only when a trusted listing lacks the screen', () => {
    expect(adoptionVerdict(['1.claude-test-a'], 'test-a')).toBe('adopt')
    expect(adoptionVerdict(null, 'test-a')).toBe('adopt')
    expect(adoptionVerdict([], 'test-a')).toBe('stale')
    expect(adoptionVerdict(['1.claude-test-a0', '2.other'], 'test-a')).toBe('stale')
  })
})
