import { implementationReaches, isRuntimeSystem, PATTERN_TYPES } from '../../../models/index.js';
import type { ComponentSpec } from '../../../models/index.js';
import { SddRule } from '../types.js';

/**
 * Where the abstract mark may stand and what an abstraction holds. A component
 * marked abstract holds a contract several other components implement, and
 * callers depend on it, never on an implementer. The mark stands on a Portal,
 * Orchestrator, Supervisor, Actor, Store, Index, Query, Registry or Adapter,
 * never on an Observer (reached by its topic), a pattern or a UI block.
 */
export const abstractionShapeRule: SddRule = {
  name: 'abstraction-shape',
  judges: 'design',
  description:
    "An abstraction is a component marked abstract: it holds a contract several other components implement, and callers depend on it, never on an implementer. The mark stands on a Portal, Orchestrator, Supervisor, Actor, Store, Index, Query, Registry or Adapter, and never on an Observer (reached by its topic), a pattern or a UI block. An abstract Portal states only its verbs: transport, endpoints, auth, basePath, dispatch and invokedBy belong to each implementer Portal, which binds its own, and an abstract Portal never omits a verb: its contract is complete. An abstraction's own L4 carries code linkage only, the sourcePath of the file declaring the interface, trait or Protocol and, per method, the symbol naming the member (an abstraction's implementation has no symbol of its own): no narrative, intent, calls or reaches, because its methods are realized by declaration and its behaviour lives in the implementers — except a reach of a runtime entry (external_system_kind runtime), a working library the declaration itself uses (async-trait on a Rust trait), which documents the stack and is no behaviour. In a language or codebase that uses one, an abstract class is such a declaration too, whatever constructor, helpers or default bodies it also holds: the design reads only the signatures it declares for the contract's methods, and never models a body there or lets an implementer inherit one, since each implementer realizes every method of its contract in its own code (UNREALIZED_METHOD otherwise).",
  codes: [
    { code: 'ABSTRACT_NOT_ALLOWED', defaultSeverity: 'error', summary: 'abstract on an Observer, a pattern or a UI block' },
    { code: 'ABSTRACT_PORTAL_BINDS', defaultSeverity: 'error', summary: "An abstract Portal declaring a transport, endpoints, auth, basePath, dispatch, invokedBy, guards or errors" },
    { code: 'ABSTRACTION_HAS_BEHAVIOUR', defaultSeverity: 'error', summary: 'An abstraction\'s L4 carries a narrative, an intent, calls or a reach of anything but a runtime entry: it carries code linkage only' },
  ],
  check(ctx) {
    // Step 1: each component.
    for (const comp of ctx.components) {
      // Step 2: only an abstraction concerns this rule.
      if (comp.abstract !== true) continue;
      const draft = ctx.isComponentDraft(comp.id);
      // Steps 3-5: the mark where it cannot stand; nothing else is judged on it.
      if (isRefused(comp)) {
        ctx.addIssue(
          'error',
          'ABSTRACT_NOT_ALLOWED',
          `Component "${comp.id}" is marked abstract but is ${aOrAn(comp.componentType)} ${comp.componentType}: an Observer is reached by its topic, a pattern owns its members and a UI block presents, so none is substituted by callers. An abstraction is a Portal, Orchestrator, Supervisor, Actor, Store, Index, Query, Registry or Adapter.`,
          comp.id,
          draft,
        );
        continue;
      }
      const interfaces = ctx.interfacesByComponent.get(comp.id) ?? [];
      // Steps 6-7: an abstract Portal states only the verbs.
      if (comp.componentType === 'Portal') {
        const binds: string[] = [];
        if (comp.transport !== undefined) binds.push('transport');
        if (comp.basePath !== undefined) binds.push('basePath');
        if (comp.auth !== undefined) binds.push('auth');
        if (comp.dispatch !== undefined) binds.push('dispatch');
        if (comp.invokedBy !== undefined) binds.push('invokedBy');
        if ((comp.guards ?? []).length > 0) binds.push('guards');
        if ((comp.errors ?? []).length > 0) binds.push('errors');
        for (const intf of interfaces) {
          for (const m of intf.methods) {
            if (m.endpoint !== undefined) binds.push(`the endpoint of method "${m.name}"`);
            if (m.invokedBy !== undefined) binds.push(`the invokedBy of method "${m.name}"`);
          }
        }
        if (binds.length > 0) {
          ctx.addIssue(
            'error',
            'ABSTRACT_PORTAL_BINDS',
            `Abstract Portal "${comp.id}" binds what only an implementer Portal binds: ${binds.join(', ')}. An abstract Portal states only the verbs, and each implementer Portal binds its own transport, endpoints, auth, basePath, dispatch, entry, guards and failure mapping.`,
            comp.id,
            draft,
          );
        }
      }
      // Steps 8-11: each L4 of the abstraction carries code linkage only.
      for (const intf of interfaces) {
        for (const impl of ctx.implementationsByContract.get(intf.id) ?? []) {
          const behaviours: string[] = [];
          for (const m of impl.methods) {
            if ((m.narrative ?? []).length > 0) behaviours.push(`a narrative on method "${m.name}"`);
            if (m.intent !== undefined && m.intent.trim() !== '') behaviours.push(`an intent on method "${m.name}"`);
            if ((m.calls ?? []).length > 0) behaviours.push(`calls on method "${m.name}"`);
          }
          // A reach of a runtime entry documents the stack the declaration
          // uses (async-trait on a Rust trait) and is no behaviour; any other
          // reach, and one the catalogue lacks, is.
          const uncatalogued: string[] = [];
          implementationReaches(impl).forEach((reach, index) => {
            const entry = reach.system === '' ? undefined : ctx.externalSystemOf(impl.id, reach.system);
            if (isRuntimeSystem(entry)) return;
            behaviours.push(`the reach "${impl.reaches![index]}"`);
            if (!entry) uncatalogued.push(reach.system === '' ? impl.reaches![index] : reach.system);
          });
          if (behaviours.length === 0) continue;
          const suggestion = uncatalogued.length === 0
            ? ''
            : ` The catalogue holds no entry for ${uncatalogued.map((id) => `"${id}"`).join(', ')}: if it is a library the declaration itself uses, add it with sdd_set_external_system (kind runtime), and a runtime reach is no behaviour.`;
          ctx.addIssue(
            'error',
            'ABSTRACTION_HAS_BEHAVIOUR',
            `Implementation "${impl.id}" of the abstraction "${comp.id}" carries behaviour: ${behaviours.join(', ')}. An abstraction's implementation names only the file and symbol declaring the interface, trait or Protocol, and its methods are realized by declaration; the behaviour lives in the implementers.${suggestion}`,
            impl.id,
            ctx.isImplementationDraft(impl),
          );
        }
      }
    }
  },
};

/** Whether the abstract mark cannot stand on this component: an Observer, a pattern or a UI block (a View). */
function isRefused(comp: ComponentSpec): boolean {
  return comp.componentType === 'Observer' || comp.componentType === 'View' || PATTERN_TYPES.has(comp.componentType);
}

function aOrAn(word: string): string {
  return /^[AEIOU]/.test(word) ? 'an' : 'a';
}
