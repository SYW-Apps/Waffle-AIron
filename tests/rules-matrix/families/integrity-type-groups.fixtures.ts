/**
 * Groups as a tree of reasoned namespaces — src/core/rules/integrity/groups.ts.
 *
 * Documented intents pinned here (the rule's description):
 *  - TYPE_GROUP_UNKNOWN (error): a type names a group no group spec declares.
 *  - GROUP_PARENT_UNKNOWN (error): a group names a parent that does not exist.
 *  - GROUP_CYCLE (error): a group's parent chain leads back to the group.
 *  - GROUP_PARENT_CROSS_HOME (error): the parent exists but lives in another
 *    home (the shared types folder or one subsystem's) — a group and its
 *    parent share one home.
 *  - TYPE_GROUP_MISPLACED (warning): a group file outside its parent's folder,
 *    or a type file outside its group's folder; `wairon doctor --fix` moves it.
 *
 *  - GROUP_UNKNOWN (error): a component or subsystem names a group no spec declares.
 *  - GROUP_HOLDS_MISMATCH (error): a member sits in a group holding another kind.
 *  - GROUP_UNREASONED (warning): a group without a stated intent and responsibility.
 *  - GROUP_MISPLACED (warning): a component file outside its group's folder.
 *
 * The first shape is a shared-contracts library: a few nested groups
 * (platform > runtime > vm) over many root-level types, no subsystem. Every
 * group and grouped type is written raw under .wai/specs/types, where the
 * loader finds it, so the folders say exactly what the scenario says.
 */
import { defineRuleFixture, type FixtureTree } from '../harness.js';

const STAMP = "'2026-01-01T00:00:00.000Z'";

/** One group document. */
function groupDoc(id: string, fields: Record<string, string> = {}): string {
  const extra = Object.entries(fields).map(([k, v]) => `${k}: ${v}\n`).join('');
  return `kind: group\nid: ${id}\nname: ${id}\n${extra}createdAt: ${STAMP}\nupdatedAt: ${STAMP}\n`;
}

/** One value-object type document, in a group when it names one. */
function typeDoc(id: string, group?: string): string {
  return [
    'kind: value-object',
    `id: ${id}`,
    `name: ${id}`,
    'description: A contract type of the shared runtime library.',
    ...(group ? [`group: ${group}`] : []),
    'fields:',
    '  - name: value',
    '    type: string',
    '    optional: false',
    'methods: []',
    `createdAt: ${STAMP}`,
    `updatedAt: ${STAMP}`,
    '',
  ].join('\n');
}

const TYPES = '.wai/specs/types';
const COMPONENTS = '.wai/specs/components';

/** One group of components of the ledger-core subsystem, with its reasoning stated in full. */
function componentGroupDoc(id: string): string {
  return groupDoc(id, {
    holds: 'components',
    subsystem: 'ledger-core',
    intent: "'Posting components belong apart from the reporting ones because they change when the booking rules change.'",
    responsibility: "'Holds the components that turn a payment into balanced ledger entries, and nothing that only reads them.'",
  });
}

/** One component document of the ledger-core subsystem, in a group when it names one. */
function componentDoc(id: string, subsystem: string, group?: string): string {
  return [
    'schemaVersion: 1.0.0',
    `id: ${id}`,
    `name: ${id}`,
    'description: The orchestrator that posts a payment to the ledger.',
    'componentType: Orchestrator',
    `subsystem: ${subsystem}`,
    ...(group ? [`group: ${group}`] : []),
    'dependsOn: []',
    'owns: []',
    `createdAt: ${STAMP}`,
    `updatedAt: ${STAMP}`,
    '',
  ].join('\n');
}

/** The sound platform > runtime > vm tree with a type in the innermost group, every file where its chain names it. */
function soundFiles(): Record<string, string> {
  return {
    [`${TYPES}/platform/.index.yaml`]: groupDoc('platform'),
    [`${TYPES}/platform/runtime/.index.yaml`]: groupDoc('runtime', { parent: 'platform' }),
    [`${TYPES}/platform/runtime/vm/.index.yaml`]: groupDoc('vm', { parent: 'runtime' }),
    [`${TYPES}/platform/runtime/vm/heap-snapshot.yaml`]: typeDoc('heap-snapshot', 'vm'),
    [`${TYPES}/frame-header.yaml`]: typeDoc('frame-header'),
  };
}

const tree = (files: Record<string, string>): FixtureTree => ({ files });

/** The files without one path, plus extra files. */
function withoutKey(files: Record<string, string>, drop: string, add: Record<string, string>): Record<string, string> {
  const kept = Object.fromEntries(Object.entries(files).filter(([k]) => k !== drop));
  return { ...kept, ...add };
}

export default [
  // ---- TYPE_GROUP_UNKNOWN --------------------------------------------------
  defineRuleFixture({
    code: 'TYPE_GROUP_UNKNOWN',
    severity: 'error',
    anchoredTo: 'heap-snapshot',
    expectFire: true,
    scenario: 'The heap-snapshot contract type names the group "vm-state", a typo of the vm group no group spec declares.',
    tree: tree({
      ...soundFiles(),
      [`${TYPES}/platform/runtime/vm/heap-snapshot.yaml`]: typeDoc('heap-snapshot', 'vm-state'),
    }),
  }),
  defineRuleFixture({
    code: 'TYPE_GROUP_UNKNOWN',
    expectFire: false,
    reason: 'The group the type names is declared, three levels down the platform tree.',
    scenario: 'The heap-snapshot contract type names the vm group, which the platform > runtime > vm tree declares.',
    tree: tree(soundFiles()),
  }),

  // ---- GROUP_PARENT_UNKNOWN ------------------------------------------------
  defineRuleFixture({
    code: 'GROUP_PARENT_UNKNOWN',
    severity: 'error',
    anchoredTo: 'runtime',
    expectFire: true,
    scenario: 'The runtime group names the parent "platform-core", which no group spec declares.',
    tree: tree({
      ...soundFiles(),
      [`${TYPES}/platform/runtime/.index.yaml`]: groupDoc('runtime', { parent: 'platform-core' }),
    }),
  }),
  defineRuleFixture({
    code: 'GROUP_PARENT_UNKNOWN',
    expectFire: false,
    reason: 'A parent that exists is the sanctioned shape; a top-level group names none.',
    scenario: 'The runtime group names the platform group, which exists beside it.',
    tree: tree(soundFiles()),
  }),

  // ---- GROUP_CYCLE ---------------------------------------------------------
  defineRuleFixture({
    code: 'GROUP_CYCLE',
    severity: 'error',
    anchoredTo: 'platform',
    expectFire: true,
    scenario: 'After a bad merge the platform group names its own descendant vm as its parent, so the chain platform > runtime > vm > platform never ends.',
    tree: tree({
      ...soundFiles(),
      [`${TYPES}/platform/.index.yaml`]: groupDoc('platform', { parent: 'vm' }),
    }),
  }),
  defineRuleFixture({
    code: 'GROUP_CYCLE',
    expectFire: false,
    reason: 'The chain of every group ends at a top-level group.',
    scenario: 'The platform > runtime > vm chain ends at the top-level platform group.',
    tree: tree(soundFiles()),
  }),

  // ---- GROUP_PARENT_CROSS_HOME ---------------------------------------------
  defineRuleFixture({
    code: 'GROUP_PARENT_CROSS_HOME',
    severity: 'error',
    anchoredTo: 'runtime',
    expectFire: true,
    scenario: 'The runtime group is homed in the vm-runtime subsystem while its parent platform lives in the shared types folder.',
    tree: {
      subsystems: [{ id: 'vm-runtime', description: 'The virtual machine runtime of the shared contracts library.' }],
      files: {
        ...soundFiles(),
        [`${TYPES}/platform/runtime/.index.yaml`]: groupDoc('runtime', { parent: 'platform', subsystem: 'vm-runtime' }),
      },
    },
  }),
  defineRuleFixture({
    code: 'GROUP_PARENT_CROSS_HOME',
    expectFire: false,
    reason: 'A group and its parent share one home, here the shared types folder.',
    scenario: 'The runtime group and its platform parent both live in the shared types folder.',
    tree: {
      subsystems: [{ id: 'vm-runtime', description: 'The virtual machine runtime of the shared contracts library.' }],
      files: soundFiles(),
    },
  }),

  // ---- TYPE_GROUP_MISPLACED ------------------------------------------------
  defineRuleFixture({
    code: 'TYPE_GROUP_MISPLACED',
    severity: 'warning',
    anchoredTo: 'heap-snapshot',
    expectFire: true,
    scenario: 'The heap-snapshot type names the vm group but its file was left at the top of the types folder when the groups were reorganized.',
    tree: tree(withoutKey(soundFiles(), `${TYPES}/platform/runtime/vm/heap-snapshot.yaml`, { [`${TYPES}/heap-snapshot.yaml`]: typeDoc('heap-snapshot', 'vm') })),
  }),
  defineRuleFixture({
    code: 'TYPE_GROUP_MISPLACED',
    severity: 'warning',
    anchoredTo: 'runtime',
    expectFire: true,
    scenario: 'The runtime group names platform as its parent but its folder sits at the top of the types folder, outside the platform folder.',
    tree: tree({
      [`${TYPES}/platform/.index.yaml`]: groupDoc('platform'),
      [`${TYPES}/runtime/.index.yaml`]: groupDoc('runtime', { parent: 'platform' }),
      [`${TYPES}/frame-header.yaml`]: typeDoc('frame-header'),
    }),
  }),
  defineRuleFixture({
    code: 'TYPE_GROUP_MISPLACED',
    expectFire: false,
    reason: 'Every group folder sits inside its parent folder and every grouped type beside its group index.',
    scenario: 'The platform > runtime > vm folders mirror the parent chain and the heap-snapshot type sits beside the vm group index.',
    tree: tree(soundFiles()),
  }),

  // ---- GROUP_UNKNOWN / GROUP_HOLDS_MISMATCH / GROUP_UNREASONED / GROUP_MISPLACED ----
  // The shape: a payments system with a ledger-core subsystem whose components sit in a "posting" group.
  defineRuleFixture({
    code: 'GROUP_UNKNOWN',
    severity: 'error',
    anchoredTo: 'posting-orchestrator',
    expectFire: true,
    scenario: 'The posting-orchestrator component names the group "postings", a typo of the posting group no group spec declares.',
    tree: {
      subsystems: [{ id: 'ledger-core' }],
      components: [{ id: 'posting-orchestrator', group: 'postings' }],
      files: { [`${COMPONENTS}/posting/.index.yaml`]: componentGroupDoc('posting') },
    },
  }),
  defineRuleFixture({
    code: 'GROUP_UNKNOWN',
    expectFire: false,
    reason: 'The group the component names is declared and holds components of its subsystem.',
    scenario: 'The posting-orchestrator component names the posting group, declared for components of the ledger-core subsystem.',
    tree: {
      subsystems: [{ id: 'ledger-core' }],
      components: [{ id: 'posting-orchestrator', group: 'posting' }],
      files: { [`${COMPONENTS}/posting/.index.yaml`]: componentGroupDoc('posting') },
    },
  }),
  defineRuleFixture({
    code: 'GROUP_HOLDS_MISMATCH',
    severity: 'error',
    anchoredTo: 'posting-orchestrator',
    expectFire: true,
    scenario: 'The posting-orchestrator component sits in the "money" group, which holds types, not components.',
    tree: {
      subsystems: [{ id: 'ledger-core' }],
      components: [{ id: 'posting-orchestrator', group: 'money' }],
      files: { [`${TYPES}/money/.index.yaml`]: groupDoc('money') },
    },
  }),
  defineRuleFixture({
    code: 'GROUP_HOLDS_MISMATCH',
    expectFire: false,
    reason: 'The component sits in a group that holds components, homed in its own subsystem.',
    scenario: 'The posting-orchestrator component sits in the posting group, which holds components of ledger-core.',
    tree: {
      subsystems: [{ id: 'ledger-core' }],
      components: [{ id: 'posting-orchestrator', group: 'posting' }],
      files: { [`${COMPONENTS}/posting/.index.yaml`]: componentGroupDoc('posting') },
    },
  }),
  defineRuleFixture({
    code: 'GROUP_UNREASONED',
    severity: 'warning',
    anchoredTo: 'posting',
    expectFire: true,
    scenario: 'The posting group of ledger components was created with a one-word intent and no responsibility, so no reader can tell why it exists.',
    tree: {
      subsystems: [{ id: 'ledger-core' }],
      components: [{ id: 'posting-orchestrator', group: 'posting' }],
      files: { [`${COMPONENTS}/posting/.index.yaml`]: groupDoc('posting', { holds: 'components', subsystem: 'ledger-core', intent: 'posting' }) },
    },
  }),
  defineRuleFixture({
    code: 'GROUP_UNREASONED',
    expectFire: false,
    reason: 'Both the intent and the responsibility are stated in full sentences.',
    scenario: 'The posting group states why posting components belong apart and what the group holds together.',
    tree: {
      subsystems: [{ id: 'ledger-core' }],
      components: [{ id: 'posting-orchestrator', group: 'posting' }],
      files: { [`${COMPONENTS}/posting/.index.yaml`]: componentGroupDoc('posting') },
    },
  }),
  defineRuleFixture({
    code: 'GROUP_MISPLACED',
    severity: 'warning',
    anchoredTo: 'posting-orchestrator',
    expectFire: true,
    scenario: 'The posting-orchestrator component names the posting group but its file was left at the top of the components folder.',
    tree: {
      subsystems: [{ id: 'ledger-core' }],
      components: [{ id: 'posting-orchestrator', group: 'posting' }],
      files: { [`${COMPONENTS}/posting/.index.yaml`]: componentGroupDoc('posting') },
    },
  }),
  defineRuleFixture({
    code: 'GROUP_MISPLACED',
    expectFire: false,
    reason: 'The component file sits beside the index of its group.',
    scenario: 'The posting-orchestrator component file sits in the posting folder beside the group index.',
    tree: {
      subsystems: [{ id: 'ledger-core' }],
      files: {
        [`${COMPONENTS}/posting/.index.yaml`]: componentGroupDoc('posting'),
        [`${COMPONENTS}/posting/posting-orchestrator.yaml`]: componentDoc('posting-orchestrator', 'ledger-core', 'posting'),
      },
    },
  }),
];
