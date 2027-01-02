/**
 * RUNTIME_MECHANIC_IN_CONTRACT and DEADLINE_RESTATED fixtures
 * (src/core/rules/heuristic/runtime-mechanics.ts, signature-mechanics.ts).
 *
 * Documented intent: a contract is neutral. A parameter NAMED as a runtime
 * mechanic (ct, cancellationToken, serviceProvider, cancel) is reported where
 * it is stated — a contract method, or a signature type — unless its type is a
 * mechanic TYPE_NOT_NEUTRAL already reports. A deadline or timeout parameter on
 * a method whose deadline policy is required or optional restates the method's
 * deadline; under policy none it is data (a delivery deadline).
 */
import { defineRuleFixture } from '../harness.js';

const SYSTEM = { name: 'Parcelworks', vision: 'Ships parcels for web shops across the Benelux.' };
const SHIPPING = { id: 'shipping', description: 'Parcel intake, labels and delivery planning.' };
const PRINTER = { id: 'label-printer', componentType: 'Orchestrator', description: 'Prints shipping labels for parcels.' };

const printer = (methods: Record<string, unknown>[]) => ({
  system: SYSTEM,
  subsystems: [SHIPPING],
  components: [PRINTER],
  interfaces: [{ id: 'ilabel_printer', component: 'label-printer', methods }],
});

export default [
  defineRuleFixture({
    code: 'RUNTIME_MECHANIC_IN_CONTRACT',
    severity: 'warning',
    anchoredTo: 'ilabel_printer',
    expectFire: true,
    scenario: 'The label printer contract takes a "ct" parameter beside the parcel id, a C# cancellation token leaking into a neutral contract.',
    tree: printer([{ name: 'printLabel', params: [{ name: 'parcelId', type: 'string' }, { name: 'ct', type: 'string' }], returns: 'void' }]),
  }),
  defineRuleFixture({
    code: 'RUNTIME_MECHANIC_IN_CONTRACT',
    severity: 'warning',
    anchoredTo: 'label_job',
    expectFire: true,
    scenario: 'The label job signature type that every print method takes its signature from carries a "serviceProvider" parameter, a DI container in the contract.',
    tree: {
      system: SYSTEM,
      subsystems: [SHIPPING],
      components: [PRINTER],
      interfaces: [{ id: 'ilabel_printer', component: 'label-printer', methods: [{ name: 'printLabel', signatureFrom: 'label_job' }] }],
      types: [{ id: 'label_job', kind: 'signature', fields: [], params: [{ name: 'parcelId', type: 'string' }, { name: 'serviceProvider', type: 'string' }], returns: 'void' }],
    },
  }),
  defineRuleFixture({
    code: 'RUNTIME_MECHANIC_IN_CONTRACT',
    expectFire: false,
    reason: 'The contract states a deadline on the method and takes only domain parameters; a request record named "request" is a domain type.',
    scenario: 'The label printer contract takes the parcel id and a label request record, and states its deadline as a property of the method.',
    tree: {
      ...printer([{ name: 'printLabel', params: [{ name: 'parcelId', type: 'string' }, { name: 'request', type: 'label_request' }], returns: 'void', deadline: { policy: 'optional' } }]),
      types: [{ id: 'label_request', kind: 'value-object', fields: [{ name: 'copies', type: 'int' }] }],
    },
  }),
  defineRuleFixture({
    code: 'DEADLINE_RESTATED',
    severity: 'warning',
    anchoredTo: 'ilabel_printer',
    expectFire: true,
    scenario: 'The label printer method requires a deadline and also takes a "timeout" parameter, stating the same deadline twice.',
    tree: printer([{ name: 'printLabel', params: [{ name: 'parcelId', type: 'string' }, { name: 'timeout', type: 'duration' }], returns: 'void', deadline: { policy: 'required', limit: '30s' } }]),
  }),
  defineRuleFixture({
    code: 'DEADLINE_RESTATED',
    expectFire: false,
    reason: 'Under policy none the method takes no deadline, so a "deadline" parameter is real data: the date a parcel must be delivered by.',
    scenario: 'The delivery planner takes the customer\'s delivery deadline as data and declares that the method itself takes no deadline.',
    tree: printer([{ name: 'printLabel', params: [{ name: 'parcelId', type: 'string' }, { name: 'deadline', type: 'datetime' }], returns: 'void', deadline: { policy: 'none' } }]),
  }),
];
