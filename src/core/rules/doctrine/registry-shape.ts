import { SddRule } from '../types.js';
import { maintainedRegistries } from './entrypoint-dependencies.js';

/**
 * What a Registry may be. Since 7.0 a Registry is a directory of registered
 * live things a Supervisor keeps, writing to no Store — never the write path to a Store: writes go
 * to the Store directly, invariants are pure logic the Store calls, events are
 * the workflow's. A write-path Registry is folded into its Store by
 * `wairon doctor --fix` (core_orchestrator.foldWriteRegistries).
 */
export const registryShapeRule: SddRule = {
  name: 'registry-shape',
  judges: 'design',
  description:
    'A Registry is a directory of registered live things: the handle directory a Supervisor keeps through lifecycle-effect calls, or one a Supervisor owns as its supervision state. It holds the handles itself and writes to no Store: writes go to the Store directly, the invariants a write keeps are pure logic the Store calls, and the events a write raises are the workflow\'s (or an Observer\'s). So a Registry that depends on a Store, a Supervisor keeping it or not, or that a Repository owns and no Supervisor keeps, is REGISTRY_WRITE_PATH, an error: its methods belong on the Store, and `wairon doctor --fix` folds them there — contract and implementation methods with their narratives and code linkage, every reference to the Registry retargeted to the Store, the Registry\'s specs deleted. A write-path Registry a Repository owns is this rule\'s one finding, never also REPOSITORY_CONTAINMENT; a Registry a Repository owns that a Supervisor keeps and that depends on no Store is a directory inside a data facade, and that is REPOSITORY_CONTAINMENT\'s finding, since a directory belongs to its Supervisor. A Registry standing alone that no Supervisor keeps and that depends on no Store is REGISTRY_UNSUPERVISED, a warning recoded from REGISTRY_WITHOUT_STORE since 7.0.0: either it holds the records itself — a mistyped Store: retype it Store with its honest durability — or it is a directory nobody keeps — have the Supervisor whose live things it lists maintain it through lifecycle-effect calls, or own it. An abstract Registry holds a contract and no state and is never judged: each implementing Registry is. ARCHITECTURE_VIOLATION_REGISTRY_DEP, which once held a write-path Registry to its Store, a backend Adapter and pure logic, is retired with the write path itself.',
  retiredCodes: ['ARCHITECTURE_VIOLATION_REGISTRY_DEP'],
  codes: [
    { code: 'REGISTRY_WRITE_PATH', defaultSeverity: 'error', summary: 'A Registry that depends on a Store, a Supervisor keeping it or not, or that a Repository owns and no Supervisor keeps — a write path, retired in 7.0: its methods belong on the Store, and `wairon doctor --fix` folds them there' },
    { code: 'REGISTRY_UNSUPERVISED', defaultSeverity: 'warning', recodedFrom: [{ code: 'REGISTRY_WITHOUT_STORE', since: '7.0.0' }], summary: 'Standalone Registry that no Supervisor keeps and that depends on no Store — a mistyped Store holding the records itself, or a directory nobody maintains' },
  ],
  check(ctx) {
    // Step 1: who owns each block, and the Registries a Supervisor keeps —
    // owned as its supervision state, or maintained through lifecycle calls.
    const ownership = ctx.ownershipIndex();
    const kept = new Set([...maintainedRegistries(ctx).values()].flat());

    // Step 2: each Registry. An abstract one holds a contract and no state;
    // each implementer is judged instead.
    for (const comp of ctx.components) {
      if (comp.componentType !== 'Registry' || comp.abstract === true) continue;
      const isKept = kept.has(comp.id);

      // Step 3: its owner, and the Store it writes to.
      const isDraftCtx = ctx.isComponentDraft(comp.id);
      const ownerId = ownership.ownerOf(comp.id);
      const owner = ownerId ? ctx.componentMap.get(ownerId) : undefined;
      const store = comp.dependsOn.find((depId) => ctx.componentMap.get(depId)?.componentType === 'Store');

      // Steps 4-6: a write path — it depends on a Store (a Supervisor keeping
      // it or not: a directory writes to no Store), or a Repository owns it
      // and no Supervisor keeps it (a kept one there is REPOSITORY_CONTAINMENT's).
      if (store !== undefined || (owner?.componentType === 'Repository' && !isKept)) {
        const home = store ?? owner?.owns.find((m) => ctx.componentMap.get(m)?.componentType === 'Store');
        ctx.addIssue(
          'error',
          'REGISTRY_WRITE_PATH',
          `Registry "${comp.id}" is a write path${home ? ` to Store "${home}"` : ''}. Since 7.0 a Registry is only a directory of live things a Supervisor keeps: writes go to the Store directly, the invariants a write keeps are pure logic the Store calls, and the events it raises are the workflow's or an Observer's. Its methods belong on ${home ? `"${home}"` : 'the Store'} — run \`wairon doctor --fix\` to fold them there (contract and implementation methods with their narratives and code linkage, every reference retargeted, the Registry's specs deleted).`,
          comp.id,
          isDraftCtx,
        );
        continue;
      }

      // Steps 7-8: standing alone with no Store and no Supervisor keeping it.
      if (ownerId === undefined && !isKept) {
        ctx.addIssue(
          'warning',
          'REGISTRY_UNSUPERVISED',
          `Registry "${comp.id}" stands alone and no Supervisor keeps it. A Registry is a directory of live things a Supervisor keeps — if this component holds the records itself, it is a mistyped Store: retype it Store with its honest durability (read-through for no-RAM-copy file I/O); if it lists live things, have the Supervisor that keeps them maintain it through lifecycle-effect calls, or own it; otherwise lint.allow with a reason.`,
          comp.id,
          isDraftCtx,
        );
      }
    }
  },
};
