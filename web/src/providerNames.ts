import { useMemo } from 'react';
import { get } from './api';
import { useAsync } from './ui';
import type { IdentityProviderListing } from './types';

/** Provider id -> display name, from the admin identity-provider listing. Empty until loaded or when unreadable. */
export function useProviderNames(): Record<string, string> {
  const providers = useAsync<{ providers: IdentityProviderListing[] }>(
    () => get<{ providers: IdentityProviderListing[] }>('/web/admin/providers').catch(() => ({ providers: [] })),
    [],
    ['providers'],
  );
  return useMemo(() => {
    const names: Record<string, string> = {};
    for (const l of providers.data?.providers ?? []) {
      if (l.provider?.id) names[l.provider.id] = l.provider.displayName || l.provider.id;
    }
    return names;
  }, [providers.data]);
}
