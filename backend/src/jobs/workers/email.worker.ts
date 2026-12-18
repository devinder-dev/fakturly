// email.worker.ts — sends the emails the system generates itself.
//
// Separate from the overdue worker on purpose. Email is slow and depends on a
// third party; the overdue calculation is fast and depends only on us. Mixing
// them would mean a mail outage stops late fees being applied.

import { Worker, type Job } from 'bullmq'
import { prisma } from '../../lib/prisma.ts'
import { totalDueOre } from '../../lib/money.ts'
import { sendOverdueNoticeEmail, sendReminderEmail, sellerOf } from '../../services/email.service.ts'
import { QueueName, QUEUE_PREFIX, bullConnection, type EmailJobData } from '../queues.ts'

export async function processEmailJob(job: Job<EmailJobData>) {
  // DELIBERATELY CROSS-TENANT (ADR 56): one worker serves every organization,
  // and the job carries only an invoice id — queued by a service that had
  // already scoped it to the caller's organization. The `client` relation
  // runs over the composite (clientId, organizationId) key, so the customer
  // reached here is always the invoice's own organization's.
  const invoice = await prisma.invoice.findUnique({
    where: { id: job.data.invoiceId },
    select: {
      id: true,
      invoiceNumber: true,
      status: true,
      grossTotalOre: true,
      lateFeeOre: true,
      reminderFeeOre: true,
      currency: true,
      dueDate: true,
      sellerName: true,
      sellerOrgNumber: true,
      client: { select: { name: true, email: true } },
      // The invoice's own seller — the job is cross-tenant, so this is how a
      // reminder for seller B's invoice is signed B and answered to B.
      organization: { select: { name: true, orgNumber: true, email: true } }
    }
  })

  if (!invoice) {
    // The invoice was deleted between enqueueing and processing. Nothing to
    // do, and nothing to retry — returning normally lets the job complete
    // rather than burning three attempts on something that cannot succeed.
    return { skipped: 'invoice_missing' }
  }

  // Re-check the status at SEND time, not at enqueue time. A customer who
  // paid in the minutes between the two must not receive a demand for money
  // they have already sent — which is the kind of mistake that costs trust
  // rather than money.
  if (invoice.status === 'PAID' || invoice.status === 'CREDITED') {
    return { skipped: invoice.status === 'PAID' ? 'already_paid' : 'credited' }
  }

  const common = {
    to: invoice.client.email,
    clientName: invoice.client.name,
    seller: sellerOf(invoice, invoice.organization),
    invoiceNumber: invoice.invoiceNumber,
    amountOre: totalDueOre(invoice),
    currency: invoice.currency,
    dueDate: invoice.dueDate,
    invoiceId: invoice.id
  }

  const sent =
    job.data.kind === 'overdue-notice'
      ? await sendOverdueNoticeEmail({ ...common, lateFeeOre: invoice.lateFeeOre })
      : await sendReminderEmail({
          ...common,
          lateFeeOre: invoice.lateFeeOre,
          reminderFeeOre: invoice.reminderFeeOre
        })

  // Throwing on failure is what makes BullMQ retry. The email service already
  // recorded the attempt in EmailLog, so a retry adds a second row — which is
  // correct: two attempts really were made.
  if (!sent) {
    throw new Error(`Failed to send ${job.data.kind} for invoice ${invoice.invoiceNumber}`)
  }

  return { sent: job.data.kind, invoiceNumber: invoice.invoiceNumber }
}

export function startEmailWorker(): Worker<EmailJobData> {
  const worker = new Worker<EmailJobData>(QueueName.EMAIL, processEmailJob, {
    connection: bullConnection,
    // MUST match the queue's prefix. Without it BullMQ falls back to 'bull'
    // and the worker silently watches keys nothing writes to — which is how
    // overdue notices and reminders went unsent until 2026-10-04.
    prefix: QUEUE_PREFIX,
    // Higher than the overdue worker: sending is IO-bound and independent per
    // invoice, so several at once is fine. Still bounded, because a provider
    // will rate-limit us long before our own machine struggles.
    concurrency: 5
  })

  worker.on('failed', (job, error) => {
    console.error('[email] job failed', { jobId: job?.id, error: error.message })
  })

  return worker
}
