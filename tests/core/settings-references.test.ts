import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import {
  saveSystemSpec, saveSpec, saveComponentSpec, saveInterfaceSpec, loadComponentSpec, invalidateSpecCache, scanAllSpecs,
  moveMethods,
} from '../../src/core/specs.js';
import { renameType } from '../../src/core/provision.js';
import { composeAgentBrief } from '../../src/core/agent_resolver.js';
import { specIndexReferencesTo } from '../../src/models/specs.js';
import type { ComponentSpec, ImplementationSpec, InterfaceSpec, SubsystemSpec, TypeSpec } from '../../src/models/index.js';
import { buildRuleContext } from '../../src/core/rules/index.js';
import { unusedTypesRule } from '../../src/core/rules/wiring/unused-types.js';
import type { ValidationIssue } from '../../src/core/validation.js';

// ---------------------------------------------------------------------------
// A setting's type is a type position like any other (service platform §1):
// counted as a use, rewritten by a type rename, listed by the spec index's
// references; and a component's settings reach its implementer's brief and a
// method move's report.
// ---------------------------------------------------------------------------

const now = '2026-12-15T10:00:00Z';

function project(): string {
  invalidateSpecCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-settings-'));
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', name: 'depot', projectType: 'backend',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {}, createdAt: now, updatedAt: now,
  }));
  setProjectRoot(root);
  saveSystemSpec({ schemaVersion: '1.0.0', name: 'depot', vision: 'parcel tracking', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
  saveSpec('subsystem', {
    id: 'tracking', name: 'tracking', description: 'scan intake', parentSystem: 'depot',
    publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now,
  } as SubsystemSpec);
  saveSpec('type', {
    id: 'log-level', name: 'LogLevel', description: 'how much is logged', subsystem: 'tracking', kind: 'enum',
    values: [{ name: 'debug' }, { name: 'info' }], fields: [], methods: [], status: 'draft', createdAt: now, updatedAt: now,
  } as unknown as TypeSpec);
  for (const id of ['scan-intake', 'scan-archive']) {
    saveComponentSpec({
      id, name: id, description: `the ${id}`, subsystem: 'tracking', componentType: 'Orchestrator',
      dependsOn: [], owns: [], status: 'draft', createdAt: now, updatedAt: now,
      ...(id === 'scan-intake' ? {
        settings: [
          { name: 'logLevel', type: 'log-level', default: 'info' },
          { name: 'claimTimeout', type: 'duration', default: '30s', check: 'between 1s and 5m' },
        ],
      } : {}),
    } as ComponentSpec);
  }
  saveInterfaceSpec({
    id: 'iscan_intake', name: 'Scan Intake', description: 'the intake contract', component: 'scan-intake', status: 'draft', createdAt: now, updatedAt: now,
    methods: [
      { name: 'recordScan', description: 'record a scan', signature: 'recordScan(): void', returns: 'void', params: [] },
      { name: 'purgeScans', description: 'purge old scans', signature: 'purgeScans(): void', returns: 'void', params: [] },
    ],
  } as unknown as InterfaceSpec);
  saveSpec('implementation', {
    id: 'scan_intake_impl', name: 'Scan Intake Impl', description: 'd', contract: 'iscan_intake', status: 'draft', createdAt: now, updatedAt: now,
    sourcePath: 'src/scan-intake.ts', settingBindings: { claimTimeout: 'SCAN_CLAIM_TIMEOUT' },
    methods: [
      { name: 'recordScan', narrative: [{ stepNumber: 1, type: 'local', description: 'claim the scan', settings: ['claimTimeout', 'logLevel'] }] },
      { name: 'purgeScans', narrative: [{ stepNumber: 1, type: 'local', description: 'drop old scans', settings: ['logLevel'] }] },
    ],
  } as unknown as ImplementationSpec);
  invalidateSpecCache();
  return root;
}

describe('a setting\'s type as a type position', () => {
  let root: string;
  beforeEach(() => { root = project(); });
  afterEach(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); invalidateSpecCache(); });

  it('is a use of the type: UNUSED_TYPE stays quiet', () => {
    const index = scanAllSpecs();
    const issues: ValidationIssue[] = [];
    const ctx = buildRuleContext({
      system: { schemaVersion: '1.0.0', name: 'depot', vision: 'v', createdAt: now, updatedAt: now } as never,
      subsystems: index.subsystems as never, components: index.components as never, interfaces: index.interfaces as never,
      implementations: index.implementations as never, types: index.types as never,
      projectType: 'backend', roundTripIssues: [], knownIssueCodes: new Set<string>(), issues,
    });
    unusedTypesRule.check(ctx);
    expect(issues.filter((i) => i.code === 'UNUSED_TYPE' && i.specId === 'log-level')).toEqual([]);
  });

  it('is listed by the spec index as a reference to the type', () => {
    const refs = specIndexReferencesTo(scanAllSpecs(), [{ kind: 'type', id: 'log-level' }]);
    expect(refs).toContainEqual({ kind: 'component', id: 'scan-intake', position: 'settings.logLevel.type', target: { kind: 'type', id: 'log-level' } });
  });

  it('is rewritten by a type rename', () => {
    renameType('log-level', 'depot-log-level');
    invalidateSpecCache();
    expect(loadComponentSpec('scan-intake')!.settings!.find((s) => s.name === 'logLevel')!.type).toBe('depot-log-level');
  });
});

describe('settings in the brief and the move report', () => {
  let root: string;
  beforeEach(() => { root = project(); });
  afterEach(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); invalidateSpecCache(); });

  it('renders a Settings section and reads the types settings name', () => {
    const brief = composeAgentBrief('scan-intake');
    expect(brief.instructions).toContain('## Settings');
    expect(brief.instructions).toContain('`logLevel`: `log-level` (an enum: `debug`, `info`');
    expect(brief.instructions).toContain('`scan_intake_impl` binds it to `SCAN_CLAIM_TIMEOUT`');
    expect(brief.instructions).toContain('`scan_intake_impl` leaves it unbound yet');
    expect(brief.readPaths.some((p) => p.endsWith('log-level.yaml'))).toBe(true);
  });

  it('gives no Settings section to a component that declares none', () => {
    expect(composeAgentBrief('scan-archive').instructions).not.toContain('## Settings');
  });

  it('names the settings a method move strands, on both sides', () => {
    const report = moveMethods('scan-intake', 'scan-archive', ['recordScan'], undefined, true);
    const stranded = report.strandedSettings ?? [];
    // Both settings recordScan cites are undeclared on the target.
    expect(stranded.filter((s) => s.includes('does not declare'))).toHaveLength(2);
    // claimTimeout is cited by no method left on the source (with its binding); logLevel still is, by purgeScans.
    const left = stranded.filter((s) => s.includes('no method left on it cites'));
    expect(left).toHaveLength(1);
    expect(left[0]).toContain('claimTimeout');
    expect(left[0]).toContain('SCAN_CLAIM_TIMEOUT');
  });

  it('reports nothing stranded for a move that cites no settings', () => {
    saveSpec('implementation', {
      id: 'scan_intake_impl', name: 'Scan Intake Impl', description: 'd', contract: 'iscan_intake', status: 'draft', createdAt: now, updatedAt: now,
      methods: [
        { name: 'recordScan', narrative: [{ stepNumber: 1, type: 'local', description: 'claim the scan', settings: ['claimTimeout', 'logLevel'] }] },
        { name: 'purgeScans', narrative: [{ stepNumber: 1, type: 'local', description: 'drop old scans' }] },
      ],
    } as unknown as ImplementationSpec);
    invalidateSpecCache();
    expect(moveMethods('scan-intake', 'scan-archive', ['purgeScans'], undefined, true).strandedSettings).toBeUndefined();
  });
});
