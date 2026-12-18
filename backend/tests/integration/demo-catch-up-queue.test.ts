// demo-catch-up-queue.test.ts — the catch-up's dedup, against real Redis.
//
// catchUp.ts relies on BullMQ keeping a job id while the job is in Redis,
// including after it completes (removeOnComplete keeps the last 100). That
// is library behaviour, so it is pinned here rather than assumed.
//
// A scratch queue with its own prefix and a random name, never the real
// 'demo-reset' queue: a DEMO_MODE server on the same Redis would run a wipe
// job put there. The scratch queue uses the real defaultJobOptions, so the
// retention it tests is the one production has.

import { describe, test, expect, afterAll } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { Queue, Worker } from 'bullmq'
import { bullConnection, defaultJobOptions, type DemoResetJobData } from '../../src/jobs/queues.ts'
import { enqueueOnce } from '../../src/demo/catchUp.ts'

const PREFIX = 'fakturly-test'
const queue = new Queue<DemoResetJobData>(`catch-up-dedup-${randomUUID()}`, {
  connection: bullConnection,
  prefix: PREFIX,
  defaultJobOptions
})

afterAll(async () => {
  await queue.obliterate({ force: true })
  await queue.close()
})

async function stateWithin(jobId: string, wanted: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let state = 'missing'
  while (Date.now() < deadline) {
    state = (await (await queue.getJob(jobId))?.getState()) ?? 'missing'
    if (state === wanted) return state
    await Bun.sleep(25)
  }
  return state
}

describe('enqueueOnce — one catch-up job per id', () => {
  const jobId = 'catch-up-2026-12-18'
  const data = { runAt: '2026-12-18T09:20:00.000Z' }

  test('the first boot adds the job; a second boot finds it waiting and adds nothing', async () => {
    expect(await enqueueOnce(queue, jobId, data)).toEqual({ added: true })
    expect(await enqueueOnce(queue, jobId, data)).toEqual({ added: false, existingState: 'waiting' })

    const counts = await queue.getJobCounts('waiting', 'active', 'completed', 'failed')
    expect(counts).toEqual({ waiting: 1, active: 0, completed: 0, failed: 0 })
  })

  test('after the reset completed, the id is still taken: a later boot the same demo day adds nothing', async () => {
    const worker = new Worker<DemoResetJobData>(queue.name, async () => 'done', {
      connection: bullConnection,
      prefix: PREFIX
    })
    try {
      expect(await stateWithin(jobId, 'completed', 5_000)).toBe('completed')
    } finally {
      await worker.close()
    }

    expect(await enqueueOnce(queue, jobId, data)).toEqual({ added: false, existingState: 'completed' })
    const counts = await queue.getJobCounts('waiting', 'completed')
    expect(counts).toEqual({ waiting: 0, completed: 1 })
  })

  test('the next demo day is a new id, so it is queued again', async () => {
    expect(await enqueueOnce(queue, 'catch-up-2026-12-19', data)).toEqual({ added: true })
  })
})
