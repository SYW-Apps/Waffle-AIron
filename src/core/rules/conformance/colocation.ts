import { methodSourceFile, pathKey, type ComponentSpec, type ImplementationSpec } from '../../../models/index.js';
import { ownGet } from '../../../utils/own.js';
import { RuleContext, SddRule } from '../types.js';
import { implementationTargetLanguage, methodAnchorAt, siblingsIn } from '../read-model.js';

// ---------------------------------------------------------------------------
// COLOCATION_OUTGROWN — the day a colocated guest grows logic of its own.
//
// Several components may realize their contracts in one source file (the N:1
// collapse). The design keeps every component and every narrated call, so the
// shortcut is only a code decision — one that fits a guest doing no work of its
// own. This rule measures when it stops fitting: per METHOD, never a total, so
// many small methods stay colocated and one method with real logic does not.
//
// Deliberately conservative:
//  - exact analysis grade only (lower grades never guess);
//  - the file mapping is hidden-state's: each implementation's sourcePath and
//    each method's file, only where the conformance dial trusts it;
//  - a pattern and the members it owns are ONE module, so a Repository's own
//    file is not shared;
//  - a module none of whose methods has a body in the file (a barrel's
//    re-export, a forward by identity) reads as zero statements and is no guest;
//  - a name the facts cannot tie to one module's code (two modules' methods
//    naming the same function, or a name with several bodies in the file) is
//    never judged as a guest's: its counts may be another module's code.
// ---------------------------------------------------------------------------

/** A method outgrows a shared file past this cyclomatic complexity... */
const COMPLEXITY_LIMIT = 5;
/** ...or past this many statements. */
const STATEMENT_LIMIT = 15;

interface Mapped { impl: ImplementationSpec; component: ComponentSpec }
interface Realized { name: string; anchor: string; complexity: number; statements: number }
interface ModuleInFile { id: string; impls: ImplementationSpec[]; methods: Realized[]; statements: number; anchor: ImplementationSpec }

export const colocationRule: SddRule = {
  name: 'colocation',
  judges: 'code',
  description: 
    'Several components may realize their contracts in one source file (the N:1 collapse); the design keeps every component, and each call between them stays narrated. That is a narrow code shortcut: it fits a guest whose code does no work of its own, and stops fitting the day the guest grows logic. In a source file whose implementations belong to more than one module — a pattern and the members it owns are one module, and a component whose methods have no body in the file (a barrel\'s re-export, a forward by identity) is no guest — the module with the most statements realized there is the host and every other module is a guest. A guest has outgrown the file when any one of its methods realized there exceeds a cyclomatic complexity of 5 (branching logic of its own) or 15 statements (a long body); its number of methods never counts, so many small methods stay colocated and one method with real logic does not. COLOCATION_OUTGROWN is a notice naming the file, the host and the guest\'s method that grew, with its complexity and statements: give the guest its own file. Exact analysis grade only (source_file_facts.functionComplexity and functionStatements); a file read at a lower grade is not judged.',
  codes: [
    { code: 'COLOCATION_OUTGROWN', defaultSeverity: 'notice', summary: 'A component sharing a source file with another module\'s has a method with logic of its own (complexity above 5, or more than 15 statements): the code shortcut no longer fits, give it its own file' },
  ],
  check(ctx: RuleContext) {
    // Step 1: map each file to the implementations that name it.
    const code = ctx.codeIndex();
    const byPath = new Map<string, Mapped[]>();
    for (const impl of ctx.implementations) {
      const contract = ctx.interfaceMap.get(impl.contract);
      const component = contract ? ctx.componentMap.get(contract.component) : undefined;
      if (!component) continue;
      if (ctx.isInChainedSubproject(component.subsystem)) continue;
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
    // The module of a component: the pattern that owns it, else itself.
    const ownerOf = new Map<string, string>();
    for (const component of ctx.componentMap.values()) {
      for (const member of component.owns ?? []) if (!ownerOf.has(member)) ownerOf.set(member, component.id);
    }

    // Step 2: judge each exact-grade source file.
    for (const path of code.exactPaths) {
      const mapped = byPath.get(path) ?? [];
      if (mapped.length < 2) continue;
      const facts = code.factsAt(path)!;

      // Step 3: per module, the methods it realizes in this file.
      const modules = new Map<string, ModuleInFile>();
      for (const { impl, component } of mapped) {
        const id = ownerOf.get(component.id) ?? component.id;
        const entry = modules.get(id) ?? { id, impls: [], methods: [], statements: 0, anchor: impl };
        entry.impls.push(impl);
        for (const method of impl.methods) {
          if ((method.conformance ?? impl.conformance) === 'off') continue;
          const file = methodSourceFile(method, impl.sourcePath);
          if (!file || pathKey(file) !== path) continue;
          // The function under the method's code names (naming_rule_config.methodCodeNames in this file's language).
          const name = methodAnchorAt(code, path, method.name, method.symbol, implementationTargetLanguage(ctx, impl), siblingsIn(ctx, { contract: impl.contract }, method.name, impl));
          const statements = ownGet(facts.functionStatements, name) ?? 0;
          // A method with no body in the file (a barrel's re-export carries the complexity of the
          // body it republishes, never a statement) reads as zero on both counts.
          const complexity = statements > 0 ? ownGet(facts.functionComplexity, name) ?? 0 : 0;
          entry.methods.push({ name: method.name, anchor: name, complexity, statements });
          entry.statements += statements;
        }
        modules.set(id, entry);
      }
      // An anchor the facts cannot tie to one module's code is never judged as a guest's: one
      // that several modules' methods name (a collapse by identity: the same function realizes
      // both), or one the file declares more than one body under (a module forwarder and the
      // class member it forwards to share a name, and the counts keep the larger body).
      const claimedBy = new Map<string, Set<string>>();
      for (const entry of modules.values()) {
        for (const method of entry.methods) {
          const set = claimedBy.get(method.anchor) ?? new Set<string>();
          set.add(entry.id);
          claimedBy.set(method.anchor, set);
        }
      }
      const unsettled = (anchor: string): boolean =>
        (claimedBy.get(anchor)?.size ?? 0) > 1 || (ownGet(facts.functionBodies, anchor)?.length ?? 0) > 1;
      const withBodies = [...modules.values()].filter(m => m.statements > 0);

      // Step 4: fewer than two modules with bodies is no colocation.
      if (withBodies.length < 2) continue;

      // Step 5: the host has the most statements; the others are guests.
      const ordered = [...withBodies].sort((a, b) => b.statements - a.statements || a.id.localeCompare(b.id));
      const host = ordered[0];
      for (const guest of ordered.slice(1)) {
        const outgrown = guest.methods.filter(m =>
          !unsettled(m.anchor) && (m.complexity > COMPLEXITY_LIMIT || m.statements > STATEMENT_LIMIT));
        // Step 6: no guest method has outgrown the file.
        if (outgrown.length === 0) continue;

        // Step 7: report, one finding per guest.
        const anchor = [...guest.impls].sort((a, b) => a.id.localeCompare(b.id))[0];
        const grew = outgrown
          .map(m => `${m.name} (complexity ${m.complexity} against ${COMPLEXITY_LIMIT}, ${m.statements} statements against ${STATEMENT_LIMIT})`)
          .join(', ');
        ctx.addIssue(
          'notice',
          'COLOCATION_OUTGROWN',
          `"${facts.path}" is shared by ${withBodies.length} modules and "${host.id}" holds most of it, but "${guest.id}" has outgrown the file: ${grew}. That is logic of its own, so give "${guest.id}" its own file — a code change, never a design change, since the design already holds both components. (Measured per method, exact grade; the number of methods never counts.)`,
          anchor.id,
          guest.impls.some(impl => ctx.isImplementationDraft(impl)),
        );
      }
    }
  },
};
