import { describe, it, expect } from 'vitest';
import {
  ExternalSystemSchema,
  externalSystemPackages,
  externalSystemProblems,
  externalSystemTokens,
  externalSystemVersion,
  implementationReaches,
  readReach,
  reachText,
  sameExternalSystem,
  type ExternalSystem,
} from '../../src/models/index.js';

const entry = (extra: Partial<ExternalSystem> = {}): ExternalSystem => ({ id: 'postnl', name: 'PostNL Shipping API', kind: 'api', ...extra });

describe('external_reach', () => {
  it('reads an id, and an id with a version', () => {
    expect(readReach('sqlite')).toEqual({ system: 'sqlite' });
    expect(readReach('postnl@v5')).toEqual({ system: 'postnl', version: 'v5' });
  });

  it('trims both halves and splits on the first @ only', () => {
    expect(readReach(' postnl @ v5@beta ')).toEqual({ system: 'postnl', version: 'v5@beta' });
  });

  it('never fails: an empty id or version is left to the rule that resolves it', () => {
    expect(readReach('')).toEqual({ system: '' });
    expect(readReach('@v1')).toEqual({ system: '', version: 'v1' });
    expect(readReach('postnl@')).toEqual({ system: 'postnl', version: '' });
  });

  it('writes back what it read', () => {
    for (const text of ['sqlite', 'postnl@v5', 'a@b']) expect(reachText(readReach(text))).toBe(text);
  });

  it('implementation_spec.externalReaches reads every declared reach in order, none when there are none', () => {
    expect(implementationReaches({ reaches: ['b', 'a@v2'] })).toEqual([{ system: 'b' }, { system: 'a', version: 'v2' }]);
    expect(implementationReaches({})).toEqual([]);
  });
});

describe('external_system', () => {
  it('tokens are its matches when it declares them, else its id alone', () => {
    expect(externalSystemTokens(entry())).toEqual(['postnl']);
    expect(externalSystemTokens(entry({ matches: ['postnl-sdk', 'ParcelApi'] }))).toEqual(['postnl-sdk', 'ParcelApi']);
  });

  it('looks a version up by its exact label', () => {
    const e = entry({ versions: [{ id: 'v4', status: 'deprecated' }, { id: 'v5' }] });
    expect(externalSystemVersion(e, 'v4')?.status).toBe('deprecated');
    expect(externalSystemVersion(e, 'V4')).toBeUndefined();
    expect(externalSystemVersion(entry(), 'v1')).toBeUndefined();
  });

  it('the schema is strict: a misspelt key is refused, not dropped', () => {
    expect(ExternalSystemSchema.safeParse({ id: 'x1', name: 'X', kind: 'api', match: ['x'] }).success).toBe(false);
    expect(ExternalSystemSchema.safeParse({ id: 'x1', name: 'X', kind: 'cloud' }).success).toBe(false);
    expect(ExternalSystemSchema.safeParse({ id: 'x1', name: 'X', kind: 'tool' }).success).toBe(true);
  });

  it('judges the id form, short tokens and duplicate version labels', () => {
    expect(externalSystemProblems(entry())).toEqual([]);
    expect(externalSystemProblems(entry({ id: 'PostNL' }))).toHaveLength(1);
    expect(externalSystemProblems(entry({ matches: ['pg', 'a-b'] }))).toHaveLength(2);
    expect(externalSystemProblems(entry({ versions: [{ id: 'v1' }, { id: 'v1' }] }))).toHaveLength(1);
  });

  it('sameExternalSystem ignores key order and compares everything else', () => {
    expect(sameExternalSystem(entry({ docs: 'd' }), { docs: 'd', kind: 'api', name: 'PostNL Shipping API', id: 'postnl' })).toBe(true);
    expect(sameExternalSystem(entry(), entry({ docs: 'd' }))).toBe(false);
  });
});

describe('external_system.packages', () => {
  it('lists the tokens and the entry\'s own packages first, lower-cased', () => {
    expect(externalSystemPackages(entry({ matches: ['PostNL-SDK'], packages: ['@PostNL/Client'] }))).toEqual(['postnl-sdk', '@postnl/client']);
  });

  it('adds the built-in table\'s packages for its id, and for its name', () => {
    expect(externalSystemPackages({ id: 'postgres', name: 'Postgres', kind: 'library' })).toEqual(expect.arrayContaining(['postgres', 'pg', 'pg-promise']));
    const byName = externalSystemPackages({ id: 'main-db', name: 'PostgreSQL', kind: 'library' });
    expect(byName).toEqual(expect.arrayContaining(['pg', 'main-db']));
    expect(externalSystemPackages({ id: 'sqlite', name: 'SQLite', kind: 'library' })).toContain('better-sqlite3');
  });

  it('never names an HTTP client', () => {
    const all = externalSystemPackages({ id: 'redis', name: 'Redis', kind: 'library' });
    for (const client of ['fetch', 'axios', 'got', 'undici']) expect(all).not.toContain(client);
  });

  it('adds what loaded packs contribute under its id, matched ignoring case and punctuation', () => {
    const packages = externalSystemPackages(entry(), { PostNL: ['PostNL-Node'], other: ['nope'] });
    expect(packages).toContain('postnl-node');
    expect(packages).not.toContain('nope');
  });

  it('de-duplicates', () => {
    const packages = externalSystemPackages({ id: 'redis', name: 'Redis', kind: 'library', packages: ['ioredis'] }, { redis: ['redis', 'IORedis'] });
    expect(packages.filter((p) => p === 'ioredis')).toHaveLength(1);
    expect(packages.filter((p) => p === 'redis')).toHaveLength(1);
  });
});
