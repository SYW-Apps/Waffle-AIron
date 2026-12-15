import { describe, it, expect } from 'vitest';
import { buildRuleContext } from '../../src/core/rules/index.js';
import { settingDeclarationsRule } from '../../src/core/rules/integrity/setting-declarations.js';
import { settingTypesRule } from '../../src/core/rules/integrity/setting-types.js';
import { settingBindingsRule } from '../../src/core/rules/integrity/setting-bindings.js';
import { pureLogicSettingsRule } from '../../src/core/rules/doctrine/pure-logic-settings.js';
import { settingCitationsRule } from '../../src/core/rules/narrative/setting-citations.js';
import { bindingRealized, keySegments, settingBindingRealizationRule } from '../../src/core/rules/conformance/setting-binding-realization.js';
import type { SddRule } from '../../src/core/rules/types.js';
import type { ValidationIssue } from '../../src/core/validation.js';
import type { CodeModel, SourceFileFacts } from '../../src/models/code-model.js';

// ---------------------------------------------------------------------------
// The settings rules (docs/design/service-platform.md §1), each run on its own
// over a miniature tree: a depot scan intake, its contract and implementation,
// and the types a setting may be typed by.
// ---------------------------------------------------------------------------

const stamp = { createdAt: '2026-12-15T10:00:00Z', updatedAt: '2026-12-15T10:00:00Z' };

interface Setting { name: string; type: string; default?: string; secret?: boolean }

interface Tree {
  settings?: Setting[];
  dependencyClass?: 'pure' | 'read';
  /** The intake method's own settings (a step-less method) — or its narrative step's. */
  methodSettings?: string[];
  stepSettings?: string[];
  authFrom?: string;
  bindings?: Record<string, string>;
  /** Two other subsystems each holding a log-level type, the intake's own holding none: an ambiguous bare name. */
  twoLogLevels?: boolean;
  files?: Partial<SourceFileFacts>[];
  sourceRoots?: string[];
  methodNames?: string[];
}

function run(rule: SddRule, t: Tree = {}): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const sub = (id: string) => ({ id, name: id, description: 'd', parentSystem: 'Depot', publicInterfaces: [], trustedLinks: [], status: 'complete', ...stamp });
  const comp = {
    id: 'scan-intake', name: 'Scan Intake', description: 'd', componentType: 'Orchestrator', subsystem: 'tracking',
    ...(t.dependencyClass ? { dependencyClass: t.dependencyClass } : {}),
    dependsOn: [], owns: [], status: 'complete', settings: t.settings ?? [], ...stamp,
  };
  const methods = (t.methodNames ?? ['recordScan']).map((name) => ({ name, description: 'd', signature: `${name}(): void`, returns: 'void', params: [] }));
  const intf = { id: 'iscan_intake', name: 'Scan Intake', component: 'scan-intake', methods, status: 'complete', ...stamp };
  const step = {
    stepNumber: 1, type: 'local', description: 'Record the scan.',
    ...(t.stepSettings ? { settings: t.stepSettings } : {}),
    ...(t.authFrom ? { auth: { from: t.authFrom } } : {}),
  };
  const impl = {
    id: 'scan_intake_impl', name: 'Scan Intake Impl', description: 'd', contract: 'iscan_intake', status: 'complete',
    ...(t.bindings ? { settingBindings: t.bindings } : {}),
    methods: [{
      name: 'recordScan',
      ...(t.methodSettings ? { settings: t.methodSettings, narrative: [] } : { narrative: [step] }),
    }],
    ...stamp,
  };
  const type = (id: string, extra: Record<string, unknown>, subsystem = 'tracking') => ({ id, name: id, description: 'd', subsystem, fields: [], methods: [], status: 'complete', ...stamp, ...extra });
  const types = [
    ...(t.twoLogLevels ? [] : [type('log-level', { kind: 'enum', values: [{ name: 'debug' }, { name: 'info' }] })]),
    type('tenant-code', { kind: 'value-object', holds: 'string' }),
    type('flag-text', { kind: 'value-object', holds: 'bool' }),
    type('parcel', { kind: 'entity', fields: [{ name: 'id', type: 'string' }] }),
    type('address', { kind: 'value-object', fields: [{ name: 'street', type: 'string' }] }),
    ...(t.twoLogLevels ? [type('log-level', { kind: 'enum', values: [{ name: 'trace' }] }, 'audit'), type('log-level', { kind: 'enum', values: [{ name: 'loud' }] }, 'billing')] : []),
  ];
  const codeModel: CodeModel | undefined = t.files
    ? {
      files: t.files.map((f) => ({ path: 'src/main.ts', status: 'analyzed', analysisGrade: 'exact', declaredNames: [], anchoredNames: [], exportedNames: [], imports: [], reexports: [], ...f } as SourceFileFacts)),
      projectRoot: '/tmp/depot',
      rootFiles: [],
    } as unknown as CodeModel
    : undefined;
  const ctx = buildRuleContext({
    system: { schemaVersion: '1.0.0', name: 'Depot', vision: 'v', ...stamp } as never,
    subsystems: [sub('tracking'), ...(t.twoLogLevels ? [sub('audit'), sub('billing')] : [])] as never,
    components: [comp] as never,
    interfaces: [intf] as never,
    implementations: [impl] as never,
    types: types as never,
    projectType: 'backend',
    roundTripIssues: [],
    knownIssueCodes: new Set<string>(),
    issues,
    ...(t.sourceRoots ? { rules: { conformance: { sourceRoots: t.sourceRoots } } as never } : {}),
    ...(codeModel ? { codeModel } : {}),
  });
  rule.check(ctx);
  return issues;
}

const codes = (issues: ValidationIssue[]): string[] => issues.map((i) => i.code);

describe('setting-declarations', () => {
  it('reports a name outside the method casing, naming the casing and the binding', () => {
    const found = run(settingDeclarationsRule, { settings: [{ name: 'DATABASE_URL', type: 'string' }] });
    expect(codes(found)).toEqual(['SETTING_NAME_INVALID']);
    expect(found[0].severity).toBe('warning');
    expect(found[0].message).toContain('camelCase');
    expect(found[0].message).toContain('settingBindings');
  });

  it('follows the casing the contracts use: snake_case names pass in a snake_case project', () => {
    expect(run(settingDeclarationsRule, { settings: [{ name: 'database_url', type: 'string' }], methodNames: ['record_scan', 'claim_scan'] })).toEqual([]);
    expect(codes(run(settingDeclarationsRule, { settings: [{ name: 'databaseUrl', type: 'string' }], methodNames: ['record_scan', 'claim_scan'] }))).toEqual(['SETTING_NAME_INVALID']);
  });

  it('reports two names with one name key, once', () => {
    const found = run(settingDeclarationsRule, { settings: [{ name: 'databaseUrl', type: 'string' }, { name: 'database_url', type: 'string' }] });
    expect(codes(found).filter((c) => c === 'SETTING_NAME_DUPLICATE')).toHaveLength(1);
    expect(found.find((i) => i.code === 'SETTING_NAME_DUPLICATE')!.message).toContain('databaseUrl');
  });

  it('notes a secret with a default, and leaves a required secret alone', () => {
    const found = run(settingDeclarationsRule, { settings: [{ name: 'apiKey', type: 'string', secret: true, default: 'dev-key' }] });
    expect(codes(found)).toEqual(['SETTING_SECRET_DEFAULT']);
    expect(found[0].severity).toBe('notice');
    expect(run(settingDeclarationsRule, { settings: [{ name: 'apiKey', type: 'string', secret: true }] })).toEqual([]);
  });
});

describe('setting-types', () => {
  it('reports a type that resolves to nothing, and judges no default for it', () => {
    const found = run(settingTypesRule, { settings: [{ name: 'region', type: 'depot-region', default: 'north' }] });
    expect(codes(found)).toEqual(['UNDEFINED_TYPE_REFERENCE']);
    expect(found[0].message).toContain('depot-region');
  });

  it.each([
    ['parcel', 'an entity'],
    ['address', 'a record'],
    ['list<string>', 'a collection'],
    ['map<string, int>', 'a map'],
    ['json', 'an alias of any'],
    ['any', 'any'],
  ])('reports %s as no scalar', (type, what) => {
    const found = run(settingTypesRule, { settings: [{ name: 'shape', type, default: 'x' }] });
    expect(codes(found)).toEqual(['SETTING_TYPE_NOT_SCALAR']);
    expect(found[0].message).toContain(what);
  });

  it('accepts a primitive, an alias of one, a named scalar and an enum', () => {
    expect(run(settingTypesRule, {
      settings: [
        { name: 'timeout', type: 'duration', default: '30s' },
        { name: 'verbose', type: 'boolean', default: 'true' },
        { name: 'tenant', type: 'tenant-code', default: 'NL01' },
        { name: 'level', type: 'log-level', default: 'info' },
      ],
    })).toEqual([]);
  });

  it('reports a default that does not read as its type: a primitive, a named scalar\'s held one, an enum', () => {
    const found = run(settingTypesRule, {
      settings: [
        { name: 'timeout', type: 'duration', default: '30 seconds' },
        { name: 'retries', type: 'int', default: 'three' },
        { name: 'strict', type: 'flag-text', default: 'yes' },
        { name: 'level', type: 'log-level', default: 'verbose' },
      ],
    });
    expect(codes(found)).toEqual(['SETTING_DEFAULT_INVALID', 'SETTING_DEFAULT_INVALID', 'SETTING_DEFAULT_INVALID', 'SETTING_DEFAULT_INVALID']);
    expect(found[3].message).toContain('debug, info');
  });

  it('judges neither the kind nor the default of an ambiguous bare name', () => {
    // audit and billing each hold a log-level, the intake's own subsystem none: nothing settles which is meant.
    expect(run(settingTypesRule, { settings: [{ name: 'level', type: 'log-level', default: 'nonsense' }], twoLogLevels: true })).toEqual([]);
  });
});

describe('setting-bindings', () => {
  it('reports a key the component does not declare, never one it does', () => {
    const found = run(settingBindingsRule, { settings: [{ name: 'databaseUrl', type: 'string' }], bindings: { databaseUrl: 'DATABASE_URL', metricsUrl: 'METRICS_URL' } });
    expect(codes(found)).toEqual(['SETTING_BINDING_UNKNOWN']);
    expect(found[0].specId).toBe('scan_intake_impl');
    expect(found[0].message).toContain('metricsUrl');
  });
});

describe('pure-logic-settings', () => {
  it('reports pure logic that declares settings, naming each', () => {
    const found = run(pureLogicSettingsRule, { dependencyClass: 'pure', settings: [{ name: 'claimTimeout', type: 'duration' }] });
    expect(codes(found)).toEqual(['SETTING_ON_PURE_LOGIC']);
    expect(found[0].message).toContain('claimTimeout');
  });

  it('leaves read logic and workflows alone', () => {
    expect(run(pureLogicSettingsRule, { dependencyClass: 'read', settings: [{ name: 'claimTimeout', type: 'duration' }] })).toEqual([]);
    expect(run(pureLogicSettingsRule, { settings: [{ name: 'claimTimeout', type: 'duration' }] })).toEqual([]);
  });
});

describe('setting-citations', () => {
  const settings = [{ name: 'claimTimeout', type: 'duration' }, { name: 'apiKey', type: 'string' }];

  it('reports a step, a step-less method and an auth.from citing an undeclared setting', () => {
    expect(codes(run(settingCitationsRule, { settings, stepSettings: ['claimTimeout', 'apiKey', 'retryLimit'] })).filter((c) => c === 'SETTING_UNDECLARED')).toHaveLength(1);
    const own = run(settingCitationsRule, { settings, methodSettings: ['claimTimeout', 'apiKey', 'retryLimit'] }).find((i) => i.code === 'SETTING_UNDECLARED');
    expect(own?.message).toContain('the method\'s settings');
    const auth = run(settingCitationsRule, { settings, stepSettings: ['claimTimeout', 'apiKey'], authFrom: 'setting:carrierToken' }).find((i) => i.code === 'SETTING_UNDECLARED');
    expect(auth?.message).toContain('step 1 auth.from');
  });

  it('counts an auth.from setting: source as a citation, and leaves opaque sources alone', () => {
    expect(run(settingCitationsRule, { settings, stepSettings: ['claimTimeout'], authFrom: 'setting:apiKey' })).toEqual([]);
    expect(codes(run(settingCitationsRule, { settings, stepSettings: ['claimTimeout'], authFrom: 'env:API_KEY' }))).toEqual(['SETTING_UNUSED']);
  });

  it('reports a declared setting nothing cites, a binding being no citation', () => {
    const found = run(settingCitationsRule, { settings, stepSettings: ['claimTimeout'], bindings: { apiKey: 'API_KEY' } });
    expect(codes(found)).toEqual(['SETTING_UNUSED']);
    expect(found[0].severity).toBe('notice');
    expect(found[0].specId).toBe('scan-intake');
  });
});

describe('setting-binding-realization', () => {
  it('splits a key into segments on __, :, . and /', () => {
    expect(keySegments('ConnectionStrings__SafeShipping')).toEqual(['ConnectionStrings', 'SafeShipping']);
    expect(keySegments('a:b.c/d')).toEqual(['a', 'b', 'c', 'd']);
    expect(keySegments('::x::')).toEqual(['x']);
  });

  it('matches a contiguous run (a), or the last segment as a whole code name (b)', () => {
    const keys = [['ConnectionStrings', 'SafeShipping', 'Timeout'], ['DATABASE_URL']];
    expect(bindingRealized('ConnectionStrings__SafeShipping', keys, new Set(['DATABASE_URL']))).toBe(true);
    expect(bindingRealized('DATABASE_URL', keys, new Set(['DATABASE_URL']))).toBe(true);
    expect(bindingRealized('Shipping__SafeShipping', [['Other', 'Key']], new Set(['SafeShipping']))).toBe(true);
    expect(bindingRealized('SafeShipping__ConnectionStrings', keys, new Set())).toBe(false);
  });

  const settings = [{ name: 'databaseUrl', type: 'string' }];

  it('finds the bound name in any analyzed file', () => {
    expect(run(settingBindingRealizationRule, { settings, bindings: { databaseUrl: 'DATABASE_URL' }, sourceRoots: ['src'], files: [{ path: 'src/intake.ts' }, { path: 'src/main.ts', anchoredNames: ['DATABASE_URL'] }] })).toEqual([]);
  });

  it('warns at exact grade with source roots, and notes otherwise, saying why', () => {
    const firm = run(settingBindingRealizationRule, { settings, bindings: { databaseUrl: 'TRACKING_DB' }, sourceRoots: ['src'], files: [{ anchoredNames: ['DATABASE_URL'] }] });
    expect(firm.map((i) => [i.code, i.severity])).toEqual([['SETTING_BINDING_UNREALIZED', 'warning']]);
    const unrooted = run(settingBindingRealizationRule, { settings, bindings: { databaseUrl: 'TRACKING_DB' }, files: [{ anchoredNames: ['DATABASE_URL'] }] });
    expect(unrooted[0].severity).toBe('notice');
    expect(unrooted[0].message).toContain('sourceRoots');
    const pattern = run(settingBindingRealizationRule, { settings, bindings: { databaseUrl: 'TRACKING_DB' }, sourceRoots: ['src'], files: [{ analysisGrade: 'pattern' }] });
    expect(pattern[0].severity).toBe('notice');
    expect(pattern[0].message).toContain('pattern grade');
  });

  it('is unjudged when no source was analyzed, and never looks for an undeclared key', () => {
    expect(run(settingBindingRealizationRule, { settings, bindings: { databaseUrl: 'TRACKING_DB' } })).toEqual([]);
    expect(run(settingBindingRealizationRule, { settings, bindings: { metricsUrl: 'METRICS_URL' }, sourceRoots: ['src'], files: [{}] })).toEqual([]);
  });
});
