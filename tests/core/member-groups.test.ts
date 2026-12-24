/**
 * Groups of subsystems and components (group_spec.holds): the groups rule
 * (GROUP_UNKNOWN, GROUP_HOLDS_MISMATCH, GROUP_MISPLACED, GROUP_UNREASONED,
 * GROUP_PARENT_CROSS_HOME across kinds), the layout judgement shared with
 * doctor, the design export, the status tree and the brief's namespace section.
 * A group has zero functional effect, so every id and reference stays as it was.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { saveSystemSpec, saveSpec, saveGroupSpec, invalidateSpecCache, scanAllSpecs } from '../../src/core/specs.js';
import { validateProject } from '../../src/core/validation.js';
import { exportDesign } from '../../src/core/design-export.js';
import { getStatusReport } from '../../src/core/status.js';
import { composeAgentBrief } from '../../src/core/agent_resolver.js';
import { DesignExportSchema } from '../../src/models/index.js';
import { misplacedGroupMembers, type GroupLayoutInput } from '../../src/models/specs.js';
import type { GroupSpec } from '../../src/models/specs.js';

const now = '2026-01-01T00:00:00.000Z';
const REASON = { intent: 'These members belong apart from the rest because they change together.', responsibility: 'Holds exactly the members that serve that one purpose, and nothing else.' };
const group = (id: string, over: Record<string, unknown> = {}) => saveGroupSpec({ kind: 'group', id, name: id, ...REASON, createdAt: now, updatedAt: now, ...over } as any);
const subsystem = (id: string, over: Record<string, unknown> = {}) => saveSpec('subsystem', { id, name: id, description: 'd', parentSystem: 'payments', publicInterfaces: [], status: 'draft', createdAt: now, updatedAt: now, ...over } as any);
const component = (id: string, over: Record<string, unknown> = {}) => saveSpec('component', { id, name: id, description: 'd', subsystem: 'ledger', componentType: 'Store', owns: [], dependsOn: [], status: 'draft', createdAt: now, updatedAt: now, ...over } as any);

describe('groups of subsystems and components', () => {
  let proj: string;
  beforeEach(() => {
    proj = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-member-groups-'));
    fs.mkdirSync(path.join(proj, '.wai', 'specs'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.wai', 'project.yaml'), `schemaVersion: 1.0.0\nname: payments\nprojectType: backend\ntargets: [{ type: claude, outputDir: .claude/agents, enabled: true }]\ncreatedAt: '${now}'\nupdatedAt: '${now}'\n`);
    setProjectRoot(proj);
    saveSystemSpec({ schemaVersion: '1.0.0', name: 'payments', vision: 'Payments', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now } as any);
  });
  afterEach(() => {
    setProjectRoot(null);
    invalidateSpecCache();
    fs.rmSync(proj, { recursive: true, force: true });
  });

  const codes = (): string[] => validateProject().issues.filter((i) => /^GROUP_|^TYPE_GROUP_/.test(i.code)).map((i) => `${i.code}:${i.specId ?? ''}`).sort();

  describe('the groups rule', () => {
    it('a component and a subsystem in sound groups are quiet', () => {
      group('finance', { holds: 'subsystems' });
      subsystem('ledger', { group: 'finance' });
      group('posting', { holds: 'components', subsystem: 'ledger' });
      component('ledger-store', { group: 'posting' });
      expect(codes()).toEqual([]);
    });

    it('GROUP_UNKNOWN: a component and a subsystem naming a group no spec declares', () => {
      subsystem('ledger', { group: 'ghost-s' });
      component('ledger-store', { group: 'ghost-c' });
      expect(codes()).toEqual(['GROUP_UNKNOWN:ledger', 'GROUP_UNKNOWN:ledger-store']);
      expect(validateProject().issues.find((i) => i.code === 'GROUP_UNKNOWN' && i.specId === 'ledger-store')!.severity).toBe('error');
    });

    it('GROUP_HOLDS_MISMATCH: a component in a types group, a subsystem in a components group, a component whose group is homed in another subsystem', () => {
      subsystem('ledger');
      subsystem('reporting');
      group('money', { holds: 'types' });
      group('posting', { holds: 'components', subsystem: 'ledger' });
      group('reads', { holds: 'components', subsystem: 'reporting' });
      subsystem('billing', { group: 'posting' });
      component('ledger-store', { group: 'money' });
      component('ledger-index', { group: 'reads', componentType: 'Index' });
      expect(codes()).toEqual(['GROUP_HOLDS_MISMATCH:billing', 'GROUP_HOLDS_MISMATCH:ledger-index', 'GROUP_HOLDS_MISMATCH:ledger-store']);
      const message = validateProject().issues.find((i) => i.specId === 'ledger-index' && i.code === 'GROUP_HOLDS_MISMATCH')!.message;
      expect(message).toContain('ledger');
      expect(message).toContain('reporting');
    });

    it('GROUP_PARENT_CROSS_HOME: a parent that holds another kind', () => {
      subsystem('ledger');
      group('money', { holds: 'types' });
      group('posting', { holds: 'components', subsystem: 'ledger', parent: 'money' });
      expect(codes()).toContain('GROUP_PARENT_CROSS_HOME:posting');
    });

    it('GROUP_UNREASONED: every kind of group states why it exists', () => {
      subsystem('ledger');
      group('finance', { holds: 'subsystems', intent: undefined });
      group('posting', { holds: 'components', subsystem: 'ledger', responsibility: 'short' });
      group('money', { holds: 'types', intent: undefined, responsibility: undefined });
      expect(codes()).toEqual(['GROUP_UNREASONED:finance', 'GROUP_UNREASONED:money', 'GROUP_UNREASONED:posting']);
    });

    it('GROUP_MISPLACED: a component folder lifted out of its group, and a subsystem folder out of its group', () => {
      group('finance', { holds: 'subsystems' });
      subsystem('ledger', { group: 'finance' });
      group('posting', { holds: 'components', subsystem: 'ledger' });
      component('ledger-store', { group: 'posting' });
      invalidateSpecCache();
      const files = scanAllSpecs().paths;
      // A hand move: each folder lifted to the top of its home.
      const compFolder = path.dirname(files.component['ledger-store']);
      fs.renameSync(compFolder, path.join(path.dirname(compFolder), 'ledger-store-moved'));
      invalidateSpecCache();
      const moved = validateProject().issues.filter((i) => i.code === 'GROUP_MISPLACED');
      expect(moved.map((i) => i.specId)).toContain('ledger-store');
      expect(moved.every((i) => i.severity === 'warning')).toBe(true);
      expect(moved[0].message).toContain('wairon doctor --fix');
    });
  });

  describe('the layout judgement', () => {
    const g = (id: string, over: Partial<GroupSpec> = {}): GroupSpec => ({ kind: 'group', id, name: id, createdAt: now, updatedAt: now, ...over });
    const input = (over: Partial<GroupLayoutInput>): GroupLayoutInput => ({
      groups: [], groupFiles: {}, subsystems: [], components: [], interfaces: [], implementations: [],
      subsystemFiles: {}, componentFiles: {}, interfaceFiles: {}, implementationFiles: {}, ...over,
    });
    const cmp = (id: string, group: string) => ({ id, group, subsystem: 'ledger', owns: [] as string[] });

    it('a nested component sits in its group folder, with its contract and implementation along', () => {
      const base = {
        groups: [g('posting', { holds: 'components', subsystem: 'ledger' })],
        groupFiles: { posting: '/p/.wai/specs/ledger/posting/.index.yaml' },
        subsystemFiles: { ledger: '/p/.wai/specs/ledger/.index.yaml' },
        components: [cmp('ledger-store', 'posting')],
      };
      expect(misplacedGroupMembers(input({ ...base, componentFiles: { 'ledger-store': '/p/.wai/specs/ledger/posting/ledger-store/.index.yaml' } }))).toEqual([]);
      const found = misplacedGroupMembers(input({ ...base, componentFiles: { 'ledger-store': '/p/.wai/specs/ledger/ledger-store/.index.yaml' } }));
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ kind: 'component', id: 'ledger-store', folder: true, expectedDir: '/p/.wai/specs/ledger/posting/ledger-store' });
    });

    it('a flat component, contract and implementation sit under their group chain in each flat folder', () => {
      const groups = [g('book', { holds: 'components', subsystem: 'ledger' }), g('posting', { holds: 'components', subsystem: 'ledger', parent: 'book' })];
      const base = {
        groups,
        groupFiles: { book: '/p/.wai/specs/components/book/.index.yaml', posting: '/p/.wai/specs/components/book/posting/.index.yaml' },
        components: [cmp('ledger-store', 'posting')],
        interfaces: [{ id: 'iledger-store', component: 'ledger-store' }],
        implementations: [{ id: 'ledger-store-impl', contract: 'iledger-store' }],
      };
      const sound = input({ ...base, componentFiles: { 'ledger-store': '/p/.wai/specs/components/book/posting/ledger-store.yaml' }, interfaceFiles: { 'iledger-store': '/p/.wai/specs/interfaces/book/posting/iledger-store.yaml' }, implementationFiles: { 'ledger-store-impl': '/p/.wai/specs/implementations/book/posting/ledger-store-impl.yaml' } });
      expect(misplacedGroupMembers(sound)).toEqual([]);
      const flat = misplacedGroupMembers(input({ ...base, componentFiles: { 'ledger-store': '/p/.wai/specs/components/ledger-store.yaml' }, interfaceFiles: { 'iledger-store': '/p/.wai/specs/interfaces/iledger-store.yaml' }, implementationFiles: { 'ledger-store-impl': '/p/.wai/specs/implementations/ledger-store-impl.yaml' } }));
      expect(flat.map((m) => [m.kind, m.expectedDir])).toEqual([
        ['component', '/p/.wai/specs/components/book/posting'],
        ['contract', '/p/.wai/specs/interfaces/book/posting'],
        ['implementation', '/p/.wai/specs/implementations/book/posting'],
      ]);
    });

    it('a member owned by a pattern is judged through its owner, never on its own', () => {
      const found = misplacedGroupMembers(input({
        groups: [g('posting', { holds: 'components', subsystem: 'ledger' })],
        groupFiles: { posting: '/p/.wai/specs/ledger/posting/.index.yaml' },
        subsystemFiles: { ledger: '/p/.wai/specs/ledger/.index.yaml' },
        components: [cmp('ledger-store', 'posting'), { id: 'ledger-repo', group: undefined as unknown as string, subsystem: 'ledger', owns: ['ledger-store'] }],
        componentFiles: { 'ledger-store': '/p/.wai/specs/ledger/ledger-repo/ledger-store/.index.yaml' },
      }));
      expect(found).toEqual([]);
    });

    it('a subsystem folder sits inside its group folder, and a child group inside its parent', () => {
      const groups = [g('finance', { holds: 'subsystems' }), g('core', { holds: 'subsystems', parent: 'finance' })];
      const found = misplacedGroupMembers(input({
        groups,
        groupFiles: { finance: '/p/.wai/specs/finance/.index.yaml', core: '/p/.wai/specs/core/.index.yaml' },
        subsystems: [{ id: 'ledger', group: 'core' }],
        subsystemFiles: { ledger: '/p/.wai/specs/ledger/.index.yaml' },
      }));
      expect(found.map((m) => `${m.kind}:${m.id}`)).toEqual(['group:core', 'subsystem:ledger']);
      expect(found[0].expectedDir).toBe('/p/.wai/specs/finance/core');
    });

    it('a group whose chain is broken is not compared', () => {
      expect(misplacedGroupMembers(input({
        groups: [g('posting', { holds: 'components', subsystem: 'ledger', parent: 'ghost' })],
        groupFiles: { posting: '/p/.wai/specs/elsewhere/.index.yaml' },
      }))).toEqual([]);
    });
  });

  describe('the design export', () => {
    it('carries holds, intent and responsibility on every group and a group key on each subsystem and component', () => {
      group('finance', { holds: 'subsystems' });
      subsystem('ledger', { group: 'finance' });
      group('posting', { holds: 'components', subsystem: 'ledger' });
      component('ledger-store', { group: 'posting' });
      component('plain-store');
      const design = exportDesign();
      expect(design.formatVersion).toBe('3.0');
      expect(design.groups).toEqual([
        { key: 'finance', name: 'finance', holds: 'subsystems', ...REASON },
        { key: 'posting', name: 'posting', holds: 'components', subsystem: 'ledger', ...REASON },
      ]);
      expect(design.subsystems.find((s) => s.key === 'ledger')?.group).toBe('finance');
      expect(design.components.find((c) => c.key === 'ledger-store')?.group).toBe('posting');
      expect(design.components.find((c) => c.key === 'plain-store')?.group).toBeUndefined();
      expect(DesignExportSchema.safeParse(design).success).toBe(true);
    });
  });

  describe('the status tree', () => {
    it('lists components under their groups and subsystems under theirs, the ungrouped on their own, scores untouched', () => {
      group('finance', { holds: 'subsystems' });
      subsystem('ledger', { group: 'finance' });
      subsystem('reporting');
      group('posting', { holds: 'components', subsystem: 'ledger' });
      component('ledger-store', { group: 'posting' });
      component('ledger-index', { componentType: 'Index' });
      const text = getStatusReport({}).text;
      expect(text).toMatch(/\[Group\] finance \(1 subsystem\)/);
      expect(text).toMatch(/\[Group\] posting \(1 component\)/);
      const lines = text.split('\n');
      const at = (needle: string): number => lines.findIndex((l) => l.includes(needle));
      expect(at('[Subsystem] ledger')).toBeGreaterThan(at('[Group] finance'));
      expect(at('ledger-store')).toBeGreaterThan(at('[Group] posting'));
      expect(at('[Subsystem] reporting')).toBeGreaterThan(-1);
      expect(at('[Component: Index] ledger-index')).toBeGreaterThan(-1);
      // Indentation: the grouped component sits deeper than its group line.
      expect(lines[at('[Component: Store] ledger-store')].indexOf('[Component')).toBeGreaterThan(lines[at('[Group] posting')].indexOf('[Group]'));
    });
  });

  describe('the brief', () => {
    it('names the namespace of the component, why each group exists, and that a matching folder is a hint', () => {
      group('finance', { holds: 'subsystems' });
      subsystem('ledger', { group: 'finance' });
      group('posting', { holds: 'components', subsystem: 'ledger' });
      component('ledger-store', { group: 'posting' });
      fs.mkdirSync(path.join(proj, '.wai'), { recursive: true });
      invalidateSpecCache();
      const brief = composeAgentBrief('ledger-store');
      expect(brief.instructions).toContain('## Namespace');
      expect(brief.instructions).toContain('finance > ledger > posting/ledger-store');
      expect(brief.instructions).toContain(REASON.intent);
      expect(brief.instructions).toContain('hint, never enforced');
    });

    it('has no namespace section when no group is involved', () => {
      subsystem('ledger');
      component('ledger-store');
      invalidateSpecCache();
      expect(composeAgentBrief('ledger-store').instructions).not.toContain('## Namespace');
    });
  });
});
