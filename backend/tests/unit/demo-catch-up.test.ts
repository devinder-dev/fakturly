// demo-catch-up.test.ts — the boot catch-up that rebuilds a stale demo.
//
// No database and no real queue: the reader and the enqueue are injected.
// A real job on a real queue would be dangerous here, because any DEMO_MODE
// server on the same Redis would pick it up and wipe its database.
// lastDemoResetAt's read against a real database is in demo-seed.test.ts.

import { describe, test, expect, spyOn, afterEach, mock } from 'bun:test'
import * as userRepository from '../../src/repositories/user.repository.ts'
import { DEMO_ACCOUNTS } from '../../src/demo/seed.ts'
import { catchUpDemoReset, catchUpJobId, lastDemoResetAt } from '../../src/demo/catchUp.ts'
import type { DemoResetJobData } from '../../src/jobs/queues.ts'
import type { EnqueueResult } from '../../src/demo/catchUp.ts'

const NOW = new Date('2026-12-18T09:20:00Z')
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

function recordingEnqueue() {
  const calls: { jobId: string; data: DemoResetJobData }[] = []
  const enqueue = mock(async (jobId: string, data: DemoResetJobData): Promise<EnqueueResult> => {
    calls.push({ jobId, data })
    return { added: true }
  })
  return { enqueue, calls }
}

describe('catchUpDemoReset', () => {
  test('🩹 a broken demo (a login missing) is queued for a rebuild', async () => {
    const { enqueue, calls } = recordingEnqueue()
    const outcome = await catchUpDemoReset({ now: NOW, readLastResetAt: async () => null, enqueue })

    expect(outcome).toEqual({ result: 'queued', lastResetAt: null })
    expect(calls).toEqual([{ jobId: 'catch-up-2026-12-18', data: { runAt: NOW.toISOString() } }])
  })

  test('the live demo as found on 2026-12-18 (last reset 2026-10-12) is queued', async () => {
    const lastResetAt = new Date('2026-10-12T01:00:01Z')
    const { enqueue, calls } = recordingEnqueue()
    const outcome = await catchUpDemoReset({ now: NOW, readLastResetAt: async () => lastResetAt, enqueue })

    expect(outcome.result).toBe('queued')
    expect(calls).toHaveLength(1)
  })

  test('a demo rebuilt a minute ago is left alone', async () => {
    const { enqueue } = recordingEnqueue()
    const outcome = await catchUpDemoReset({
      now: NOW,
      readLastResetAt: async () => new Date(NOW.getTime() - MINUTE),
      enqueue
    })

    expect(outcome.result).toBe('fresh')
    expect(enqueue).not.toHaveBeenCalled()
  })

  test('three days old is stale under any sensible rule', async () => {
    const { enqueue } = recordingEnqueue()
    const outcome = await catchUpDemoReset({
      now: NOW,
      readLastResetAt: async () => new Date(NOW.getTime() - 3 * DAY),
      enqueue
    })
    expect(outcome.result).toBe('queued')
  })

  test('📣 today\'s job still in the queue: reported as already-queued with its state, never as a fresh "queued"', async () => {
    const enqueue = mock(async (): Promise<EnqueueResult> => ({ added: false, existingState: 'completed' }))
    const outcome = await catchUpDemoReset({ now: NOW, readLastResetAt: async () => null, enqueue })

    expect(outcome).toEqual({ result: 'already-queued', lastResetAt: null, existingState: 'completed' })
    expect(enqueue).toHaveBeenCalledTimes(1)
  })

  test('a failed enqueue rejects (the scheduler logs it) instead of claiming success', async () => {
    const enqueue = mock(async () => {
      throw new Error('redis down')
    })
    await expect(catchUpDemoReset({ now: NOW, readLastResetAt: async () => null, enqueue })).rejects.toThrow('redis down')
  })

  test('a failed database read rejects too, and nothing is queued', async () => {
    const { enqueue } = recordingEnqueue()
    const readLastResetAt = async (): Promise<Date | null> => {
      throw new Error('database asleep')
    }
    await expect(catchUpDemoReset({ now: NOW, readLastResetAt, enqueue })).rejects.toThrow('database asleep')
    expect(enqueue).not.toHaveBeenCalled()
  })
})

describe('catchUpJobId — one catch-up per demo day (turns at 03:00 Stockholm)', () => {
  test('the same id all demo day, so ten boots queue one job', () => {
    expect(catchUpJobId(new Date('2026-12-18T02:00:00Z'))).toBe('catch-up-2026-12-18') // 03:00 CET
    expect(catchUpJobId(new Date('2026-12-18T23:30:00Z'))).toBe('catch-up-2026-12-18') // 00:30 CET, next date
    expect(catchUpJobId(new Date('2026-12-19T01:59:59Z'))).toBe('catch-up-2026-12-18') // 02:59:59 CET
  })

  test('the id turns at 03:00 Stockholm in winter (UTC+1)', () => {
    expect(catchUpJobId(new Date('2026-12-19T02:00:00Z'))).toBe('catch-up-2026-12-19')
  })

  test('the id turns at 03:00 Stockholm in summer (UTC+2)', () => {
    expect(catchUpJobId(new Date('2026-07-02T00:59:59Z'))).toBe('catch-up-2026-07-01')
    expect(catchUpJobId(new Date('2026-07-02T01:00:00Z'))).toBe('catch-up-2026-07-02')
  })

  test('🐛 boots at 01:00 and 04:00 on one date get DIFFERENT ids: the second, needed reset is not dropped as a duplicate', () => {
    const oneAm = new Date('2026-12-19T00:00:00Z') // 01:00 CET: demo day 2026-12-18
    const fourAm = new Date('2026-12-19T03:00:00Z') // 04:00 CET: demo day 2026-12-19
    expect(catchUpJobId(oneAm)).not.toBe(catchUpJobId(fourAm))
  })

  test("never contains ':' (BullMQ refuses such custom ids)", () => {
    expect(catchUpJobId(NOW)).not.toContain(':')
  })
})

describe('lastDemoResetAt', () => {
  const emails = [DEMO_ACCOUNTS.admin.email, DEMO_ACCOUNTS.otherAdmin.email, DEMO_ACCOUNTS.client.email]
  let spy: ReturnType<typeof spyOn> | undefined

  afterEach(() => {
    spy?.mockRestore()
    spy = undefined
  })

  test('all three logins present: the OLDEST createdAt, the start of the last complete reset', async () => {
    spy = spyOn(userRepository, 'findCreatedAtByEmails').mockResolvedValue([
      { email: emails[0]!, createdAt: new Date('2026-12-18T09:20:03Z') },
      { email: emails[1]!, createdAt: new Date('2026-12-18T09:20:01Z') },
      { email: emails[2]!, createdAt: new Date('2026-12-18T09:20:05Z') }
    ])
    expect(await lastDemoResetAt()).toEqual(new Date('2026-12-18T09:20:01Z'))
    expect(spy).toHaveBeenCalledWith(emails)
  })

  test('🩹 the second company never created (the live demo today): null, so it is rebuilt', async () => {
    spy = spyOn(userRepository, 'findCreatedAtByEmails').mockResolvedValue([
      { email: emails[0]!, createdAt: new Date('2026-10-12T01:00:01Z') },
      { email: emails[2]!, createdAt: new Date('2026-10-12T01:00:02Z') }
    ])
    expect(await lastDemoResetAt()).toBeNull()
  })

  test('an empty database: null', async () => {
    spy = spyOn(userRepository, 'findCreatedAtByEmails').mockResolvedValue([])
    expect(await lastDemoResetAt()).toBeNull()
  })
})
