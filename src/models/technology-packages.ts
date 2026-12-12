/**
 * external_system.packages — the package names the code twin of the leakage rule
 * (EXTERNAL_LEAKAGE_IN_CODE) compares an import's package name with.
 *
 * A design names a technology the way people say it (`postgres`), while the
 * code imports its driver (`pg`). Comparing only the declared tokens left the
 * code fence inert on an ordinary design, so this module carries a CURATED,
 * DOCUMENTED table of the common packages each technology is known by, keyed by
 * the technology's usual spellings. It is deliberately short: a package belongs
 * here only when importing it can mean nothing BUT that technology. An HTTP
 * client (fetch, axios, got, undici) is never a technology — it is how an
 * Adapter reaches anything — so no entry names one.
 *
 * Extending it takes no code change: a catalogue entry's own `matches` and
 * `packages` add to it, and a loaded pack contributes packages per entry id
 * (an extension pack's `externalSystemPackages`).
 */
import { externalSystemTokens, isRuntimeSystem, type ExternalSystem } from './external-systems.js';

/** The common packages of one technology. */
export interface TechnologyPackageEntry {
  /** The names a design writes the technology under, lower-case. */
  names: readonly string[];
  /** The packages importing which means that technology. */
  packages: readonly string[];
}

/**
 * The built-in table. Documented in docs/cli.md ("Technologies and their
 * packages"); keep the two in step.
 */
export const TECHNOLOGY_PACKAGES: readonly TechnologyPackageEntry[] = [
  { names: ['postgres', 'postgresql', 'pg'], packages: ['pg', 'postgres', 'pg-promise', '@neondatabase/serverless', '@vercel/postgres'] },
  { names: ['mysql', 'mariadb'], packages: ['mysql2', 'mysql', 'mariadb'] },
  { names: ['redis', 'valkey'], packages: ['redis', 'ioredis', '@redis/client'] },
  { names: ['mongodb', 'mongo'], packages: ['mongodb', 'mongoose'] },
  { names: ['sqlite', 'sqlite3'], packages: ['better-sqlite3', 'sqlite3', 'sqlite'] },
  { names: ['kafka'], packages: ['kafkajs', 'node-rdkafka'] },
  { names: ['rabbitmq', 'amqp'], packages: ['amqplib', 'amqp-connection-manager'] },
];

/** The fused, lower-case form an entry id or name is looked up by ("PostgreSQL" and "postgre-sql" alike). */
const lookupKey = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, '');

/** Whether a row of the built-in table is the entry's: the entry's id or name names the row, fused and lower-cased. */
export function claimsTechnologyRow(entry: Pick<ExternalSystem, 'id' | 'name'>, row: TechnologyPackageEntry): boolean {
  const keys = new Set([lookupKey(entry.id), lookupKey(entry.name)]);
  return row.names.some((n) => keys.has(lookupKey(n)));
}

/** Whether packages a loaded pack contributes under this id are the entry's: the id names the entry, fused and lower-cased. */
export function claimsContribution(entry: Pick<ExternalSystem, 'id'>, contributedId: string): boolean {
  return lookupKey(contributedId) === lookupKey(entry.id);
}

/**
 * external_system.packages — the entry's tokens and its own `packages`, then the
 * built-in table's packages for its id or name, then the packages `contributed`
 * lists under its id (what loaded packs contribute, keyed by entry id),
 * lower-cased and de-duplicated in that order. A runtime entry answers none: a
 * working library the whole codebase uses is policed nowhere, in code as in the
 * design. Pure: the contributions are handed in.
 */
export function externalSystemPackages(entry: ExternalSystem, contributed: Readonly<Record<string, readonly string[]>> = {}): string[] {
  if (isRuntimeSystem(entry)) return [];
  const out = new Set<string>([...externalSystemTokens(entry), ...(entry.packages ?? [])].map((t) => t.toLowerCase()));
  for (const known of TECHNOLOGY_PACKAGES) {
    if (claimsTechnologyRow(entry, known)) for (const p of known.packages) out.add(p);
  }
  for (const [id, packages] of Object.entries(contributed)) {
    if (claimsContribution(entry, id)) for (const p of packages) out.add(p.toLowerCase());
  }
  return [...out];
}
