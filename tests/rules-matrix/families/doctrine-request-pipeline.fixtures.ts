/**
 * A Portal's request pipeline — src/core/rules/wiring/guard-bindings.ts,
 * src/core/rules/conformance/guard-realization.ts,
 * src/core/rules/doctrine/verb-scopes.ts and
 * src/core/rules/doctrine/failure-mapping.ts.
 *
 * Documented intents pinned here (docs/design/service-platform.md §2):
 *  - GUARD_NOT_A_GUARD (error): a guard names a component the Portal depends
 *    on whose variant is guard; anything else is no guard.
 *  - GUARD_METHOD_UNKNOWN (error): the guard method is on the guard's contract.
 *  - GUARD_VERB_UNKNOWN (error): a guard's verbs are verbs the Portal serves.
 *  - GUARD_DUPLICATE (error): a pipeline runs each guard once, in its place.
 *  - GUARD_RESTATED (notice): a verb that calls a guard its pipeline already
 *    runs for it restates the guard.
 *  - GUARD_UNREALIZED (advisory notice): the router file registers each guard;
 *    a Portal declaring no router is said as unjudged, never silently passed.
 *  - SCOPE_UNDECLARED (error): a verb's scope is offered by a scheme that runs
 *    for it (an authenticating guard's, else the Portal's auth).
 *  - ERROR_CODE_UNKNOWN (warning): a mapped code is a failure value of a verb,
 *    capability or guard the Portal serves.
 *  - ERROR_MAPPING_TRANSPORT (error): a status is one the transport has.
 *  - ERROR_UNMAPPED (notice): a failure value no entry maps answers the
 *    transport's default failure.
 *  - ERROR_CODE_DUPLICATE (error): a code answers one status.
 *
 * The base shape: an order-desk HTTP Portal whose requests pass an API-key
 * check (an Orchestrator of the guard variant) before it hands each order to
 * the order workflow; its verbs fail with the order-failure enum and the key
 * check with the key-failure enum.
 */
import { defineRuleFixture, type FixtureSpecInput, type FixtureTree } from '../harness.js';

export interface PipelineOptions {
  guards?: Record<string, unknown>[];
  errors?: { code: string; status: string | number }[];
  transport?: string;
  guardVariant?: string | null;
  portalAuth?: Record<string, unknown>;
  submitScopes?: string[];
  submitNarrative?: Record<string, unknown>[];
  router?: string;
  files?: Record<string, string>;
}

export const API_KEY = { scheme: 'apiKey', in: 'header', name: 'X-Api-Key' };

/** The order desk: a guarded HTTP Portal, its key check and the order workflow it dispatches to. */
export function orderDesk(o: PipelineOptions = {}): FixtureTree {
  const guards = o.guards ?? [{ component: 'api-key-check', method: 'admit', auth: API_KEY }];
  const keyCheck: FixtureSpecInput = {
    id: 'api-key-check',
    componentType: 'Orchestrator',
    subsystem: 'order-desk',
    description: 'Admits a request only when it carries a known partner API key.',
    ...(o.guardVariant === null ? {} : { variant: o.guardVariant ?? 'guard' }),
  };
  return {
    subsystems: [{ id: 'order-desk', description: 'Takes wholesale orders from partner shops.' }],
    components: [
      {
        id: 'order-portal',
        componentType: 'Portal',
        transport: o.transport ?? 'HTTP',
        subsystem: 'order-desk',
        description: 'The partner-facing order desk.',
        dependsOn: ['api-key-check', 'order-workflow'],
        invokedBy: { kind: 'entry', caller: 'partner shops' },
        guards,
        ...(o.errors ? { errors: o.errors } : {}),
        ...(o.portalAuth ? { auth: o.portalAuth } : {}),
      },
      keyCheck,
      {
        id: 'order-workflow',
        componentType: 'Orchestrator',
        subsystem: 'order-desk',
        description: 'Places and looks up wholesale orders.',
      },
    ],
    types: [
      { id: 'order-failure', kind: 'enum', subsystem: 'order-desk', description: 'Why an order request failed.', values: [{ name: 'ORDER_NOT_FOUND' }, { name: 'ORDER_ALREADY_PLACED' }] },
      { id: 'key-failure', kind: 'enum', subsystem: 'order-desk', description: 'Why a partner key was refused.', values: [{ name: 'KEY_UNKNOWN' }] },
    ],
    interfaces: [
      {
        id: 'iorder_portal',
        component: 'order-portal',
        methods: [
          { name: 'submitOrder', description: 'Place a wholesale order.', returns: 'result<string, order-failure>', ...(o.submitScopes ? { scopes: o.submitScopes } : {}) },
          { name: 'getOrder', description: 'Look up one wholesale order.', returns: 'result<string, order-failure>' },
        ],
      },
      {
        id: 'iapi_key_check',
        component: 'api-key-check',
        methods: [{ name: 'admit', description: 'Admit a request carrying a known partner key.', returns: 'result<void, key-failure>' }],
      },
      {
        id: 'iorder_workflow',
        component: 'order-workflow',
        methods: [
          { name: 'placeOrder', description: 'Place an order.', returns: 'string' },
          { name: 'findOrder', description: 'Find an order.', returns: 'string' },
        ],
      },
    ],
    implementations: [
      {
        id: 'order_portal_impl',
        contract: 'iorder_portal',
        sourcePath: 'src/orders/order-portal.ts',
        ...(o.router ? { router: o.router } : {}),
        methods: [
          {
            name: 'submitOrder',
            narrative: o.submitNarrative ?? [
              { stepNumber: 1, type: 'call', description: 'Hand the order to the workflow.', targetComponent: 'order-workflow', targetMethod: 'placeOrder' },
            ],
          },
          {
            name: 'getOrder',
            narrative: [{ stepNumber: 1, type: 'call', description: 'Look the order up.', targetComponent: 'order-workflow', targetMethod: 'findOrder' }],
          },
        ],
      },
      {
        id: 'api_key_check_impl',
        contract: 'iapi_key_check',
        sourcePath: 'src/orders/api-key-check.ts',
        methods: [{ name: 'admit', narrative: [{ stepNumber: 1, type: 'local', description: 'Compare the presented key with the partner keys.' }] }],
      },
      {
        id: 'order_workflow_impl',
        contract: 'iorder_workflow',
        sourcePath: 'src/orders/order-workflow.ts',
        methods: [
          { name: 'placeOrder', narrative: [{ stepNumber: 1, type: 'local', description: 'Record the order.' }] },
          { name: 'findOrder', narrative: [{ stepNumber: 1, type: 'local', description: 'Read the order.' }] },
        ],
      },
    ],
    ...(o.files ? { files: o.files } : {}),
  };
}

/** The order desk's code: the key check, the workflow, and a router that imports the key check (or not). */
export function orderDeskCode(routerImportsGuard: boolean): Record<string, string> {
  return {
    'src/orders/api-key-check.ts': [
      'export function admit(key: string): void {',
      '  if (key.length === 0) throw new Error(\'KEY_UNKNOWN\');',
      '}',
      '',
    ].join('\n'),
    'src/orders/order-workflow.ts': [
      'export function placeOrder(): string {',
      '  return \'placed\';',
      '}',
      '',
      'export function findOrder(): string {',
      '  return \'found\';',
      '}',
      '',
    ].join('\n'),
    'src/orders/order-portal.ts': [
      ...(routerImportsGuard ? ['import { admit as checkKey } from \'./api-key-check.js\';'] : []),
      'import { placeOrder, findOrder } from \'./order-workflow.js\';',
      '',
      'export function submitOrder(): string {',
      '  return placeOrder();',
      '}',
      '',
      'export function getOrder(): string {',
      '  return findOrder();',
      '}',
      '',
      'export function handleOrderRequest(method: string, key: string): string {',
      ...(routerImportsGuard ? ['  checkKey(key);'] : ['  void key;']),
      '  return method === \'POST\' ? submitOrder() : getOrder();',
      '}',
      '',
    ].join('\n'),
  };
}

export default [
  // -------------------------------------------------------------------------
  // GUARD_NOT_A_GUARD
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'GUARD_NOT_A_GUARD',
    severity: 'error',
    anchoredTo: 'order-portal',
    expectFire: true,
    scenario: 'The order desk lists the API-key check as a guard, but the key check is a plain Orchestrator, not one of the guard variant.',
    tree: orderDesk({ guardVariant: null }),
  }),
  defineRuleFixture({
    code: 'GUARD_NOT_A_GUARD',
    expectFire: false,
    reason: 'The key check is an Orchestrator of the guard variant the Portal depends on: a real guard.',
    scenario: 'The order desk lists its API-key check, an Orchestrator of the guard variant it depends on, as a guard.',
    tree: orderDesk(),
  }),

  // -------------------------------------------------------------------------
  // GUARD_METHOD_UNKNOWN
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'GUARD_METHOD_UNKNOWN',
    severity: 'error',
    anchoredTo: 'order-portal',
    expectFire: true,
    scenario: 'The order desk runs the key check\'s "verify" method, which the key check\'s contract does not declare (it declares admit).',
    tree: orderDesk({ guards: [{ component: 'api-key-check', method: 'verify', auth: API_KEY }] }),
  }),
  defineRuleFixture({
    code: 'GUARD_METHOD_UNKNOWN',
    expectFire: false,
    reason: 'admit is on the key check\'s contract.',
    scenario: 'The order desk runs the key check\'s admit method, which its contract declares.',
    tree: orderDesk(),
  }),

  // -------------------------------------------------------------------------
  // GUARD_VERB_UNKNOWN
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'GUARD_VERB_UNKNOWN',
    severity: 'error',
    anchoredTo: 'order-portal',
    expectFire: true,
    scenario: 'The key check is limited to a cancelOrder verb the order desk does not serve.',
    tree: orderDesk({ guards: [{ component: 'api-key-check', method: 'admit', auth: API_KEY, verbs: ['cancelOrder'] }] }),
  }),
  defineRuleFixture({
    code: 'GUARD_VERB_UNKNOWN',
    expectFire: false,
    reason: 'submitOrder is one of the order desk\'s verbs.',
    scenario: 'The key check is limited to the submitOrder verb the order desk serves.',
    tree: orderDesk({ guards: [{ component: 'api-key-check', method: 'admit', auth: API_KEY, verbs: ['submitOrder'] }] }),
  }),

  // -------------------------------------------------------------------------
  // GUARD_DUPLICATE
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'GUARD_DUPLICATE',
    severity: 'error',
    anchoredTo: 'order-portal',
    expectFire: true,
    scenario: 'The order desk lists its API-key check twice in its pipeline.',
    tree: orderDesk({ guards: [
      { component: 'api-key-check', method: 'admit', auth: API_KEY },
      { component: 'api-key-check', method: 'admit', verbs: ['submitOrder'] },
    ] }),
  }),
  defineRuleFixture({
    code: 'GUARD_DUPLICATE',
    expectFire: false,
    reason: 'Each guard is listed once, in its place.',
    scenario: 'The order desk lists its API-key check once.',
    tree: orderDesk(),
  }),

  // -------------------------------------------------------------------------
  // GUARD_RESTATED
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'GUARD_RESTATED',
    severity: 'notice',
    anchoredTo: 'order_portal_impl',
    expectFire: true,
    scenario: 'The submitOrder narrative calls the key check itself, though the pipeline already runs it for every verb.',
    tree: orderDesk({ submitNarrative: [
      { stepNumber: 1, type: 'call', description: 'Check the partner key.', targetComponent: 'api-key-check', targetMethod: 'admit' },
      { stepNumber: 2, type: 'call', description: 'Hand the order to the workflow.', targetComponent: 'order-workflow', targetMethod: 'placeOrder' },
    ] }),
  }),
  defineRuleFixture({
    code: 'GUARD_RESTATED',
    expectFire: false,
    reason: 'The verb leaves the key check to the pipeline.',
    scenario: 'The submitOrder narrative hands the order to the workflow; the pipeline checks the key before it.',
    tree: orderDesk(),
  }),

  // -------------------------------------------------------------------------
  // GUARD_UNREALIZED
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'GUARD_UNREALIZED',
    severity: 'notice',
    anchoredTo: 'order_portal_impl',
    expectFire: true,
    scenario: 'The order desk\'s router never imports the key check\'s file, so the guard is not registered where requests arrive.',
    tree: orderDesk({ router: 'handleOrderRequest', files: orderDeskCode(false) }),
  }),
  defineRuleFixture({
    code: 'GUARD_UNREALIZED',
    severity: 'notice',
    anchoredTo: 'order_portal_impl',
    expectFire: true,
    scenario: 'The order desk declares no router, so where its key check is registered is said as unjudged rather than passed.',
    tree: orderDesk({ files: orderDeskCode(true) }),
  }),
  defineRuleFixture({
    code: 'GUARD_UNREALIZED',
    expectFire: false,
    reason: 'The router file imports the key check\'s file (under another name), which registers the guard.',
    scenario: 'The order desk\'s router imports the key check as checkKey and runs it before dispatching each request.',
    tree: orderDesk({ router: 'handleOrderRequest', files: orderDeskCode(true) }),
  }),

  // -------------------------------------------------------------------------
  // SCOPE_UNDECLARED
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'SCOPE_UNDECLARED',
    severity: 'error',
    anchoredTo: 'iorder_portal',
    expectFire: true,
    scenario: 'submitOrder requires the orders:write scope, but the API-key scheme that runs for it offers no scopes.',
    tree: orderDesk({ submitScopes: ['orders:write'] }),
  }),
  defineRuleFixture({
    code: 'SCOPE_UNDECLARED',
    expectFire: false,
    reason: 'The key check\'s scheme, which runs for submitOrder, offers orders:write.',
    scenario: 'submitOrder requires orders:write, and the partner API-key scheme lists orders:write among the scopes a key grants.',
    tree: orderDesk({
      submitScopes: ['orders:write'],
      guards: [{ component: 'api-key-check', method: 'admit', auth: { ...API_KEY, scopes: [{ name: 'orders:write', description: 'Place orders.' }] } }],
    }),
  }),

  // -------------------------------------------------------------------------
  // ERROR_CODE_UNKNOWN
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'ERROR_CODE_UNKNOWN',
    severity: 'warning',
    anchoredTo: 'order-portal',
    expectFire: true,
    scenario: 'The order desk maps ORDER_LOST, a code no failure type of its verbs or its key check holds.',
    tree: orderDesk({ errors: [{ code: 'ORDER_LOST', status: 404 }] }),
  }),
  defineRuleFixture({
    code: 'ERROR_CODE_UNKNOWN',
    expectFire: false,
    reason: 'ORDER_NOT_FOUND is a value of the verbs\' failure type, and KEY_UNKNOWN of the key check\'s.',
    scenario: 'The order desk maps ORDER_NOT_FOUND to 404 and the key check\'s KEY_UNKNOWN to 401.',
    tree: orderDesk({ errors: [{ code: 'ORDER_NOT_FOUND', status: 404 }, { code: 'KEY_UNKNOWN', status: 401 }] }),
  }),

  // -------------------------------------------------------------------------
  // ERROR_MAPPING_TRANSPORT
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'ERROR_MAPPING_TRANSPORT',
    severity: 'error',
    anchoredTo: 'order-portal',
    expectFire: true,
    scenario: 'The order desk answers ORDER_NOT_FOUND with HTTP 200, which is no failure status.',
    tree: orderDesk({ errors: [{ code: 'ORDER_NOT_FOUND', status: 200 }] }),
  }),
  defineRuleFixture({
    code: 'ERROR_MAPPING_TRANSPORT',
    severity: 'error',
    anchoredTo: 'order-portal',
    expectFire: true,
    scenario: 'An order desk served over a message bus maps failures to statuses, which a bus has none of.',
    tree: orderDesk({ transport: 'MessageBus', errors: [{ code: 'ORDER_NOT_FOUND', status: 404 }] }),
  }),
  defineRuleFixture({
    code: 'ERROR_MAPPING_TRANSPORT',
    expectFire: false,
    reason: '404 is an HTTP failure status.',
    scenario: 'The order desk answers ORDER_NOT_FOUND with HTTP 404.',
    tree: orderDesk({ errors: [{ code: 'ORDER_NOT_FOUND', status: 404 }] }),
  }),

  // -------------------------------------------------------------------------
  // ERROR_UNMAPPED
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'ERROR_UNMAPPED',
    severity: 'notice',
    anchoredTo: 'order-portal',
    expectFire: true,
    scenario: 'The order desk maps ORDER_NOT_FOUND only, so ORDER_ALREADY_PLACED and the key check\'s KEY_UNKNOWN answer the default failure.',
    tree: orderDesk({ errors: [{ code: 'ORDER_NOT_FOUND', status: 404 }] }),
  }),
  defineRuleFixture({
    code: 'ERROR_UNMAPPED',
    expectFire: false,
    reason: 'Every failure value of the verbs and of the key check is mapped.',
    scenario: 'The order desk maps every order failure and the key check\'s failure to a status.',
    tree: orderDesk({ errors: [
      { code: 'ORDER_NOT_FOUND', status: 404 },
      { code: 'ORDER_ALREADY_PLACED', status: 409 },
      { code: 'KEY_UNKNOWN', status: 401 },
    ] }),
  }),

  // -------------------------------------------------------------------------
  // ERROR_CODE_DUPLICATE
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'ERROR_CODE_DUPLICATE',
    severity: 'error',
    anchoredTo: 'order-portal',
    expectFire: true,
    scenario: 'The order desk maps ORDER_NOT_FOUND twice, once to 404 and once to 410.',
    tree: orderDesk({ errors: [{ code: 'ORDER_NOT_FOUND', status: 404 }, { code: 'ORDER_NOT_FOUND', status: 410 }] }),
  }),
  defineRuleFixture({
    code: 'ERROR_CODE_DUPLICATE',
    expectFire: false,
    reason: 'Each code is mapped once.',
    scenario: 'The order desk maps ORDER_NOT_FOUND to 404 and ORDER_ALREADY_PLACED to 409.',
    tree: orderDesk({ errors: [{ code: 'ORDER_NOT_FOUND', status: 404 }, { code: 'ORDER_ALREADY_PLACED', status: 409 }] }),
  }),
];
