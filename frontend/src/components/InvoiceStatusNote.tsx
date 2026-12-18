// InvoiceStatusNote.tsx — where an invoice stands NOW, written next to its PDF.
//
// The PDF of an issued invoice is the archived document (ADR 56): the
// invoice exactly as it was sent. No "Betald" stamp, no reminder fee, no
// credit note — an issued document never changes, and that is the law. But
// a customer who opens it after paying sees an invoice that looks unpaid,
// and an admin who opens a credited one sees an amount nobody owes. So
// wherever the PDF can be opened, the current status sits right beside the
// button, and the button points screen readers to it (aria-describedby).

import type { Invoice } from '../lib/types.ts'
import { formatDate } from './ui.tsx'

export type StatusNote = {
  tone: 'settled' | 'due' | 'overdue' | 'neutral'
  /** The status in a few words: what the reader came to find out. */
  text: string
  /** Why the PDF may disagree with it. */
  detail: string
}

const AS_SENT = 'PDF:en visar fakturan som den skickades.'

/**
 * The status in words, from the invoice as the API returns it now.
 *
 * Amounts are the API's own formatted strings — never re-computed here: the
 * frontend formats money, it does not do money arithmetic.
 */
export function currentStatus(invoice: Invoice): StatusNote {
  if (invoice.status === 'DRAFT') {
    return { tone: 'neutral', text: 'Utkast – inte skickad', detail: 'PDF:en är en förhandsvisning och kan ändras.' }
  }

  // Checked before the status: a credit note is stored as SENT, a word that
  // means nothing to its reader — nobody pays a credit note.
  if (invoice.type === 'CREDIT_NOTE') {
    return { tone: 'neutral', text: 'Kreditfaktura – inget att betala', detail: AS_SENT }
  }

  switch (invoice.status) {
    case 'PAID':
      return {
        tone: 'settled',
        text: invoice.paidAt ? `Betald ${formatDate(invoice.paidAt)}` : 'Betald',
        detail: AS_SENT
      }
    case 'CREDITED': {
      const by = invoice.creditNotes[0]
      return {
        tone: 'settled',
        text: by ? `Krediterad (${by.invoiceNumber}) – inget att betala` : 'Krediterad – inget att betala',
        detail: AS_SENT
      }
    }
    case 'SENT':
    case 'OVERDUE': {
      // Interest and a reminder fee are added after the invoice was sent,
      // so the PDF shows less than is owed. Say so, or the customer pays
      // the PDF's amount and is still in debt.
      const feesSinceSent = invoice.totalDueOre !== invoice.grossTotalOre
      return {
        tone: invoice.status === 'OVERDUE' ? 'overdue' : 'due',
        text:
          invoice.status === 'OVERDUE'
            ? `Förfallen – att betala nu ${invoice.formatted.totalDue}`
            : `Att betala ${invoice.formatted.totalDue} senast ${formatDate(invoice.dueDate)}`,
        detail: feesSinceSent
          ? 'PDF:en visar fakturan som den skickades – ränta och avgifter har tillkommit sedan dess.'
          : AS_SENT
      }
    }
  }
}

const TONES: Record<StatusNote['tone'], string> = {
  settled: 'text-emerald-800',
  due: 'text-slate-900',
  overdue: 'text-red-700',
  neutral: 'text-slate-700'
}

export function InvoiceStatusNote({ invoice, id }: { invoice: Invoice; id: string }) {
  const note = currentStatus(invoice)
  return (
    <p id={id} className="max-w-xs text-sm leading-snug">
      <span className={`font-medium ${TONES[note.tone]}`}>{note.text}</span>
      <span className="block text-xs text-slate-500">{note.detail}</span>
    </p>
  )
}
