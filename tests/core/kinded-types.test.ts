import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { validateProject } from '../../src/core/validation.js';
import { invalidateSpecCache, loadTypeSpec, saveSpec, saveSystemSpec } from '../../src/core/specs.js';
import { renameField } from '../../src/core/provision.js';
import { exportDesign } from '../../src/core/design-export.js';
import { contentDigest } from '../../src/models/surface-references.js';
import { SurfaceSnapshotSchema } from '../../src/models/specs.js';
import { typeMappingFor } from '../../src/models/type-dialects.js';
import { setProjectRoot } from '../../src/utils/fs.js';
import type { SubsystemSpec, TypeSpec } from '../../src/models/index.js';

// ---------------------------------------------------------------------------
// Kinded value-objects: a discriminator naming an enum field, and a per-field
// `when` listing the kinds that carry it (kinded-types rule, type-shape
// conformance, design export, rename-field).
// ---------------------------------------------------------------------------

function createTempProject() {
  invalidateSpecCache();
  const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-kinded-')));
  const waiDir = path.join(tempDir, '.wai');
  fs.mkdirSync(waiDir);
  fs.writeFileSync(path.join(waiDir, 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', name: 'test-project', targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }], rules: {},
  }));
  const specsDir = path.join(waiDir, 'specs');
  for (const d of ['subsystems', 'components', 'interfaces', 'implementations', 'types']) {
    fs.mkdirSync(path.join(specsDir, d), { recursive: true });
  }
  const stamp = "createdAt: '2026-12-05T10:00:00Z'\nupdatedAt: '2026-12-05T10:00:00Z'";
  const writeSpec = (type: string, name: string, content: string) => {
    const filePath = type === 'system' ? path.join(specsDir, '.index.yaml') : path.join(specsDir, `${type}s`, `${name}.yaml`);
    fs.writeFileSync(filePath, `${content}\n${stamp}\n`);
  };
  writeSpec('system', 'system', 'schemaVersion: 1.0.0\nname: TestSystem\nvision: testing');
  writeSpec('subsystem', 'sub-a', 'schemaVersion: 1.0.0\nid: sub-a\nname: SubA\ndescription: d\nparentSystem: TestSystem');
  writeSpec('type', 'event-kind', 'kind: enum\nid: event-kind\nname: EventKind\nsubsystem: sub-a\ndescription: What happened.\nfields: []\nmethods: []\nvalues:\n  - { name: picked }\n  - { name: delivered }\n  - { name: returned }');
  return {
    tempDir,
    type: (id: string, body: string) => writeSpec('type', id, `kind: value-object\nid: ${id}\nname: ${id}\nsubsystem: sub-a\ndescription: d\nmethods: []\n${body}`),
    source: (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(tempDir, rel)), { recursive: true });
      fs.writeFileSync(path.join(tempDir, rel), text);
    },
    activate: () => { vi.spyOn(process, 'cwd').mockReturnValue(tempDir); },
    cleanup: () => {
      invalidateSpecCache();
      vi.restoreAllMocks();
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* win file locks */ }
    },
  };
}

let proj: ReturnType<typeof createTempProject> | undefined;
afterEach(() => { proj?.cleanup(); proj = undefined; setProjectRoot(null); });

const FIELDS_OK = 'discriminator: kind\nfields:\n  - { name: kind, type: event-kind }\n  - { name: at, type: string }\n  - { name: signedBy, type: string, when: [delivered] }';
const invalid = (body: string) => {
  proj = createTempProject();
  proj.type('shipment-event', body);
  proj.activate();
  return validateProject().issues.filter(i => i.code === 'KINDED_TYPE_INVALID');
};

describe('kinded-types rule: KINDED_TYPE_INVALID', () => {
  it('a valid kinded type (a unit kind carrying only the shared fields) has no finding', () => {
    expect(invalid(FIELDS_OK)).toEqual([]);
  });

  it('a when on a type that names no discriminator', () => {
    const found = invalid('fields:\n  - { name: kind, type: event-kind }\n  - { name: signedBy, type: string, when: [delivered] }');
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('names no discriminator');
  });

  it('a discriminator on an entity', () => {
    proj = createTempProject();
    proj.type('shipment-event', FIELDS_OK);
    fs.writeFileSync(path.join(proj.tempDir, '.wai/specs/types/shipment-event.yaml'), fs.readFileSync(path.join(proj.tempDir, '.wai/specs/types/shipment-event.yaml'), 'utf8').replace('kind: value-object', 'kind: entity'));
    proj.activate();
    const found = validateProject().issues.filter(i => i.code === 'KINDED_TYPE_INVALID');
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('only a value-object');
  });

  it('a discriminator beside holds', () => {
    const found = invalid('holds: string\ndiscriminator: kind');
    expect(found.some(i => i.message.includes('holds'))).toBe(true);
  });

  it('a discriminator naming no field', () => {
    const found = invalid('discriminator: nothing\nfields:\n  - { name: kind, type: event-kind }');
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('names no field');
  });

  it('a discriminator field not typed by an enum', () => {
    const found = invalid('discriminator: kind\nfields:\n  - { name: kind, type: string }');
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('not an enum type');
  });

  it('the discriminator field itself carrying when', () => {
    const found = invalid('discriminator: kind\nfields:\n  - { name: kind, type: event-kind, when: [picked] }');
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('carries when');
  });

  it('a when value that is no value of the enum names the values', () => {
    const found = invalid('discriminator: kind\nfields:\n  - { name: kind, type: event-kind }\n  - { name: signedBy, type: string, when: [lost] }');
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('picked, delivered, returned');
  });
});

describe('type-shape conformance on a kinded type', () => {
  const sourceFor = (shape: string) => {
    proj = createTempProject();
    proj.type('shipment-event', `sourcePath: src/event.ts\nsymbol: ShipmentEvent\n${FIELDS_OK}`);
    proj.source('src/event.ts', shape);
    proj.activate();
    return validateProject().issues;
  };

  it('a shape lacking the when field is no UNREALIZED_TYPE_FIELD, and a missing shared field still fires', () => {
    const lacking = sourceFor("export type EventKind = 'picked' | 'delivered' | 'returned';\nexport interface ShipmentEvent { kind: EventKind; at: string; }\n");
    expect(lacking.filter(i => i.code === 'UNREALIZED_TYPE_FIELD')).toEqual([]);
    const missingShared = sourceFor("export type EventKind = 'picked' | 'delivered' | 'returned';\nexport interface ShipmentEvent { kind: EventKind; }\n");
    const fired = missingShared.filter(i => i.code === 'UNREALIZED_TYPE_FIELD');
    expect(fired).toHaveLength(1);
    expect(fired[0].message).toContain('"at"');
    expect(fired[0].message).not.toContain('"signedBy"');
  });

  it('a when field optional in the code is no TYPE_FIELD_OPTIONALITY', () => {
    const issues = sourceFor("export type EventKind = 'picked' | 'delivered' | 'returned';\nexport interface ShipmentEvent { kind: EventKind; at: string; signedBy?: string; }\n");
    expect(issues.filter(i => i.code === 'TYPE_FIELD_OPTIONALITY')).toEqual([]);
  });
});

describe('design export, dialects and rename-field', () => {
  const now = '2026-12-05T10:00:00.000Z';

  function kindedProject(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-kinded-rename-'));
    fs.mkdirSync(path.join(dir, '.wai', 'specs'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.wai', 'project.yaml'), JSON.stringify({ schemaVersion: '1.0.0', name: 'sys', targets: [], rules: {}, createdAt: now, updatedAt: now }));
    setProjectRoot(dir);
    saveSystemSpec({ schemaVersion: '1.0.0', name: 'sys', vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
    saveSpec('subsystem', { id: 'ship', name: 'ship', description: 'd', parentSystem: 'sys', publicInterfaces: [], trustedLinks: [], createdAt: now, updatedAt: now } as SubsystemSpec);
    saveSpec('type', { kind: 'enum', id: 'event-kind', name: 'EventKind', subsystem: 'ship', fields: [], methods: [], values: [{ name: 'picked' }, { name: 'delivered' }], createdAt: now, updatedAt: now } as TypeSpec);
    saveSpec('type', {
      kind: 'value-object', id: 'shipment-event', name: 'ShipmentEvent', subsystem: 'ship', discriminator: 'kind',
      fields: [{ name: 'kind', type: 'event-kind', optional: false }, { name: 'signedBy', type: 'string', optional: false, when: ['delivered'] }],
      methods: [], createdAt: now, updatedAt: now,
    } as TypeSpec);
    invalidateSpecCache();
    setProjectRoot(dir);
    return dir;
  }

  it('the design export carries the discriminator and each field when', () => {
    const dir = kindedProject();
    try {
      const out = exportDesign();
      const type = out.types.find(t => t.key.endsWith('shipment-event'))!;
      expect(type.discriminator).toBe('kind');
      expect(type.fields.find(f => f.name === 'signedBy')!.when).toEqual(['delivered']);
      expect(type.fields.find(f => f.name === 'kind')!.when).toBeUndefined();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('renaming the discriminator field updates the discriminator', () => {
    const dir = kindedProject();
    try {
      renameField('shipment-event', 'kind', 'status');
      const stored = loadTypeSpec('shipment-event')!;
      expect(stored.discriminator).toBe('status');
      expect(stored.fields[0]).toMatchObject({ name: 'status', previousNames: ['kind'] });
      expect(stored.fields[1].when).toEqual(['delivered']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('every dialect table says how a kinded value-object is written', () => {
    expect(typeMappingFor('typescript')!.join('\n')).toContain('a kinded value-object → a union discriminated by its discriminator field');
    expect(typeMappingFor('python')!.join('\n')).toContain('a kinded value-object → a class per kind');
    expect(typeMappingFor('rust')!.join('\n')).toContain('a kinded value-object → an enum with data, a variant per kind');
  });
});

describe('surface digest', () => {
  const snapshot = (when: string[] | undefined, discriminator?: string) => SurfaceSnapshotSchema.parse({
    projectName: 'ship', origin: 'generated', generatedAt: '2026-12-05T10:00:00.000Z',
    types: [{
      id: 'shipment-event', name: 'ShipmentEvent', kind: 'value-object',
      ...(discriminator ? { discriminator } : {}),
      fields: [{ name: 'kind', type: 'string' }, { name: 'signedBy', type: 'string', ...(when ? { when } : {}) }],
    }],
  });

  it('a field when, and the discriminator, enter the digest; the order of the kinds does not', () => {
    const plain = contentDigest(snapshot(undefined));
    expect(contentDigest(snapshot(['delivered']))).not.toBe(plain);
    expect(contentDigest(snapshot(['delivered', 'returned']))).toBe(contentDigest(snapshot(['returned', 'delivered'])));
    expect(contentDigest(snapshot(['delivered'], 'kind'))).not.toBe(contentDigest(snapshot(['delivered'])));
  });
});
