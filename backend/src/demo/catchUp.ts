// catchUp.ts — on boot, rebuild the demo if the nightly reset was missed.
//
// The 03:00 cron only fires in a process that is awake at 03:00. A free
// Render instance sleeps after 15 minutes without traffic, so it never is:
// the live demo went unreset for two months. Every boot, though, is a
// moment we know the process is awake (a visitor, the daily keep-awake ping
// at 07:23 UTC, a deploy). So the scheduler calls this once on boot in
// DEMO_MODE, and stale data is rebuilt then.
//
// It only ENQUEUES, on the same queue as the nightly job. The worker runs
// with concurrency 1, so a catch-up and a nightly reset can never wipe at
// the same time, and a failed catch-up gets the queue's retries and logs.

import * as userRepository from '../repositories/user.repository.ts'
import type { Queue } from 'bullmq'
import { getDemoResetQueue, type DemoResetJobData } from '../jobs/queues.ts'
import { DEMO_ACCOUNTS } from './seed.ts'
import { isDemoStale, demoDayOf } from './staleness.ts'

/** Every reset recreates all three; one missing means a broken demo. */
const DEMO_LOGIN_EMAILS: readonly string[] = [
  DEMO_ACCOUNTS.admin.email,
  DEMO_ACCOUNTS.otherAdmin.email,
  DEMO_ACCOUNTS.client.email
]

/**
 * When the demo was last rebuilt, or null if it is broken.
 *
 * The oldest createdAt of the demo logins: a reset deletes and recreates
 * them, so that is when the last complete one ran. Null when any of them is
 * missing (an empty database, or a reset that died before creating the
 * second company), so the rule treats it as "rebuild".
 *
 * Read from the database, not Redis: Render's Key Value may evict keys
 * (allkeys-lru), and a lost "last reset" marker would mean a reset on
 * every boot.
 */
export async function lastDemoResetAt(): Promise<Date | null> {
  const rows = await userRepository.findCreatedAtByEmails(DEMO_LOGIN_EMAILS)
  if (rows.length < DEMO_LOGIN_EMAILS.length) return null
  return new Date(Math.min(...rows.map((row) => row.createdAt.getTime())))
}

/**
 * The job id for a catch-up: one per demo day (staleness.ts), the same day
 * the rule counts in.
 *
 * BullMQ keeps a job id while the job is in Redis (the queue keeps the last
 * 100 completed and 1,000 failed), and adding a job whose id exists adds
 * nothing. So ten boots in one demo day queue one catch-up, and a catch-up
 * that failed all its retries is tried again the next day, not in a loop.
 *
 * Not the calendar day: a boot at 01:00 rebuilds for demo day D-1; a boot
 * at 04:00 the same date is demo day D and stale again. With calendar-day
 * ids both would be catch-up-D, and the second, needed reset would be
 * dropped as a duplicate.
 *
 * BullMQ refuses ':' in custom ids; a date has none.
 */
export function catchUpJobId(now: Date): string {
  return `catch-up-${demoDayOf(now)}`
}

/** What enqueueing did: added a job, or found today's already there. */
export type EnqueueResult = { added: true } | { added: false; existingState: string }

export type CatchUpOutcome =
  | { result: 'fresh'; lastResetAt: Date | null }
  | { result: 'queued'; lastResetAt: Date | null }
  /**
   * Stale, but a job with today's id is still in Redis, so nothing new was
   * queued. Expected right after a boot that queued it ('waiting',
   * 'active'). 'completed' or 'failed' while still stale means today's
   * reset ran and the demo is broken anyway: look at the worker's logs. The
   * next demo day tries again; re-adding on every boot could repeat a
   * failing wipe on every wake-up.
   */
  | { result: 'already-queued'; lastResetAt: Date | null; existingState: string }

export type CatchUpDependencies = {
  now?: Date
  readLastResetAt?: () => Promise<Date | null>
  enqueue?: (jobId: string, data: DemoResetJobData) => Promise<EnqueueResult>
}

/**
 * Add the job unless one with this id is still in the queue.
 *
 * BullMQ would ignore the duplicate on its own, but silently: add() returns
 * as if it had queued. Asking first lets the boot log say what really
 * happened. Takes the queue as a parameter so the test can run it on a
 * scratch queue, never the real wipe queue.
 */
export async function enqueueOnce(
  queue: Queue<DemoResetJobData>,
  jobId: string,
  data: DemoResetJobData
): Promise<EnqueueResult> {
  const existing = await queue.getJob(jobId)
  if (existing) return { added: false, existingState: await existing.getState() }
  await queue.add('catch-up-demo-reset', data, { jobId })
  return { added: true }
}

/**
 * Queue one reset if the demo is stale. Never runs the reset itself.
 *
 * The dependencies are injectable so the tests never put a real wipe job on
 * a real queue: a DEMO_MODE server on the same Redis would run it.
 */
export async function catchUpDemoReset(dependencies: CatchUpDependencies = {}): Promise<CatchUpOutcome> {
  const now = dependencies.now ?? new Date()
  const readLastResetAt = dependencies.readLastResetAt ?? lastDemoResetAt
  const enqueue = dependencies.enqueue ?? ((jobId, data) => enqueueOnce(getDemoResetQueue(), jobId, data))

  const lastResetAt = await readLastResetAt()
  if (!isDemoStale(lastResetAt, now)) return { result: 'fresh', lastResetAt }

  const enqueued = await enqueue(catchUpJobId(now), { runAt: now.toISOString() })
  if (!enqueued.added) return { result: 'already-queued', lastResetAt, existingState: enqueued.existingState }
  return { result: 'queued', lastResetAt }
}
