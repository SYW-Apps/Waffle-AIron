import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { validateProject } from '../../src/core/validation.js';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache, saveSpec, saveSystemSpec, workspaceFor } from '../../src/core/specs.js';
import { writeYamlFile } from '../../src/utils/yaml.js';

// ---------------------------------------------------------------------------
// Invariant registry — the HONEST declaration+backing linter. An entity
// declares invariants; its componentClass's write-effect methods must each
// carry a narrative step asserting them. Green means "every write path
// visibly claims the property" — enforcement is never proven here.
// ---------------------------------------------------------------------------

function createTempProject() {
  invalidateSpecCache();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-invariants-test-'));

  const waiDir = path.join(tempDir, '.wai');
  fs.mkdirSync(waiDir);
  fs.writeFileSync(path.join(waiDir, 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0',
    name: 'test-project',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {
      noOverlappingOwnership: true,
      requireOwnedPaths: true,
      metaAgentTags: ['meta'],
      enforceReproducibility: true,
    },
  }));

  const specsDir = path.join(waiDir, 'specs');
  for (const d of ['subsystems', 'components', 'interfaces', 'implementations', 'types']) {
    fs.mkdirSync(path.join(specsDir, d), { recursive: true });
  }

  const stamp = "createdAt: '2026-07-18T10:00:00Z'\nupdatedAt: '2026-07-18T10:00:00Z'";
  const writeSpec = (type: string, name: string, content: string) => {
    const filePath = type === 'system'
      ? path.join(specsDir, '.index.yaml')
      : path.join(specsDir, `${type}s`, `${name}.yaml`);
    fs.writeFileSync(filePath, `${content}\n${stamp}\n`);
  };

  writeSpec('system', 'system', 'schemaVersion: 1.0.0\nname: TestSystem\nvision: testing');
  writeSpec('subsystem', 'sub-a', 'schemaVersion: 1.0.0\nid: sub-a\nname: SubA\ndescription: d\nparentSystem: TestSystem');

  return {
    tempDir,
    writeSpec,
    component: (id: string, type: string, extra = '') =>
      writeSpec('component', id, `schemaVersion: 1.0.0\nid: ${id}\nname: ${id}\ndescription: d\nsubsystem: sub-a\ncomponentType: ${type}\n${extra}`),
    contract: (compId: string, methods: { name: string; effect?: string }[]) =>
      writeSpec('interface', `i${compId}`, [
        'schemaVersion: 1.0.0',
        `id: i${compId}`,
        `name: I${compId}`,
        'description: contract',
        `component: ${compId}`,
        'methods:',
        ...methods.map(m => [
          `  - name: ${m.name}`,
          `    description: ${m.name} does its one thing, carefully and observably`,
          `    signature: "${m.name}(): void"`,
          '    returns: "void"',
          ...(m.effect ? [`    effect: ${m.effect}`] : []),
        ].join('\n')),
      ].join('\n')),
    impl: (compId: string, body: string) =>
      writeSpec('implementation', `impl-${compId}`, `schemaVersion: 1.0.0\nid: impl-${compId}\nname: Impl${compId}\ndescription: impl\ncontract: i${compId}\n${body}`),
    entity: (id: string, extra: string) =>
      writeSpec('type', id, `kind: entity\nid: ${id}\nname: ${id}\ndescription: an entity\nsubsystem: sub-a\n${extra}`),
    activate: () => { vi.spyOn(process, 'cwd').mockReturnValue(tempDir); },
    cleanup: () => {
      invalidateSpecCache();
      vi.restoreAllMocks();
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* win file locks */ }
    },
  };
}

const CODES = ['DUPLICATE_INVARIANT_ID', 'INVARIANT_UNANCHORED', 'UNASSERTED_INVARIANT', 'UNKNOWN_INVARIANT_REF'];
const invariantIssues = (res: { issues: { code: string; specId?: string; message: string; severity: string }[] }) =>
  res.issues.filter(i => CODES.includes(i.code));

const UNIT_INVARIANTS = [
  'componentClass: unit-registry',
  'invariants:',
  '  - id: slug-unique-among-siblings',
  '    description: A unit slug is unique among the children of its parent unit.',
].join('\n');

const ASSERTING_WRITE = (invRef: string) => [
  '  - name: createUnit',
  '    narrative:',
  '      - stepNumber: 1',
  '        description: Reject a slug that collides with any sibling under the target parent',
  '        type: local',
  `        assertsInvariants: [${invRef}]`,
  '      - stepNumber: 2',
  '        description: Persist the unit record',
  '        type: local',
].join('\n');

const SILENT_WRITE = [
  '  - name: createUnit',
  '    narrative:',
  '      - stepNumber: 1',
  '        description: Persist the unit record',
  '        type: local',
].join('\n');

describe('invariant-backing — declaration + assertion, never a proof', () => {
  it('passes when every write method carries an asserting step', () => {
    const proj = createTempProject();
    proj.component('unit-registry', 'Registry');
    proj.contract('unit-registry', [{ name: 'getUnit', effect: 'read' }, { name: 'createUnit', effect: 'write' }]);
    proj.impl('unit-registry', `methods:\n${ASSERTING_WRITE('org-unit.slug-unique-among-siblings')}`);
    proj.entity('org-unit', UNIT_INVARIANTS);
    proj.activate();
    try {
      expect(invariantIssues(validateProject())).toHaveLength(0);
    } finally { proj.cleanup(); }
  });

  it('flags a write method with no asserting step (UNASSERTED_INVARIANT, warning)', () => {
    const proj = createTempProject();
    proj.component('unit-registry', 'Registry');
    proj.contract('unit-registry', [{ name: 'createUnit', effect: 'write' }]);
    proj.impl('unit-registry', `methods:\n${SILENT_WRITE}`);
    proj.entity('org-unit', UNIT_INVARIANTS);
    proj.activate();
    try {
      const found = invariantIssues(validateProject());
      expect(found).toHaveLength(1);
      expect(found[0].code).toBe('UNASSERTED_INVARIANT');
      expect(found[0].severity).toBe('warning');
      expect(found[0].specId).toBe('impl-unit-registry');
      expect(found[0].message).toContain('slug-unique-among-siblings');
      expect(found[0].message).toContain('does not prove enforcement');
    } finally { proj.cleanup(); }
  });

  it('read-effect methods never need assertions', () => {
    const proj = createTempProject();
    proj.component('unit-registry', 'Registry');
    proj.contract('unit-registry', [{ name: 'getUnit', effect: 'read' }, { name: 'createUnit', effect: 'write' }]);
    proj.impl('unit-registry', `methods:\n${ASSERTING_WRITE('org-unit.slug-unique-among-siblings')}\n  - name: getUnit\n    intent: Reads the unit by id from held state and returns it, or null when absent at all.`);
    proj.entity('org-unit', UNIT_INVARIANTS);
    proj.activate();
    try {
      expect(invariantIssues(validateProject())).toHaveLength(0);
    } finally { proj.cleanup(); }
  });

  it('an entity with invariants but no componentClass is unanchored', () => {
    const proj = createTempProject();
    proj.entity('org-unit', [
      'invariants:',
      '  - id: slug-unique-among-siblings',
      '    description: A unit slug is unique among the children of its parent unit.',
    ].join('\n'));
    proj.activate();
    try {
      const found = invariantIssues(validateProject());
      expect(found).toHaveLength(1);
      expect(found[0].code).toBe('INVARIANT_UNANCHORED');
      expect(found[0].message).toContain('componentClass');
    } finally { proj.cleanup(); }
  });

  it('an owning component with no write-effect methods is unanchored (tag the writes)', () => {
    const proj = createTempProject();
    proj.component('unit-registry', 'Registry');
    proj.contract('unit-registry', [{ name: 'createUnit' }]); // no effect tags at all
    proj.impl('unit-registry', `methods:\n${SILENT_WRITE}`);
    proj.entity('org-unit', UNIT_INVARIANTS);
    proj.activate();
    try {
      const found = invariantIssues(validateProject());
      expect(found).toHaveLength(1);
      expect(found[0].code).toBe('INVARIANT_UNANCHORED');
      expect(found[0].message).toContain('effect: write');
    } finally { proj.cleanup(); }
  });

  it('a dangling assertion reference is an error (unknown entity and unknown invariant id)', () => {
    const proj = createTempProject();
    proj.component('unit-registry', 'Registry');
    proj.contract('unit-registry', [{ name: 'createUnit', effect: 'write' }]);
    proj.impl('unit-registry', `methods:\n${ASSERTING_WRITE('org-unit.no-such-invariant')}`);
    proj.entity('org-unit', UNIT_INVARIANTS);
    proj.activate();
    try {
      const found = invariantIssues(validateProject());
      const codes = found.map(i => i.code).sort();
      // the bad ref errors AND the real invariant stays unasserted
      expect(codes).toEqual(['UNASSERTED_INVARIANT', 'UNKNOWN_INVARIANT_REF']);
      const unknown = found.find(i => i.code === 'UNKNOWN_INVARIANT_REF')!;
      expect(unknown.severity).toBe('error');
      expect(unknown.message).toContain('org-unit.no-such-invariant');
    } finally { proj.cleanup(); }
  });

  it('duplicate invariant ids on one entity are an error', () => {
    const proj = createTempProject();
    proj.component('unit-registry', 'Registry');
    proj.contract('unit-registry', [{ name: 'createUnit', effect: 'write' }]);
    proj.impl('unit-registry', `methods:\n${ASSERTING_WRITE('org-unit.slug-unique-among-siblings')}`);
    proj.entity('org-unit', [
      'componentClass: unit-registry',
      'invariants:',
      '  - id: slug-unique-among-siblings',
      '    description: A unit slug is unique among the children of its parent unit.',
      '  - id: slug-unique-among-siblings',
      '    description: duplicated declaration',
    ].join('\n'));
    proj.activate();
    try {
      const found = invariantIssues(validateProject());
      expect(found.map(i => i.code)).toContain('DUPLICATE_INVARIANT_ID');
      expect(found.find(i => i.code === 'DUPLICATE_INVARIANT_ID')!.severity).toBe('error');
    } finally { proj.cleanup(); }
  });

  it('resolves subsystem-qualified references onto the same entity', () => {
    const proj = createTempProject();
    proj.component('unit-registry', 'Registry');
    proj.contract('unit-registry', [{ name: 'createUnit', effect: 'write' }]);
    proj.impl('unit-registry', `methods:\n${ASSERTING_WRITE('sub-a.org-unit.slug-unique-among-siblings')}`);
    proj.entity('org-unit', UNIT_INVARIANTS);
    proj.activate();
    try {
      expect(invariantIssues(validateProject())).toHaveLength(0);
    } finally { proj.cleanup(); }
  });

  it('UNASSERTED_INVARIANT is silenceable per spec via lint.allow', () => {
    const proj = createTempProject();
    proj.component('unit-registry', 'Registry');
    proj.contract('unit-registry', [{ name: 'createUnit', effect: 'write' }]);
    proj.impl('unit-registry', [
      'lint:',
      '  allow:',
      '    - code: UNASSERTED_INVARIANT',
      '      reason: uniqueness is enforced by the backing store schema, asserted in its own spec',
      'methods:',
      SILENT_WRITE,
    ].join('\n'));
    proj.entity('org-unit', UNIT_INVARIANTS);
    proj.activate();
    try {
      expect(invariantIssues(validateProject())).toHaveLength(0);
    } finally { proj.cleanup(); }
  });

  // Stage 3: two entities with one id in ONE project are DUPLICATE_SPEC_ID (the
  // loader keeps the first), so these fixtures give each subsystem's entity its
  // own id — `org-unit` in sub-a, `branch-unit` in sub-b — both declaring the
  // SAME invariant id. The attribution question is unchanged: a write must be
  // credited to its OWN entity's invariant, never cross-matched into the other.
  it('attributes each assertion to the OWN type when two subsystems declare the same invariant id', () => {
    // Each write asserts its own entity's invariant — the rule must credit each
    // assertion to the asserting component's OWN type.
    const proj = createTempProject();
    proj.writeSpec('subsystem', 'sub-b', 'schemaVersion: 1.0.0\nid: sub-b\nname: SubB\ndescription: d\nparentSystem: TestSystem');
    proj.component('a-registry', 'Registry');
    proj.writeSpec('component', 'b-registry', 'schemaVersion: 1.0.0\nid: b-registry\nname: b-registry\ndescription: d\nsubsystem: sub-b\ncomponentType: Registry');
    proj.contract('a-registry', [{ name: 'createUnit', effect: 'write' }]);
    proj.contract('b-registry', [{ name: 'createUnit', effect: 'write' }]);
    const entityIn = (sub: string, componentClass: string) => [
      'kind: entity', `id: ${sub === 'sub-a' ? 'org-unit' : 'branch-unit'}`, `name: ${sub === 'sub-a' ? 'org-unit' : 'branch-unit'}`, 'description: an entity',
      `subsystem: ${sub}`, `componentClass: ${componentClass}`,
      'invariants:',
      '  - id: slug-unique-among-siblings',
      '    description: A unit slug is unique among the children of its parent unit.',
    ].join('\n');
    proj.writeSpec('type', 'org-unit-a', entityIn('sub-a', 'a-registry'));
    proj.writeSpec('type', 'org-unit-b', entityIn('sub-b', 'b-registry'));
    proj.impl('a-registry', `methods:\n${ASSERTING_WRITE('org-unit.slug-unique-among-siblings')}`);
    proj.impl('b-registry', `methods:\n${ASSERTING_WRITE('branch-unit.slug-unique-among-siblings')}`);
    proj.activate();
    try {
      expect(invariantIssues(validateProject())).toHaveLength(0);
    } finally { proj.cleanup(); }
  });

  it('attributes the UNASSERTION to the right implementation when one namespace is silent', () => {
    const proj = createTempProject();
    proj.writeSpec('subsystem', 'sub-b', 'schemaVersion: 1.0.0\nid: sub-b\nname: SubB\ndescription: d\nparentSystem: TestSystem');
    proj.component('a-registry', 'Registry');
    proj.writeSpec('component', 'b-registry', 'schemaVersion: 1.0.0\nid: b-registry\nname: b-registry\ndescription: d\nsubsystem: sub-b\ncomponentType: Registry');
    proj.contract('a-registry', [{ name: 'createUnit', effect: 'write' }]);
    proj.contract('b-registry', [{ name: 'createUnit', effect: 'write' }]);
    const entityIn = (sub: string, componentClass: string) => [
      'kind: entity', `id: ${sub === 'sub-a' ? 'org-unit' : 'branch-unit'}`, `name: ${sub === 'sub-a' ? 'org-unit' : 'branch-unit'}`, 'description: an entity',
      `subsystem: ${sub}`, `componentClass: ${componentClass}`,
      'invariants:',
      '  - id: slug-unique-among-siblings',
      '    description: A unit slug is unique among the children of its parent unit.',
    ].join('\n');
    proj.writeSpec('type', 'org-unit-a', entityIn('sub-a', 'a-registry'));
    proj.writeSpec('type', 'org-unit-b', entityIn('sub-b', 'b-registry'));
    proj.impl('a-registry', `methods:\n${ASSERTING_WRITE('org-unit.slug-unique-among-siblings')}`);
    proj.impl('b-registry', `methods:\n${SILENT_WRITE}`);
    proj.activate();
    try {
      const found = invariantIssues(validateProject());
      expect(found).toHaveLength(1);
      expect(found[0].code).toBe('UNASSERTED_INVARIANT');
      expect(found[0].specId).toBe('impl-b-registry');
    } finally { proj.cleanup(); }
  });

  it("a ref to the OTHER subsystem's entity never satisfies the local one", () => {
    const proj = createTempProject();
    proj.writeSpec('subsystem', 'sub-b', 'schemaVersion: 1.0.0\nid: sub-b\nname: SubB\ndescription: d\nparentSystem: TestSystem');
    proj.component('a-registry', 'Registry');
    proj.writeSpec('component', 'b-registry', 'schemaVersion: 1.0.0\nid: b-registry\nname: b-registry\ndescription: d\nsubsystem: sub-b\ncomponentType: Registry');
    proj.contract('a-registry', [{ name: 'createUnit', effect: 'write' }]);
    proj.contract('b-registry', [{ name: 'createUnit', effect: 'write' }]);
    const entityIn = (sub: string, componentClass: string) => [
      'kind: entity', `id: ${sub === 'sub-a' ? 'org-unit' : 'branch-unit'}`, `name: ${sub === 'sub-a' ? 'org-unit' : 'branch-unit'}`, 'description: an entity',
      `subsystem: ${sub}`, `componentClass: ${componentClass}`,
      'invariants:',
      '  - id: slug-unique-among-siblings',
      '    description: A unit slug is unique among the children of its parent unit.',
    ].join('\n');
    proj.writeSpec('type', 'org-unit-a', entityIn('sub-a', 'a-registry'));
    proj.writeSpec('type', 'org-unit-b', entityIn('sub-b', 'b-registry'));
    proj.impl('a-registry', `methods:\n${ASSERTING_WRITE('sub-a.org-unit.slug-unique-among-siblings')}`);
    // b's write asserts sub-a's invariant explicitly — a resolvable reference
    // (no UNKNOWN_INVARIANT_REF), but it does NOT satisfy sub-b's own entity.
    proj.impl('b-registry', `methods:\n${ASSERTING_WRITE('sub-a.org-unit.slug-unique-among-siblings')}`);
    proj.activate();
    try {
      const found = invariantIssues(validateProject());
      expect(found).toHaveLength(1);
      expect(found[0].code).toBe('UNASSERTED_INVARIANT');
      expect(found[0].specId).toBe('impl-b-registry');
    } finally { proj.cleanup(); }
  });

  it('multiple invariants each need their own assertion on every write method', () => {
    const proj = createTempProject();
    proj.component('unit-registry', 'Registry');
    proj.contract('unit-registry', [{ name: 'createUnit', effect: 'write' }, { name: 'renameUnit', effect: 'write' }]);
    proj.impl('unit-registry', `methods:\n${ASSERTING_WRITE('org-unit.slug-unique-among-siblings')}`); // renameUnit has no narrative at all
    proj.entity('org-unit', [
      'componentClass: unit-registry',
      'invariants:',
      '  - id: slug-unique-among-siblings',
      '    description: A unit slug is unique among the children of its parent unit.',
      '  - id: qualified-name-stable',
      '    description: A unit qualified name always reflects its current ancestor chain.',
    ].join('\n'));
    proj.activate();
    try {
      const found = invariantIssues(validateProject()).filter(i => i.code === 'UNASSERTED_INVARIANT');
      // createUnit misses the second invariant; renameUnit misses both
      expect(found).toHaveLength(3);
    } finally { proj.cleanup(); }
  });
});

describe('invariants inside a chained subproject — ids resolve through the member namespace', () => {
  const now = new Date().toISOString();
  let rootDir: string;
  afterEach(() => {
    setProjectRoot(null);
    invalidateSpecCache();
    if (rootDir) fs.rmSync(rootDir, { recursive: true, force: true });
  });

  /** A child project declared as a member at packages/inventory declaring + asserting its own invariant. */
  function buildChained(asserting: boolean): void {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-inv-chained-'));
    fs.mkdirSync(path.join(rootDir, '.wai', 'specs'), { recursive: true });
    setProjectRoot(rootDir);
    saveSystemSpec({
      schemaVersion: '1.0.0', name: 'root-system', vision: 'v',
      boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now,
    });
    writeYamlFile(path.join(rootDir, '.wai', 'project.yaml'), {
      schemaVersion: '1.0.0', name: 'root-system', members: { inventory: 'packages/inventory' }, createdAt: now, updatedAt: now,
    });

    const childDir = path.join(rootDir, 'packages', 'inventory');
    fs.mkdirSync(path.join(childDir, '.wai', 'specs'), { recursive: true });
    const child = workspaceFor(childDir);
    child.saveSystemSpec({
      schemaVersion: '1.0.0', name: 'inventory-system', vision: 'v',
      boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now,
    });
    child.save('subsystem', {
      id: 'inv-core', name: 'inv-core', description: 'd', parentSystem: 'inventory-system',
      publicInterfaces: [], status: 'complete', createdAt: now, updatedAt: now,
    });
    child.saveComponentSpec({
      id: 'unit-registry', name: 'unit-registry', description: 'd', subsystem: 'inv-core',
      componentType: 'Registry', owns: [], dependsOn: [], status: 'complete', createdAt: now, updatedAt: now,
    });
    child.saveInterfaceSpec({
      id: 'iunit-registry', name: 'IUnitRegistry', description: 'contract', component: 'unit-registry',
      methods: [{
        name: 'createUnit', description: 'creates the unit, carefully and observably',
        signature: 'createUnit(): void', returns: 'void', effect: 'write',
      }],
      status: 'complete', createdAt: now, updatedAt: now,
    });
    child.saveImplementationSpec({
      id: 'unit-registry-impl', name: 'impl', description: 'd', contract: 'iunit-registry',
      methods: [{
        name: 'createUnit',
        narrative: [
          asserting
            ? {
              stepNumber: 1, description: 'Reject a slug that collides with any sibling under the target parent',
              type: 'local', assertsInvariants: ['org-unit.slug-unique-among-siblings'],
            }
            : { stepNumber: 1, description: 'Persist the unit record', type: 'local' },
          { stepNumber: 2, description: 'Done', type: 'return', outcome: 'created' },
        ],
      }],
      status: 'complete', createdAt: now, updatedAt: now,
    });
    child.saveTypeSpec({
      schemaVersion: '1.0.0', kind: 'entity', id: 'org-unit', name: 'OrgUnit', description: 'an entity',
      subsystem: 'inv-core', componentClass: 'unit-registry',
      invariants: [{ id: 'slug-unique-among-siblings', description: 'A unit slug is unique among the children of its parent unit.' }],
      createdAt: now, updatedAt: now,
    });
    invalidateSpecCache();
  }

  it('an asserted invariant in the child anchors and resolves clean from the parent root', () => {
    buildChained(true);
    expect(invariantIssues(validateProject())).toHaveLength(0);
  });

  it('a silent child write is the child\u2019s own UNASSERTED_INVARIANT — judged by its gate, never by the parent\u2019s', () => {
    buildChained(false);
    // The parent's gate never judges a contained member's specs (stage 4).
    expect(invariantIssues(validateProject())).toHaveLength(0);
    setProjectRoot(path.join(rootDir, 'packages', 'inventory'));
    invalidateSpecCache();
    const found = invariantIssues(validateProject());
    expect(found).toHaveLength(1);
    expect(found[0].code).toBe('UNASSERTED_INVARIANT');
    expect(found[0].specId).toBe('unit-registry-impl');
  });

  /** The parent's own component of the child owner's id, writing without a word about the child's entity. */
  function addParentNamesake(): void {
    const ws = workspaceFor(rootDir);
    ws.save('subsystem', {
      id: 'root-core', name: 'root-core', description: 'd', parentSystem: 'root-system',
      publicInterfaces: [], status: 'complete', createdAt: now, updatedAt: now,
    });
    ws.saveComponentSpec({
      id: 'unit-registry', name: 'unit-registry', description: 'd', subsystem: 'root-core',
      componentType: 'Registry', owns: [], dependsOn: [], status: 'complete', createdAt: now, updatedAt: now,
    });
    ws.saveInterfaceSpec({
      id: 'iunit-registry', name: 'IUnitRegistry', description: 'contract', component: 'unit-registry',
      methods: [{
        name: 'createUnit', description: 'creates the unit, carefully and observably',
        signature: 'createUnit(): void', returns: 'void', effect: 'write',
      }],
      status: 'complete', createdAt: now, updatedAt: now,
    });
    ws.saveImplementationSpec({
      id: 'unit-registry-impl', name: 'impl', description: 'd', contract: 'iunit-registry',
      methods: [{
        name: 'createUnit',
        narrative: [
          { stepNumber: 1, description: 'Persist the unit record', type: 'local' },
          { stepNumber: 2, description: 'Done', type: 'return', outcome: 'created' },
        ],
      }],
      status: 'complete', createdAt: now, updatedAt: now,
    });
    invalidateSpecCache();
  }

  it('never holds this project\u2019s own component to another project\u2019s entity that names an owner of the same id', () => {
    buildChained(true);
    addParentNamesake();
    expect(invariantIssues(validateProject())).toHaveLength(0);
  });
});
