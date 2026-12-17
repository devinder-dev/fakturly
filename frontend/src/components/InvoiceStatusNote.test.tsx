// InvoiceStatusNote.test.tsx — the status written next to an invoice's PDF.
//
// The archived PDF shows the invoice as it was SENT. These tests pin that
// the words beside it say where it stands now: paid, credited, or how much
// is still due — including fees the PDF cannot show.

import { describe, test, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { currentStatus, InvoiceStatusNote } from './InvoiceStatusNote.tsx'
import type { Invoice } from '../lib/types.ts'

function invoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: 'inv-1',
    invoiceNumber: '2026-0007',
    clientId: 'c-1',
    status: 'SENT',
    type: 'INVOICE',
    currency: 'SEK',
    seller: { id: 'org-1', name: 'Testbolaget AB' },
    creditsInvoice: null,
    creditNotes: [],
    netTotalOre: 100_000,
    vatTotalOre: 25_000,
    grossTotalOre: 125_000,
    lateFeeOre: 0,
    reminderFeeOre: 0,
    totalDueOre: 125_000,
    formatted: { netTotal: '1 000,00 SEK', vatTotal: '250,00 SEK', grossTotal: '1 250,00 SEK', totalDue: '1 250,00 SEK' },
    issueDate: '2026-11-01T00:00:00.000Z',
    dueDate: '2026-12-01T12:00:00.000Z',
    sentAt: '2026-11-01T00:00:00.000Z',
    paidAt: null,
    reminderSentAt: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    ledger: [],
    items: [],
    ...overrides
  }
}

describe('currentStatus — what the PDF cannot say', () => {
  test('paid: "Betald" with the date — the PDF still looks unpaid, and says why', () => {
    const note = currentStatus(invoice({ status: 'PAID', paidAt: '2026-11-20T10:00:00.000Z' }))
    expect(note.text).toBe('Betald 2026-11-20')
    expect(note.tone).toBe('settled')
    expect(note.detail).toBe('PDF:en visar fakturan som den skickades.')
  })

  test('credited: "Krediterad", the credit note that did it, and nothing to pay', () => {
    const note = currentStatus(
      invoice({ status: 'CREDITED', creditNotes: [{ id: 'kf-1', invoiceNumber: '2026-0009' }] })
    )
    expect(note.text).toBe('Krediterad (2026-0009) – inget att betala')
    expect(note.tone).toBe('settled')
  })

  test('sent: the amount still due and its due date', () => {
    const note = currentStatus(invoice())
    expect(note.text).toBe('Att betala 1 250,00 SEK senast 2026-12-01')
    expect(note.detail).toBe('PDF:en visar fakturan som den skickades.')
  })

  test('overdue with interest and a reminder fee: the amount due NOW, and a warning that the PDF shows less', () => {
    const note = currentStatus(
      invoice({
        status: 'OVERDUE',
        lateFeeOre: 1_200,
        reminderFeeOre: 6_000,
        totalDueOre: 132_200,
        formatted: { netTotal: '1 000,00 SEK', vatTotal: '250,00 SEK', grossTotal: '1 250,00 SEK', totalDue: '1 322,00 SEK' }
      })
    )
    expect(note.text).toBe('Förfallen – att betala nu 1 322,00 SEK')
    expect(note.tone).toBe('overdue')
    expect(note.detail).toContain('ränta och avgifter har tillkommit')
  })

  test('a credit note is never "to pay", whatever its stored status', () => {
    expect(currentStatus(invoice({ type: 'CREDIT_NOTE', status: 'SENT' })).text).toBe('Kreditfaktura – inget att betala')
  })

  test('a draft says its PDF is only a preview', () => {
    const note = currentStatus(invoice({ status: 'DRAFT', sentAt: null }))
    expect(note.text).toBe('Utkast – inte skickad')
    expect(note.detail).toContain('förhandsvisning')
  })
})

describe('InvoiceStatusNote', () => {
  test('renders the status under the id the PDF button points to', () => {
    render(
      <>
        <button type="button" aria-describedby="pdf-status">
          PDF
        </button>
        <InvoiceStatusNote invoice={invoice({ status: 'PAID', paidAt: '2026-11-20T10:00:00.000Z' })} id="pdf-status" />
      </>
    )
    // The button's accessible description IS the status: a screen reader
    // hears "PDF, Betald 2026-11-20 …" before opening an unpaid-looking file.
    expect(screen.getByRole('button', { name: 'PDF' })).toHaveAccessibleDescription(
      /Betald 2026-11-20.*PDF:en visar fakturan som den skickades/
    )
  })
})
