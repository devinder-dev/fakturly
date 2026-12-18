// organization.ts — the admin's own company, fetched once and shared.
//
// The sidebar, the settings page and the new-invoice form all need it; one
// query key means one request, and a save on the settings page updates all
// three at once.

import { useQuery } from '@tanstack/react-query'
import { api } from './api.ts'
import { useAuth } from './auth.tsx'
import type { Organization } from './types.ts'

export const ORGANIZATION_KEY = ['organization'] as const

/**
 * Only an admin has an organization. A customer's token carries none (they
 * may buy from several sellers), and GET /organization answers them 403 —
 * so for them the query never runs.
 */
export function useOrganization() {
  const { user } = useAuth()
  return useQuery({
    queryKey: ORGANIZATION_KEY,
    queryFn: async () => (await api.get<{ organization: Organization }>('/organization')).organization,
    enabled: user?.role === 'ADMIN',
    // Company details change rarely, and only through this app.
    staleTime: 5 * 60_000
  })
}
