import { describe, it, expect } from 'vitest';
import { defineRuleFixture, runRuleFixture, type FixtureTree } from '../rules-matrix/harness.js';

// ---------------------------------------------------------------------------
// Two collaborators whose contracts share a verb name (`archive`), each
// written as an object literal typed by its own interface (a port no class
// realizes). A claim on ONE of them names the shared verb; a call of the
// shared verb through the OTHER collaborator's port must never make that port
// the claimed component's, so a further verb called on it (`list`) is never
// said as the claimed component's — and where the code cannot tell which
// collaborator a port is, no component is picked for it.
// ---------------------------------------------------------------------------

const STAGE_STORE = 'export interface StageStore {\n  archive(stage: string): string;\n  record(stage: string): string;\n}\n\nexport const stageStore: StageStore = {\n  archive(stage: string): string {\n    return stage;\n  },\n  record(stage: string): string {\n    return stage;\n  },\n};\n';
const CHECKPOINT_STORE = 'export interface CheckpointStore {\n  archive(name: string): string;\n  list(): string[];\n}\n\nexport const checkpointStore: CheckpointStore = {\n  archive(name: string): string {\n    return name;\n  },\n  list(): string[] {\n    return [];\n  },\n};\n';
const DEV_HISTORY = 'import { checkpointStore } from \'./checkpoint-store.js\';\nimport { stageStore } from \'./stage-store.js\';\n\nexport function restore(stage: string): string {\n  const names = checkpointStore.list();\n  const held = checkpointStore.archive(names[0] ?? stage);\n  return stageStore.archive(held);\n}\n';

/** Ports declared in one shared module no component realizes: the receiver's file does not say which store it is. */
const PORTS = 'export interface StagePort {\n  archive(stage: string): string;\n}\n\nexport interface CheckpointPort {\n  archive(name: string): string;\n  list(): string[];\n}\n';
const DEV_HISTORY_SHARED_PORTS = 'import type { CheckpointPort, StagePort } from \'./ports.js\';\n\nexport function restore(stage: string, stages: StagePort, checkpoints: CheckpointPort): string {\n  const names = checkpoints.list();\n  const held = checkpoints.archive(names[0] ?? stage);\n  return stages.archive(held);\n}\n';

function tree(steps: Array<[string, string]>, files: Record<string, string>): FixtureTree {
  return {
    subsystems: [{ id: 'history', description: 'Keeps the project history.' }],
    components: [
      { id: 'dev_history', componentType: 'Orchestrator', description: 'Restores a stage from its checkpoint.', dependsOn: ['stage_store', 'checkpoint_store'] },
      { id: 'stage_store', componentType: 'Store', durability: 'cache', description: 'Holds stage archives.' },
      { id: 'checkpoint_store', componentType: 'Store', durability: 'cache', description: 'Holds checkpoints.' },
    ],
    interfaces: [
      { id: 'idev_history', component: 'dev_history', methods: [{ name: 'restore', description: 'Restore a stage.', signature: 'restore(stage: string): string', returns: 'string', params: [{ name: 'stage', type: 'string' }], effect: 'write' }] },
      { id: 'istage_store', component: 'stage_store', methods: [
        { name: 'archive', description: 'Archive a stage.', signature: 'archive(stage: string): string', returns: 'string', params: [{ name: 'stage', type: 'string' }], effect: 'write' },
        { name: 'record', description: 'Read a stage record.', signature: 'record(stage: string): string', returns: 'string', params: [{ name: 'stage', type: 'string' }], effect: 'read' },
      ] },
      { id: 'icheckpoint_store', component: 'checkpoint_store', methods: [
        { name: 'archive', description: 'Read a checkpoint archive.', signature: 'archive(name: string): string', returns: 'string', params: [{ name: 'name', type: 'string' }], effect: 'read' },
        { name: 'list', description: 'List the checkpoints.', signature: 'list(): list<string>', returns: 'list<string>', params: [], effect: 'read' },
      ] },
    ],
    implementations: [
      { id: 'dev_history_impl', contract: 'idev_history', sourcePath: 'src/dev-history.ts', methods: [{
        name: 'restore',
        narrative: [
          ...steps.map(([targetComponent, targetMethod], i) => ({ stepNumber: i + 1, type: 'call', targetComponent, targetMethod, description: `Call ${targetComponent}.${targetMethod}.` })),
          { stepNumber: steps.length + 1, type: 'return', outcome: 'success', description: 'Answer the archived stage.' },
        ],
      }] },
      { id: 'stage_store_impl', contract: 'istage_store', sourcePath: 'src/stage-store.ts', methods: [
        { name: 'archive', narrative: [], intent: 'Answers the stage name as its archive; it never fails.' },
        { name: 'record', narrative: [], intent: 'Answers the stage name as its record; it never fails.' },
      ] },
      { id: 'checkpoint_store_impl', contract: 'icheckpoint_store', sourcePath: 'src/checkpoint-store.ts', methods: [
        { name: 'archive', narrative: [], intent: 'Answers the checkpoint name as its archive; it never fails.' },
        { name: 'list', narrative: [], intent: 'Answers no checkpoints; it never fails.' },
      ] },
    ],
    files,
  };
}

const run = (code: string, t: FixtureTree) => runRuleFixture(defineRuleFixture({
  code, expectFire: false, reason: 'Read directly by the assertions below.',
  scenario: 'Dev history restores a stage from a checkpoint, through two stores that both archive.', tree: t,
}));

const OWN_FILES = { 'src/stage-store.ts': STAGE_STORE, 'src/checkpoint-store.ts': CHECKPOINT_STORE, 'src/dev-history.ts': DEV_HISTORY };
const SHARED_FILES = { 'src/ports.ts': PORTS, 'src/stage-store.ts': STAGE_STORE, 'src/checkpoint-store.ts': CHECKPOINT_STORE, 'src/dev-history.ts': DEV_HISTORY_SHARED_PORTS };

describe('a call through one of two collaborators sharing a verb name', () => {
  it('each store\'s own port: a call on the checkpoint store is never said as the stage store\'s', () => {
    const t = tree([['checkpoint_store', 'list'], ['checkpoint_store', 'archive'], ['stage_store', 'archive']], OWN_FILES);
    const { issues } = run('UNNARRATED_CALL', t);
    const calls = issues.filter(i => /CALL|WRITE/.test(i.code));
    expect(calls.filter(i => i.message.includes('stage_store.list'))).toEqual([]);
    expect(calls.filter(i => i.code === 'UNNARRATED_CALL')).toEqual([]);
  });

  it('each store\'s own port: the unnarrated checkpoint call is said as the checkpoint store\'s, never the claimed stage store\'s', () => {
    const t = tree([['checkpoint_store', 'list'], ['stage_store', 'archive']], OWN_FILES);
    const { matching } = run('UNNARRATED_CALL', t);
    expect(matching.some(i => i.message.includes('checkpoint_store.archive'))).toBe(true);
    expect(matching.filter(i => i.message.includes('stage_store.list'))).toEqual([]);
  });

  it('ports in one shared module: a shared verb does not make a port the claimed component\'s', () => {
    const t = tree([['stage_store', 'archive']], SHARED_FILES);
    const { matching } = run('UNNARRATED_CALL', t);
    expect(matching.filter(i => i.message.includes('stage_store.list'))).toEqual([]);
  });
});
