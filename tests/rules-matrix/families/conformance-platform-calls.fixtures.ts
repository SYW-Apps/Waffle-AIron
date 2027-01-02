/**
 * PLATFORM_CALL_IN_LOGIC fixtures (src/core/rules/conformance/platform-calls.ts).
 *
 * Documented intent: logic that reads the clock or randomness directly cannot
 * be replayed or tested. A pure or read Orchestrator is always judged; a
 * workflow Orchestrator or an Actor only when the project has a clock-variant
 * Adapter. Only reads count (Date.now, a no-argument `new Date()`, never
 * Date.parse or `new Date(value)`), and an imported Date is the project's own.
 */
import { defineRuleFixture } from '../harness.js';

const SYSTEM = { name: 'Parcelworks', vision: 'Ships parcels for web shops across the Benelux.' };
const ROUTING = { id: 'routing', description: 'Delivery route planning.' };

const tree = (source: string, extra: { dependencyClass?: string; clockPort?: boolean } = {}) => ({
  system: SYSTEM,
  subsystems: [ROUTING],
  components: [
    { id: 'route-planner', componentType: 'Orchestrator', description: 'Plans the delivery route of a parcel.', ...(extra.dependencyClass ? { dependencyClass: extra.dependencyClass } : {}) },
    ...(extra.clockPort ? [{ id: 'system-clock', componentType: 'Adapter', variant: 'clock', description: 'Reads the current time.' }] : []),
  ],
  interfaces: [
    { id: 'iroute_planner', component: 'route-planner', methods: [{ name: 'planRoute', params: [{ name: 'parcelId', type: 'string' }], returns: 'string' }] },
    ...(extra.clockPort ? [{ id: 'isystem_clock', component: 'system-clock', methods: [{ name: 'now', params: [], returns: 'datetime' }] }] : []),
  ],
  implementations: [{
    id: 'route_planner_impl',
    contract: 'iroute_planner',
    sourcePath: 'src/routing/route-planner.ts',
    methods: [{ name: 'planRoute', narrative: [{ stepNumber: 1, type: 'local', description: 'Plan the route for the parcel from its depot.' }] }],
  }],
  files: { 'src/routing/route-planner.ts': source },
});

export default [
  defineRuleFixture({
    code: 'PLATFORM_CALL_IN_LOGIC',
    severity: 'warning',
    anchoredTo: 'route_planner_impl',
    expectFire: true,
    scenario: 'The pure route planner stamps each route with Date.now(), so the same parcel plans differently every time it is replayed.',
    tree: tree('export function planRoute(parcelId: string): string {\n  return `${parcelId}@${Date.now()}`;\n}\n', { dependencyClass: 'pure' }),
  }),
  defineRuleFixture({
    code: 'PLATFORM_CALL_IN_LOGIC',
    severity: 'warning',
    anchoredTo: 'route_planner_impl',
    expectFire: true,
    scenario: 'The route planner workflow builds a route id with new Date() while the platform has a clock port it should read the time through.',
    tree: tree('export function planRoute(parcelId: string): string {\n  return parcelId + new Date().toISOString();\n}\n', { clockPort: true }),
  }),
  defineRuleFixture({
    code: 'PLATFORM_CALL_IN_LOGIC',
    expectFire: false,
    reason: 'Parsing a date the caller passed (new Date(value), Date.parse) reads no clock: only reads count.',
    scenario: 'The pure route planner parses the parcel\'s requested delivery time, which the caller hands it, and reads no clock.',
    tree: tree('export function planRoute(parcelId: string): string {\n  return parcelId + new Date(parcelId).getTime() + Date.parse(parcelId);\n}\n', { dependencyClass: 'pure' }),
  }),
  defineRuleFixture({
    code: 'PLATFORM_CALL_IN_LOGIC',
    expectFire: false,
    reason: 'A workflow is judged only when the project has a clock-variant Adapter to point it at.',
    scenario: 'The route planner workflow stamps routes with Date.now() in a platform that has no clock port yet.',
    tree: tree('export function planRoute(parcelId: string): string {\n  return `${parcelId}@${Date.now()}`;\n}\n'),
  }),
];
