// ClientsPage.test.tsx — the "inbjudan ej accepterad" marker and its
// "Skicka inbjudan igen" button, against a faked API.
//
// The marker follows the API's per-record inviteAccepted and nothing else:
// the page has no way to know about the login, and must not try.

import { describe, test, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ClientsPage } from './ClientsPage.tsx'
import type { Client } from '../../lib/types.ts'

const client = (id: string, name: string, inviteAccepted: boolean): Client => ({
  id,
  name,
  email: `${id}@kund.se`,
  phone: null,
  address: null,
  createdAt: '2026-12-01T10:00:00.000Z',
  inviteAccepted
})

const CLIENTS = [client('c-pending', 'Väntande AB', false), client('c-active', 'Aktiva AB', true)]

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function renderClients(resend: () => Response = () => json(202, { status: 'accepted' })) {
  const posted: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/resend-invite') && init?.method === 'POST') {
        posted.push(new URL(url).pathname)
        return resend()
      }
      if (url.includes('/clients?')) {
        return json(200, { clients: CLIENTS, pagination: { total: 2, limit: 100, offset: 0 } })
      }
      throw new Error(`unexpected request ${url}`)
    })
  )
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={queryClient}>
      <ClientsPage />
    </QueryClientProvider>
  )
  return posted
}

const rowOf = async (name: string) => (await screen.findByText(name)).closest('tr') as HTMLElement

beforeEach(() => {
  vi.restoreAllMocks()
})

describe('ClientsPage — resending an invite', () => {
  test('only a customer who has not signed in since being added gets the marker and the button', async () => {
    renderClients()
    const pending = await rowOf('Väntande AB')
    const active = await rowOf('Aktiva AB')

    expect(within(pending).getByText('Inbjudan ej accepterad')).toBeInTheDocument()
    expect(within(pending).getByRole('button', { name: 'Skicka inbjudan igen' })).toBeInTheDocument()
    expect(within(active).getByText('Accepterad')).toBeInTheDocument()
    expect(within(active).queryByRole('button', { name: 'Skicka inbjudan igen' })).not.toBeInTheDocument()
  })

  test('the button resends for THAT customer, then says it went out — never which kind of email', async () => {
    const posted = renderClients()
    const pending = await rowOf('Väntande AB')
    await userEvent.click(within(pending).getByRole('button', { name: 'Skicka inbjudan igen' }))

    await waitFor(() => expect(posted).toEqual(['/clients/c-pending/resend-invite']))
    expect(await within(pending).findByRole('status')).toHaveTextContent('Inbjudan skickad igen.')
    // Gone after one send: a second click would only spend the hour's budget.
    expect(within(pending).queryByRole('button', { name: 'Skicka inbjudan igen' })).not.toBeInTheDocument()
  })

  test('a 429 is shown in the API\'s own words, and the button stays for later', async () => {
    const message = 'Inbjudan har skickats för många gånger. Försök igen om en timme.'
    renderClients(() =>
      json(429, { error: { code: 'RATE_LIMITED', message, requestId: 'req-1' } })
    )
    const pending = await rowOf('Väntande AB')
    await userEvent.click(within(pending).getByRole('button', { name: 'Skicka inbjudan igen' }))

    expect(await within(pending).findByRole('alert')).toHaveTextContent(message)
    expect(within(pending).getByRole('button', { name: 'Skicka inbjudan igen' })).toBeInTheDocument()
  })
})
