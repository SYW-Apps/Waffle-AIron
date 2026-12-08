import { holdsState, isLogic, methodSourceFile, pathKey, type ComponentSpec, type ImplementationSpec } from '../../../models/index.js';
import { RuleContext, SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// HIDDEN_STATE — the enforcement half of the fields-vs-Store criterion.
//
// The doctrine: a component's own fields hold only wiring/config/ephemeral
// state; anything written after construction AND read across separate
// entrypoint activations is domain state and belongs in a Store (or a Store
// with durability: cache, for memo state). This lint is the honest STATIC
// approximation: module-scope mutable bindings (`let`/`var`) and mutated const containers in a file whose
// mapped components are exclusively STATELESS LOGIC — logic that holds no
// state of its own, which is an Orchestrator (or a Specialist until it is
// migrated). A component maps every file its implementations name: each
// implementation's sourcePath and each method's own sourcePath.
//
// Deliberately conservative:
//  - exact analysis grade only (lower grades never guess);
//  - files mapped to ANY component that is not stateless logic are exempt: a
//    shared file hosting a data or boundary component's state is that
//    component's business (N:1 collapse), and a Supervisor or Actor holds
//    runtime state by definition;
//  - a file dialed conformance: off is no mapping evidence: the
//    implementation's own sourcePath when the implementation is off, and a
//    method's file when that method's dial (its own, else the
//    implementation's) is off;
//  - a module-scope const container (Map, Set, WeakMap, WeakSet, array or
//    object literal) counts when a function, method or accessor body writes it
//    by that name; a container reached through another name is not followed —
//    the finding text says what was measured, never more.
// ---------------------------------------------------------------------------

/** Stateless logic: logic that holds no state of its own between calls. */
const isStatelessLogic = (component: ComponentSpec): boolean => isLogic(component) && !holdsState(component);

export const hiddenStateRule: SddRule = {
  name: 'hidden-state',
  judges: 'code',
  description:
    'The fields-vs-Store criterion, statically approximated: module-scope mutable bindings (let/var), and module-scope const containers (a Map, Set, WeakMap, WeakSet, array or object literal) that a function, method or accessor body in the file mutates, in a source file mapped EXCLUSIVELY to logic that holds no state (a component whose type isLogic() and not holdsState(): an Orchestrator, or a Specialist until it is retired) are flagged as hidden held state. A const container filled only while the module loads is wiring and is not flagged; one a function writes is state written after construction, which is the common way such state is written. A component maps every file its implementations and their methods name. State a logic component keeps for itself is invisible to the spec, the canvas, and every persistence rule: promote it to a Store (durability: cache for loss-safe memo state, ram-projection for state rebuilt each run), or lint.allow with the reason it is genuinely wiring or ephemeral. Supervisor and Actor files may hold runtime state. Exact analysis grade only; files also mapped to data or boundary components are exempt (N:1 collapse). A container reached through another name (an alias, or one passed to a helper that writes it) is beyond this check, and the finding says what was measured.',
  codes: [
    { code: 'HIDDEN_STATE', defaultSeverity: 'warning', summary: 'Module-scope mutable binding, or a module-scope const container a function writes, in a file mapped only to stateless logic (Orchestrators) — held state hiding outside a Store, Supervisor or Actor' },
  ],
  check(ctx: RuleContext) {
    // Source file → the implementations mapping it (with their components).
    const code = ctx.codeIndex();
    const byPath = new Map<string, { impl: ImplementationSpec; component: ComponentSpec }[]>();
    for (const impl of ctx.implementations) {
      const contract = ctx.interfaceMap.get(impl.contract);
      const component = contract ? ctx.componentMap.get(contract.component) : undefined;
      if (!component) continue;
      if (ctx.isInChainedSubproject(component.subsystem)) continue;
      // The conformance dial decides which named files are trusted mapping
      // evidence (off marks generated or vendored code): the implementation's
      // own sourcePath unless it is off, and each method's file unless the
      // method's dial — its own, else the implementation's — is off.
      const trusted: string[] = [];
      if (impl.sourcePath && impl.conformance !== 'off') trusted.push(impl.sourcePath);
      for (const method of impl.methods) {
        if ((method.conformance ?? impl.conformance) === 'off') continue;
        const file = methodSourceFile(method, impl.sourcePath);
        if (file) trusted.push(file);
      }
      for (const file of trusted) {
        const key = pathKey(file);
        const list = byPath.get(key) ?? [];
        if (list.some(m => m.impl === impl)) continue;
        list.push({ impl, component });
        byPath.set(key, list);
      }
    }

    // Only exact-grade analyzed files are judged, so the code index's own
    // exact-grade set is the loop: lower grades never guess.
    for (const path of code.exactPaths) {
      const facts = code.factsAt(path)!;
      const bindings = facts.topLevelMutableBindings ?? [];
      const containers = facts.topLevelMutatedContainers ?? [];
      if (bindings.length === 0 && containers.length === 0) continue;

      const mapped = byPath.get(path) ?? [];
      if (mapped.length === 0) continue;
      if (!mapped.every(m => isStatelessLogic(m.component))) continue;

      const anchor = [...mapped].sort((a, b) => a.impl.id.localeCompare(b.impl.id))[0];
      const compList = [...new Set(mapped.map(m => `${m.component.id} (${m.component.componentType})`))].join(', ');
      const held = [
        ...(bindings.length > 0 ? [`module-scope mutable binding(s) ${bindings.map(b => `"${b}"`).join(', ')}`] : []),
        ...(containers.length > 0 ? [`module-scope const container(s) ${containers.map(b => `"${b}"`).join(', ')} that a function writes after the module loaded`] : []),
      ].join(' and ');
      ctx.addIssue(
        'warning',
        'HIDDEN_STATE',
        `"${facts.path}" holds ${held} while realizing only stateless logic components (${compList}). State written after construction and read across invocations belongs in a Store — visible to the spec — not inside a logic component (a loss-safe memo belongs in a Store with durability: cache, state rebuilt each run in one with durability: ram-projection). Promote the state, or lint.allow with the reason it is genuinely wiring/ephemeral. (Measured: let/var at module scope, and module-scope const containers a function body mutates by name, exact grade; a container reached through another name is beyond this check.)`,
        anchor.impl.id,
        mapped.some(m => ctx.isImplementationDraft(m.impl)),
      );
    }
  },
};
