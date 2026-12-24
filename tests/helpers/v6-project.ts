import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { captureApprovedSpecs } from '../../src/core/approval.js';
import { computeApprovalId } from '../../src/core/validation.js';
import { writeYamlFile } from '../../src/utils/yaml.js';
import * as crypto from 'crypto';
import { canonicalize, compareOrdinal } from '../../src/utils/canonical-json.js';
import { loadProjectExtensions } from '../../src/core/extensions.js';

/**
 * The `packs` gate part wairon 6 recorded (gate_identity.parts): the loaded
 * packs by name, version and scope with the doctrine they contributed, digested
 * in wairon 6's projection. Taken from the packs as they load at the bound root;
 * wairon's own shipped packs are not among them (wairon 6 did not load them).
 */
export function v6PacksPart(): string {
  const loaded = loadProjectExtensions();
  const byKey = <T>(items: T[], key: (item: T) => string): T[] => [...items].sort((a, b) => compareOrdinal(key(a), key(b)));
  const installed = loaded.packs.filter((p) => p.scope !== 'builtin');
  const names = new Set(installed.map((p) => p.name));
  const profiles: Record<string, unknown> = {};
  const languages: Record<string, { unsupportedFlow: Record<string, string> }> = {};
  const guarantees = new Set<string>();
  const rules: { name: string; codes: string[] }[] = [];
  for (const pack of installed) {
    const c = loaded.contributions[pack.name];
    if (!c) continue;
    Object.assign(profiles, c.profiles);
    for (const [lang, def] of Object.entries(c.languages)) {
      const key = lang.toLowerCase();
      languages[key] = { unsupportedFlow: { ...languages[key]?.unsupportedFlow, ...def.unsupportedFlow } };
    }
    for (const g of c.guarantees) guarantees.add(g);
    for (const r of c.rules) rules.push({ name: r.name, codes: r.codes.map((x) => x.code).sort() });
  }
  return crypto.createHash('sha256').update(canonicalize({
    packs: byKey(installed.map((p) => ({ name: p.name, version: p.version ?? null, scope: p.scope })), (p) => `${p.name}@${p.version ?? ''}#${p.scope}`),
    profiles,
    languages,
    patterns: byKey(loaded.patterns.filter((p) => names.has(p.pack)).map((p) => ({ id: p.id, version: p.version, pack: p.pack })), (p) => `${p.pack}/${p.id}@${p.version}`),
    guarantees: [...guarantees].sort(),
    assertions: byKey(loaded.assertions.filter((a) => names.has(a.pack)).map((a) => ({ ...a })), (a) => a.fullCode),
    rules: byKey(rules, (r) => r.name),
  })).digest('hex');
}

// ---------------------------------------------------------------------------
// A project as wairon 6 left it, on a real temp directory: a project.yaml (no
// stamp unless asked), a one-subsystem spec tree, and a format-3 lock record
// whose per-spec digests and gate parts are taken from the tree as it stands,
// so the v6-to-v7 step can prove them unchanged.
// ---------------------------------------------------------------------------

const now = '2026-11-01T00:00:00.000Z';

/** A fresh, real temp directory. */
export function tempRoot(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** The project.yaml of a project; `extra` is merged in (members, externals, extensions). */
export function projectYaml(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: '1.0.0', id, name: id, targets: [], rules: {}, extensions: { packs: [], useGlobalPacks: false },
    createdAt: now, updatedAt: now, ...extra,
  };
}

/** Write one project at a root: its project.yaml and a system with one subsystem and one component. */
export function writeProject(root: string, id: string, extra: Record<string, unknown> = {}): void {
  writeYamlFile(path.join(root, '.wai', 'project.yaml'), projectYaml(id, extra));
  const put = (rel: string, doc: Record<string, unknown>): void => writeYamlFile(path.join(root, '.wai', 'specs', ...rel.split('/')), doc);
  put('.index.yaml', { schemaVersion: '1.0.0', name: id, vision: `the ${id} system`, boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
  put(`${id}-core/.index.yaml`, {
    id: `${id}-core`, name: `${id}-core`, description: 'the core', parentSystem: id, publicInterfaces: [], trustedLinks: [],
    status: 'complete', createdAt: now, updatedAt: now,
  });
  put(`${id}-core/${id}-orch/.index.yaml`, {
    id: `${id}-orch`, name: `${id}-orch`, description: 'the orchestrator', subsystem: `${id}-core`, componentType: 'Orchestrator',
    owns: [], dependsOn: [], status: 'complete', createdAt: now, updatedAt: now,
  });
}

/** What the lock a v6 record certified is made of. */
export interface V6LockOptions {
  /** Defaults to 3. */
  format?: number | null;
  /** Leave the per-spec digests as the tree gives them (default) or replace them. */
  specs?: Record<string, string>;
  /** `design` (default) or an older reading. */
  specsReading?: string;
  /** Omit the gate parts. */
  noGateParts?: boolean;
  /** Replace a gate part's digest. */
  tamperPart?: { name: string; digest: string };
  lockedBy?: unknown;
}

/** The format-3 lock record of the project at a root, taken from the tree as it stands. Returns it. */
export function writeV6Lock(root: string, options: V6LockOptions = {}): Record<string, unknown> {
  setProjectRoot(root);
  invalidateSpecCache();
  let record: Record<string, unknown>;
  try {
    const identity = computeApprovalId();
    const gateParts: Record<string, string> = { ...(identity.parts ?? {}), packs: v6PacksPart(), release: 'abc' };
    if (options.tamperPart) gateParts[options.tamperPart.name] = options.tamperPart.digest;
    record = {
      ...(options.format === null ? {} : { format: options.format ?? 3 }),
      stateId: { algorithm: 'sha256+design+gate+release', digest: 'a'.repeat(64) },
      lockedAt: now,
      lockedBy: options.lockedBy ?? { id: 'approver', source: 'git' },
      validatorVersion: '6.7.4',
      validationResult: { valid: true, errors: 0, warnings: 0, notices: 0 },
      status: 'ready',
      specs: options.specs ?? captureApprovedSpecs(root),
      specsReading: options.specsReading ?? 'design',
      ...(options.noGateParts ? {} : { gateParts }),
      members: { kid: { stateId: { algorithm: 'x', digest: 'y' } } },
      reexpressed: { at: now },
    };
  } finally {
    setProjectRoot(null);
    invalidateSpecCache();
  }
  fs.writeFileSync(path.join(root, '.wai', 'lock.json'), JSON.stringify(record, null, 2) + '\n');
  return record;
}

/** The lock record file of a root, parsed. */
export function readLockJson(root: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(root, '.wai', 'lock.json'), 'utf8')) as Record<string, unknown>;
}
