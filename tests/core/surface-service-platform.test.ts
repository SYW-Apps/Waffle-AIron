import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { projectOwnSurface } from '../../src/core/surface-projector.js';
import {
  carriedFactChanges,
  contentDigest,
  memberDigest,
  surfaceChanges,
  type SurfaceSnapshot,
  type SurfaceContractEntry,
} from '../../src/models/index.js';
import { materializeFixtureProject, type FixtureTree } from '../rules-matrix/harness';
import { projectYaml } from '../helpers/conformance-r6-trees';

// ---------------------------------------------------------------------------
// Service platform on the public surface (docs/design/service-platform.md §2,
// §3, §4): the projector carries the request pipeline, deadline, scopes and
// wire formats; the digests read the deadline policy and the wire; the pin's
// carried facts and the changelog name every pipeline change.
// ---------------------------------------------------------------------------

const roots: string[] = [];
afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  for (const dir of roots.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* windows locks */ }
  }
});

function bound(tree: FixtureTree, config: string): void {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-surface-sp-')));
  roots.push(dir);
  materializeFixtureProject(dir, { ...tree, files: { ...(tree.files ?? {}), '.wai/project.yaml': config } });
  setProjectRoot(dir);
  invalidateSpecCache();
}

/** A scan Portal with two guards, a failure mapping, scopes, a deadline and a dispatch table. */
function scanTree(): FixtureTree {
  return {
    system: { name: 'Scans', vision: 'Scan intake.', targetLanguage: 'TypeScript', publicInterfaces: [{ from: 'intake', component: 'scan_portal', audience: 'instance' }] },
    subsystems: [{ id: 'intake', description: 'Intake.', publicInterfaces: [{ component: 'scan_portal', details: 'The scan API.' }] }],
    components: [
      {
        id: 'scan_portal', componentType: 'Portal', transport: 'HTTP', description: 'The scan API.', invokedBy: { kind: 'entry', caller: 'Clients' },
        dependsOn: ['api_key_check', 'oidc_check', 'report_runner'],
        auth: { scheme: 'apiKey', in: 'header', name: 'X-API-Key' },
        guards: [
          { component: 'api_key_check', method: 'admit', auth: { scheme: 'apiKey', in: 'header', name: 'X-API-Key' } },
          { component: 'oidc_check', method: 'admit', auth: { scheme: 'openIdConnect', openIdConnectUrl: 'https://issuer/.well-known/openid-configuration', tokenAudience: 'safe-shipping' }, verbs: ['submitScan', 'report.run'] },
        ],
        errors: [{ code: 'KEY_UNKNOWN', status: '401' }, { code: 'SCAN_NOT_FOUND', status: '404' }],
        dispatch: [{ capability: 'report.run', component: 'report_runner', method: 'run', scopes: ['reports:run'] }],
      },
      { id: 'api_key_check', componentType: 'Orchestrator', variant: 'guard', description: 'Checks the key.' },
      { id: 'oidc_check', componentType: 'Orchestrator', variant: 'guard', description: 'Checks the token.' },
      { id: 'report_runner', componentType: 'Orchestrator', description: 'Runs reports.' },
    ],
    interfaces: [
      {
        id: 'iscan_portal', component: 'scan_portal', methods: [
          { name: 'submitScan', description: 'Submit a scan.', params: [{ name: 'code', type: 'string' }], returns: 'result<void, scan_error>', effect: 'write', scopes: ['scans:write'], deadline: { policy: 'required', limit: '5s' }, endpoint: { transport: 'HTTP', method: 'POST', path: '/scans' } },
          { name: 'getScan', description: 'Read a scan.', params: [{ name: 'code', type: 'string' }], returns: 'delivery_date', effect: 'read', deadline: { policy: 'none' }, endpoint: { transport: 'HTTP', method: 'GET', path: '/scans/{code}' } },
        ],
      },
      { id: 'iapi_key_check', component: 'api_key_check', methods: [{ name: 'admit', description: 'Admit.', params: [{ name: 'key', type: 'string' }], returns: 'result<void, key_error>' }] },
      { id: 'ioidc_check', component: 'oidc_check', methods: [{ name: 'admit', description: 'Admit.', params: [{ name: 'token', type: 'string' }], returns: 'result<void, auth_error>' }] },
      { id: 'ireport_runner', component: 'report_runner', methods: [{ name: 'run', description: 'Run.', params: [{ name: 'name', type: 'string' }], returns: 'result<void, report_error>' }] },
    ],
    implementations: [
      {
        id: 'scan_portal_impl', contract: 'iscan_portal', methods: [
          { name: 'submitScan', narrative: [{ stepNumber: 1, description: 'Route', type: 'dispatch', targetComponent: 'scan_portal', capability: 'report.run' }, { stepNumber: 2, description: 'Answer', type: 'return', outcome: 'success' }] },
          { name: 'getScan', narrative: [{ stepNumber: 1, description: 'Answer', type: 'return', outcome: 'success' }] },
        ],
      },
    ],
    types: [
      { id: 'scan_error', kind: 'enum', subsystem: 'intake', values: [{ name: 'SCAN_NOT_FOUND' }] },
      { id: 'key_error', kind: 'enum', subsystem: 'intake', values: [{ name: 'KEY_UNKNOWN' }, { name: 'KEY_REVOKED', wire: 'revoked' }] },
      { id: 'report_error', kind: 'enum', subsystem: 'intake', values: [{ name: 'REPORT_FAILED' }] },
      { id: 'delivery_date', kind: 'value-object', subsystem: 'intake', holds: 'date', wire: { as: 'string', grammar: 'YYYY-MM-DD', timeZone: 'Europe/Amsterdam', example: '2026-12-14' } },
    ],
  };
}

const externals = { idp: { project: 'idp-v1', use: ['auth_error'] } };

describe('projectOwnSurface: the service platform facts', () => {
  it('carries guards, verbSecurity, errors, capabilities, scopes, deadline and wire', () => {
    bound(scanTree(), projectYaml('scans', { externals }));
    const surface = projectOwnSurface('instance');
    const entry = surface.interfaces.find((e) => e.id === 'scan_portal')!;
    expect(entry.guards).toEqual([
      { component: 'api_key_check', method: 'admit', auth: { scheme: 'apiKey', in: 'header', name: 'X-API-Key' }, failureType: 'key_error', failures: ['KEY_UNKNOWN', 'KEY_REVOKED'] },
      { component: 'oidc_check', method: 'admit', auth: { scheme: 'openIdConnect', openIdConnectUrl: 'https://issuer/.well-known/openid-configuration', tokenAudience: 'safe-shipping' }, verbs: ['submitScan', 'report.run'], failureType: 'idp::auth_error', failureProducer: 'idp-v1' },
    ]);
    expect(Object.keys(entry.verbSecurity ?? {})).toEqual(['submitScan', 'getScan', 'report.run']);
    expect(entry.verbSecurity!.submitScan.map((s) => s.scheme)).toEqual(['apiKey', 'openIdConnect']);
    expect(entry.verbSecurity!.getScan.map((s) => s.scheme)).toEqual(['apiKey']);
    expect(entry.errors).toEqual([{ code: 'KEY_UNKNOWN', status: '401' }, { code: 'SCAN_NOT_FOUND', status: '404' }]);
    expect(entry.capabilities).toEqual([{ capability: 'report.run', failureType: 'report_error', failures: ['REPORT_FAILED'], dispatchedBy: ['submitScan'] }]);
    expect(entry.dispatch?.[0].scopes).toEqual(['reports:run']);
    const submit = entry.methods.find((m) => m.name === 'submitScan')!;
    expect(submit.scopes).toEqual(['scans:write']);
    expect(submit.deadline).toEqual({ policy: 'required', limit: '5s' });
    expect(entry.methods.find((m) => m.name === 'getScan')!.deadline).toEqual({ policy: 'none' });
    // Own guard and capability failure types are in the closure, the foreign one is not.
    const ids = surface.types.map((t) => t.id).sort();
    expect(ids).toEqual(['delivery_date', 'key_error', 'report_error', 'scan_error']);
    expect(surface.types.find((t) => t.id === 'delivery_date')!.wire).toEqual({ as: 'string', grammar: 'YYYY-MM-DD', timeZone: 'Europe/Amsterdam', example: '2026-12-14' });
    expect(surface.types.find((t) => t.id === 'key_error')!.values).toEqual([{ name: 'KEY_UNKNOWN' }, { name: 'KEY_REVOKED', wire: 'revoked' }]);
    expect(surface.projectId).toBe('scans');
  });

  it('keeps a bare foreign name nothing explains bare, with no producer', () => {
    bound(scanTree(), projectYaml('scans'));
    const entry = projectOwnSurface('instance').interfaces.find((e) => e.id === 'scan_portal')!;
    expect(entry.guards![1]).toMatchObject({ failureType: 'auth_error' });
    expect(entry.guards![1].failureProducer).toBeUndefined();
    expect(entry.guards![1].failures).toBeUndefined();
  });

  it('narrows a guard to the entry and leaves out one that runs for none of its names', () => {
    const tree = scanTree();
    const portal = tree.components![0] as { guards: { verbs?: string[] }[] };
    portal.guards[1].verbs = ['report.run'];
    tree.components![0] = { ...tree.components![0], dispatch: [] } as never;
    bound(tree, projectYaml('scans', { externals }));
    const entry = projectOwnSurface('instance').interfaces.find((e) => e.id === 'scan_portal')!;
    expect(entry.guards!.map((g) => g.component)).toEqual(['api_key_check']);
    expect(entry.capabilities).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Digests, carried facts and the changelog, on hand-written snapshots.
// ---------------------------------------------------------------------------

function snapshot(entry: Partial<SurfaceContractEntry>, types: SurfaceSnapshot['types'] = []): SurfaceSnapshot {
  return {
    projectName: 'Scans', origin: 'generated', generatedAt: 'now', types,
    interfaces: [{
      id: 'scan-api', name: 'Scan API', audience: 'instance', type: 'REST', component: 'scan_portal', details: '',
      methods: [{ name: 'getStats', signature: 'getStats(code: string): int', params: [{ name: 'code', type: 'string' }], returns: 'int' }],
      ...entry,
    } as SurfaceContractEntry],
  };
}

function withDeadline(deadline: { policy: 'required' | 'optional' | 'none'; limit?: string } | undefined): SurfaceSnapshot {
  return snapshot({ methods: [{ name: 'getStats', signature: 'getStats(code: string): int', params: [{ name: 'code', type: 'string' }], returns: 'int', ...(deadline ? { deadline } : {}) }] });
}

const keyError = (values: { name: string; wire?: string }[]): SurfaceSnapshot['types'][number] => ({ id: 'key_error', name: 'KeyError', kind: 'enum', fields: [], values });

describe('digests: deadline policy and wire', () => {
  it('a method digest moves with the deadline policy, never with its limit, and an absent deadline hashes as none', () => {
    const none = memberDigest(withDeadline(undefined), 'scan-api', 'getStats');
    expect(memberDigest(withDeadline({ policy: 'none' }), 'scan-api', 'getStats')).toBe(none);
    const required = memberDigest(withDeadline({ policy: 'required', limit: '5s' }), 'scan-api', 'getStats');
    expect(required).not.toBe(none);
    expect(memberDigest(withDeadline({ policy: 'required', limit: '2s' }), 'scan-api', 'getStats')).toBe(required);
  });

  it('a type digest moves with its wire format and enum wire spellings, never with the example', () => {
    const date = (wire?: object): SurfaceSnapshot => snapshot({}, [{ id: 'd', name: 'D', kind: 'value-object', fields: [], holds: 'date', ...(wire ? { wire } : {}) }]);
    const plain = contentDigest(date());
    const wired = contentDigest(date({ as: 'string', grammar: 'YYYY-MM-DD' }));
    expect(wired).not.toBe(plain);
    expect(contentDigest(date({ as: 'string', grammar: 'YYYY-MM-DD', example: '2026-01-01' }))).toBe(wired);
    expect(contentDigest(snapshot({}, [keyError([{ name: 'A' }])]))).not.toBe(contentDigest(snapshot({}, [keyError([{ name: 'A', wire: 'a' }])])));
  });

  it('an own guard failure type in the closure moves the content digest', () => {
    expect(contentDigest(snapshot({}, [keyError([{ name: 'A' }])]))).not.toBe(contentDigest(snapshot({}, [])));
  });
});

describe('carriedFactChanges: the request pipeline', () => {
  const guard = (over: object = {}) => ({ component: 'api_key_check', method: 'admit', auth: { scheme: 'apiKey' as const }, failureType: 'key_error', failures: ['KEY_UNKNOWN'], ...over });

  it('names scopes, deadline limit, security, guards, order, failure type, mapping and capabilities', () => {
    const pinned = snapshot({
      auth: { scheme: 'bearer', tokenAudience: 'a' },
      methods: [{ name: 'getStats', signature: 's', returns: 'int', scopes: ['stats:read'], deadline: { policy: 'required', limit: '5s' } }],
      guards: [guard(), { component: 'log', method: 'record' }],
      errors: [{ code: 'KEY_UNKNOWN', status: '401' }],
      dispatch: [{ capability: 'r', component: 'x', method: 'run', scopes: ['a'] }],
      capabilities: [{ capability: 'r', failureType: 'e1', dispatchedBy: ['getStats'] }],
    });
    const live = snapshot({
      auth: { scheme: 'bearer', tokenAudience: 'b' },
      methods: [{ name: 'getStats', signature: 's', returns: 'int', scopes: ['stats:all'], deadline: { policy: 'required', limit: '2s' } }],
      guards: [{ component: 'log', method: 'record' }, guard({ failureType: 'auth_failure' })],
      verbSecurity: { getStats: [{ scheme: 'apiKey' }] },
      errors: [{ code: 'KEY_UNKNOWN', status: '403' }],
      dispatch: [{ capability: 'r', component: 'x', method: 'run', scopes: ['b'] }],
      capabilities: [{ capability: 'r', failureType: 'e2' }],
    });
    const facts = carriedFactChanges(pinned, live);
    expect(facts).toEqual(expect.arrayContaining([
      'token audience of scan-api',
      'security of scan-api.getStats',
      'guard order of scan-api',
      'failure type of guard scan-api:api_key_check.admit (key_error → auth_failure)',
      'failure mapping of scan-api.KEY_UNKNOWN (401 → 403)',
      'scopes of capability scan-api:r',
      'failure type of capability scan-api:r (e1 → e2)',
      'dispatching verbs of capability scan-api:r',
      'scopes of scan-api.getStats',
      'deadline limit of scan-api.getStats (5s → 2s)',
    ]));
  });

  it('compares a foreign failure type by producer and local name when both carry a producer', () => {
    const at = (failureType: string, failureProducer?: string): SurfaceSnapshot => snapshot({ guards: [guard({ failureType, failureProducer, failures: undefined })] });
    expect(carriedFactChanges(at('idp::auth_error', 'idp'), at('ident::auth_error', 'idp'))).toEqual([]);
    expect(carriedFactChanges(at('idp::auth_error', 'idp'), at('idp::auth_error', 'idp-v2'))).toEqual(['failure type of guard scan-api:api_key_check.admit (idp::auth_error from project idp → idp::auth_error from project idp-v2)']);
    expect(carriedFactChanges(at('idp::auth_error'), at('ident::auth_error'))).toHaveLength(1);
  });
});

describe('surfaceChanges: a row for every pipeline change', () => {
  const details = (newer: SurfaceSnapshot, older: SurfaceSnapshot): string[] => surfaceChanges(newer, older).map((c) => c.detail);

  it('a deadline policy move gets its own client row and no signature row', () => {
    expect(details(withDeadline({ policy: 'required' }), withDeadline({ policy: 'optional' }))).toEqual(['getStats now requires a deadline (was optional)']);
    expect(details(withDeadline({ policy: 'optional' }), withDeadline(undefined))).toEqual(['getStats now takes an optional deadline (was none)']);
    expect(details(withDeadline(undefined), withDeadline({ policy: 'required' }))).toEqual(['getStats no longer takes a deadline (was required)']);
  });

  it('a deadline limit and scopes move are rows', () => {
    expect(details(withDeadline({ policy: 'required', limit: '2s' }), withDeadline({ policy: 'required', limit: '5s' }))).toEqual(['deadline limit of getStats is now 2s instead of 5s']);
    const scoped = (scopes: string[]): SurfaceSnapshot => snapshot({ methods: [{ name: 'getStats', signature: 's', returns: 'int', scopes }] });
    expect(details(scoped(['stats:read']), scoped([]))).toEqual(['getStats now requires scope "stats:read"']);
  });

  it('guards added, removed, widened, reordered and re-schemed; security, statuses, audiences and capabilities', () => {
    const older = snapshot({
      auth: { scheme: 'bearer', tokenAudience: 'safe-shipping' },
      guards: [{ component: 'request_log', method: 'record' }, { component: 'api_key_check', method: 'admit', auth: { scheme: 'apiKey' }, verbs: ['other'], failureType: 'key_error' }, { component: 'gone', method: 'admit' }],
      verbSecurity: {},
      errors: [{ code: 'SCAN_NOT_FOUND', status: '404' }],
      dispatch: [{ capability: 'report.run', component: 'x', method: 'run', scopes: ['reports:admin'] }],
      capabilities: [{ capability: 'report.run', failureType: 'job_error', dispatchedBy: ['getStats'] }],
    });
    const newer = snapshot({
      auth: { scheme: 'bearer', tokenAudience: 'safe-shipping-v2' },
      guards: [{ component: 'api_key_check', method: 'admit', auth: { scheme: 'openIdConnect' }, failureType: 'auth_failure' }, { component: 'request_log', method: 'record' }, { component: 'oidc_check', method: 'admit' }],
      verbSecurity: { getStats: [{ scheme: 'openIdConnect' }] },
      errors: [{ code: 'SCAN_NOT_FOUND', status: '410' }],
      dispatch: [{ capability: 'report.run', component: 'x', method: 'run' }],
      capabilities: [{ capability: 'report.run', failureType: 'report_error' }],
    });
    expect(details(newer, older)).toEqual(expect.arrayContaining([
      'guard api_key_check.admit now runs before getStats',
      'guard api_key_check.admit now authenticates by openIdConnect (was apiKey)',
      'guard api_key_check.admit now fails with auth_failure (was key_error)',
      'guard oidc_check.admit added to the pipeline (runs before every verb)',
      'guard gone.admit removed from the pipeline',
      'guards reordered: api_key_check.admit, request_log.record, oidc_check.admit',
      'getStats is now secured by openIdConnect instead of bearer',
      'bearer token audience is now "safe-shipping-v2" (was "safe-shipping")',
      'SCAN_NOT_FOUND now answers 410 instead of 404',
      'capability "report.run" no longer requires scope "reports:admin"',
      'capability "report.run" now fails with report_error (was job_error)',
      'capability "report.run" now dispatched by every verb (was getStats)',
    ]));
  });

  it('an own guard-only failure type that gained a value gets a row', () => {
    const at = (values: { name: string }[]): SurfaceSnapshot => snapshot({ guards: [{ component: 'api_key_check', method: 'admit', failureType: 'key_error', failures: values.map((v) => v.name) }] }, [keyError(values)]);
    expect(details(at([{ name: 'KEY_UNKNOWN' }, { name: 'KEY_REVOKED' }]), at([{ name: 'KEY_UNKNOWN' }]))).toEqual(['failure type key_error gained value KEY_REVOKED']);
  });

  it('a foreign failure type respelled under another alias of one producer is no row; another producer is one', () => {
    const at = (failureType: string, failureProducer: string): SurfaceSnapshot => snapshot({ guards: [{ component: 'oidc_check', method: 'admit', failureType, failureProducer }] });
    expect(details(at('ident::auth_error', 'idp'), at('idp::auth_error', 'idp'))).toEqual([]);
    expect(details(at('identity::auth_error', 'idp-v2'), at('identity::auth_error', 'idp'))).toEqual(['guard oidc_check.admit now fails with identity::auth_error from project idp-v2 (was from idp)']);
  });
});

// ---------------------------------------------------------------------------
// Cross-project readers of the projected facts: portal-call-auth reads the
// producer's verbSecurity; IMPLEMENTS_MISMATCH reads an extension point's deadline.
// ---------------------------------------------------------------------------

describe('cross-project readers of the projected pipeline', () => {
  function pair(producer: FixtureTree, consumer: FixtureTree): void {
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-surface-sp-pair-')));
    roots.push(folder);
    materializeFixtureProject(path.join(folder, 'producer'), { ...producer, files: { '.wai/project.yaml': projectYaml('payments') } });
    materializeFixtureProject(path.join(folder, 'consumer'), { ...consumer, files: { '.wai/project.yaml': projectYaml('shop', { externals: { pay: { project: 'payments', source: '../producer' } } }) } });
    setProjectRoot(path.join(folder, 'consumer'));
    invalidateSpecCache();
  }

  const producer = (portal: Record<string, unknown>, method: Record<string, unknown>, role?: string): FixtureTree => ({
    system: { name: 'Payments', vision: 'Payments.', targetLanguage: 'TypeScript', publicInterfaces: [{ from: 'pay', component: 'pay_portal', audience: 'instance', ...(role ? { role } : {}) }] },
    subsystems: [{ id: 'pay', description: 'Pay.', publicInterfaces: [{ component: 'pay_portal', details: 'Pay API.', ...(role ? { role } : {}) }] }],
    components: [
      { id: 'pay_portal', componentType: 'Portal', transport: 'HTTP', description: 'Pay API.', invokedBy: { kind: 'entry', caller: 'Shops' }, dependsOn: ['key_check'], ...portal },
      { id: 'key_check', componentType: 'Orchestrator', variant: 'guard', description: 'Checks the key.' },
    ],
    interfaces: [
      { id: 'ipay_portal', component: 'pay_portal', methods: [{ name: 'charge', description: 'Charge.', params: [{ name: 'amount', type: 'int' }], returns: 'void', effect: 'write', endpoint: { transport: 'HTTP', method: 'POST', path: '/charges' }, ...method }] },
      { id: 'ikey_check', component: 'key_check', methods: [{ name: 'admit', description: 'Admit.', params: [{ name: 'key', type: 'string' }], returns: 'void' }] },
    ],
  });

  it('PORTAL_AUTH_UNMET reads the producer\'s verbSecurity: a verb only a guard secures needs a credential source', async () => {
    const { validateProject } = await import('../../src/core/validation.js');
    pair(
      producer({ guards: [{ component: 'key_check', method: 'admit', auth: { scheme: 'apiKey', in: 'header', name: 'X-API-Key' } }] }, {}),
      {
        system: { name: 'Shop', vision: 'Shop.', targetLanguage: 'TypeScript' },
        subsystems: [{ id: 'checkout', description: 'Checkout.' }],
        components: [{ id: 'pay_client', componentType: 'Adapter', description: 'Calls payments.', dependsOn: ['pay::pay_portal'], invokedBy: { kind: 'runtime', caller: 'Checkout job' } }],
        interfaces: [{ id: 'ipay_client', component: 'pay_client', methods: [{ name: 'pay', description: 'Pay.', params: [{ name: 'amount', type: 'int' }], returns: 'void', effect: 'io' }] }],
        implementations: [{ id: 'pay_client_impl', contract: 'ipay_client', methods: [{ name: 'pay', narrative: [{ stepNumber: 1, description: 'Charge', type: 'call', targetComponent: 'pay::pay_portal', targetMethod: 'charge' }, { stepNumber: 2, description: 'Done', type: 'return', outcome: 'success' }] }] }],
      },
    );
    const issues = validateProject({}).issues.filter((i) => i.code === 'PORTAL_AUTH_UNMET');
    expect(issues.map((i) => i.message).join('\n')).toContain('charge');
  });

  it('IMPLEMENTS_MISMATCH reads an extension point\'s deadline policy from its entry', async () => {
    const { validateProject } = await import('../../src/core/validation.js');
    pair(
      producer({ abstract: true, dependsOn: [], invokedBy: undefined, transport: 'HTTP' }, { deadline: { policy: 'required' } }, 'implement'),
      {
        system: { name: 'Shop', vision: 'Shop.', targetLanguage: 'TypeScript' },
        subsystems: [{ id: 'checkout', description: 'Checkout.' }],
        components: [{ id: 'shop_pay', componentType: 'Portal', transport: 'HTTP', description: 'Our pay API.', invokedBy: { kind: 'entry', caller: 'Shops' } }],
        interfaces: [{ id: 'ishop_pay', component: 'shop_pay', implements: ['pay::pay_portal'], methods: [{ name: 'charge', description: 'Charge.', params: [{ name: 'amount', type: 'int' }], returns: 'void', effect: 'write', endpoint: { transport: 'HTTP', method: 'POST', path: '/charges' } }] }],
      },
    );
    const issues = validateProject({}).issues.filter((i) => i.code === 'IMPLEMENTS_MISMATCH');
    expect(issues.map((i) => i.message).join('\n')).toContain('deadline required on the abstraction, none here');
  });
});

// ---------------------------------------------------------------------------
// Review fixes: a legacy dispatch Portal's digest, an example-only wire, a bare
// failure reference's local name, and a row for a failure type that joined or
// left the closure.
// ---------------------------------------------------------------------------

describe('review fixes', () => {
  it('a dispatch Portal declaring neither errors nor guards leaves its capability failure types out of the closure', () => {
    const tree = scanTree();
    const { guards: _guards, errors: _errors, ...portal } = tree.components![0] as Record<string, unknown>;
    tree.components![0] = portal as never;
    bound(tree, projectYaml('scans', { externals }));
    const surface = projectOwnSurface('instance');
    expect(surface.interfaces.find((e) => e.id === 'scan_portal')!.capabilities?.[0].failureType).toBe('report_error');
    expect(surface.types.map((t) => t.id).sort()).toEqual(['delivery_date', 'scan_error']);
  });

  it('a wire stating only an example hashes as no wire', () => {
    const date = (wire?: object): SurfaceSnapshot => snapshot({}, [{ id: 'd', name: 'D', kind: 'value-object', fields: [], holds: 'date', ...(wire ? { wire } : {}) }]);
    expect(contentDigest(date({ example: '2026-01-01' }))).toBe(contentDigest(date()));
  });

  it('a bare failure reference compares by its whole local name', () => {
    const at = (failureType: string): SurfaceSnapshot => snapshot({ guards: [{ component: 'oidc_check', method: 'admit', failureType, failureProducer: 'idp' }] });
    expect(carriedFactChanges(at('auth_error'), at('idp::auth_error'))).toEqual([]);
    expect(carriedFactChanges(at('auth_error'), at('idp::uth_error'))).toHaveLength(1);
  });

  it('an own failure type that joined or left the closure gets a row', () => {
    const reportError: SurfaceSnapshot['types'][number] = { id: 'report_error', name: 'ReportError', kind: 'enum', fields: [], values: [{ name: 'REPORT_FAILED' }] };
    const at = (types: SurfaceSnapshot['types']): SurfaceSnapshot => snapshot({ capabilities: [{ capability: 'report.run', failureType: 'report_error', failures: ['REPORT_FAILED'] }] }, types);
    expect(contentDigest(at([reportError]))).not.toBe(contentDigest(at([])));
    expect(surfaceChanges(at([reportError]), at([])).map((c) => c.detail)).toEqual(['failure type report_error added to the closure']);
    expect(surfaceChanges(at([]), at([reportError])).map((c) => c.detail)).toEqual(['failure type report_error left the closure']);
  });
});
