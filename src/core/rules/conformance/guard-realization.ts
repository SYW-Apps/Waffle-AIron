import { methodCodeNames, pathKey, resolveImport, routerLinkage } from '../../../models/index.js';
import type { ComponentSpec, ImplementationSpec, PortalGuard, SourceFileFacts } from '../../../models/index.js';
import { RuleContext, SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// guard-realization — ADVISORY: does the Portal's router file register each of
// its guards? Judged at file level: the router file imports a source file of
// the guard component (any name), is one itself, or names the guard method.
// Every finding is a notice.
// ---------------------------------------------------------------------------

/** The languages whose import bindings name files: the only ones judged. */
const FILE_IMPORT_LANGUAGES = new Set(['typescript', 'javascript', 'python', 'rust']);

/** Step 2: the distinct guards of a pipeline, in the order of their first listing. */
function distinctGuards(comp: ComponentSpec): PortalGuard[] {
  const seen = new Set<string>();
  return (comp.guards ?? []).filter((g) => {
    const key = `${g.component}.${g.method}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The source files of a guard component: its implementations' and their methods' sourcePath. */
function guardFiles(ctx: RuleContext, compId: string): Set<string> {
  const files = new Set<string>();
  for (const intf of ctx.interfacesByComponent.get(compId) ?? []) {
    for (const impl of ctx.implementationsByContract.get(intf.id) ?? []) {
      if (impl.sourcePath) files.add(pathKey(impl.sourcePath));
      for (const m of impl.methods) if (m.sourcePath) files.add(pathKey(m.sourcePath));
    }
  }
  return files;
}

/** Whether a file's import bindings land on one of the guard's files, whatever name they bind. */
function bindsGuard(ctx: RuleContext, facts: SourceFileFacts, files: Set<string>): boolean {
  const index = ctx.codeIndex();
  return Object.values(facts.importBindings ?? {}).some((b) => {
    const landed = resolveImport(facts.path, b.from, index.paths, index.packages);
    return landed !== undefined && files.has(landed);
  });
}

/** Whether the router file registers the guard: it is the guard's file, imports it, or names its method. */
function registers(ctx: RuleContext, facts: SourceFileFacts, g: PortalGuard, files: Set<string>): boolean {
  if (files.has(pathKey(facts.path)) || bindsGuard(ctx, facts, files)) return true;
  const names = methodCodeNames(g.method, undefined, facts.language);
  const called = new Set(Object.values(facts.functionCallSites ?? {}).flat().map((s) => s.name));
  return names.some((n) => facts.anchoredNames.includes(n) || called.has(n));
}

/** The file the implementation's router names: its file part, else the implementation's own file. */
function routerFile(impl: ImplementationSpec): string | undefined {
  if (!impl.router) return undefined;
  const file = routerLinkage(impl.router).file ?? impl.sourcePath;
  return file ? pathKey(file) : undefined;
}

/** Steps 3-17: one implementation of a guarded Portal. */
function judgeImplementation(ctx: RuleContext, comp: ComponentSpec, impl: ImplementationSpec): void {
  const draft = ctx.isComponentDraft(comp.id);
  const guards = distinctGuards(comp);
  const at = impl.router ? 'router' : 'guards';
  const say = (g: PortalGuard, text: string): void =>
    ctx.addIssue('notice', 'GUARD_UNREALIZED', `Guard "${g.component}.${g.method}" of Portal "${comp.id}" (${impl.id}): ${text}`, impl.id, draft, undefined, { at, covers: [`${g.component}.${g.method}`] });
  const file = routerFile(impl);
  const facts = file ? ctx.codeIndex().factsAt(file) : undefined;
  // Steps 3-5: no router the analysis reads.
  if (!impl.router || !facts || facts.status !== 'analyzed') {
    const why = !impl.router ? 'no router is declared (declare `router` on the implementation, code linkage)' : `its router file "${file ?? impl.router}" is ${facts?.status ?? 'missing'} (source-file-linkage reports the file)`;
    for (const g of guards) say(g, `unjudged: the Portal declares no router the analysis reads — ${why}.`);
    return;
  }
  // Steps 6-8: imports that name no files, or that were not recorded.
  const language = facts.language ?? 'unknown';
  if (!FILE_IMPORT_LANGUAGES.has(language) || facts.importBindings === undefined) {
    const text = !FILE_IMPORT_LANGUAGES.has(language)
      ? `unjudged for ${language}: imports do not name files.`
      : `unjudged: the router file's imports were not recorded (read at ${facts.analysisGrade ?? 'an unknown'} grade).`;
    for (const g of guards) say(g, text);
    return;
  }
  // Steps 9-16: claim each guard on the router file.
  for (const g of guards) {
    const files = guardFiles(ctx, g.component);
    if (registers(ctx, facts, g, files)) continue;
    const elsewhere = ctx.codeModel.files.find((f) => f.status === 'analyzed' && pathKey(f.path) !== pathKey(facts.path) && !files.has(pathKey(f.path)) && bindsGuard(ctx, f, files));
    if (elsewhere) {
      say(g, `unjudged: the router file "${facts.path}" does not import it, but "${elsewhere.path}" does — registration outside the router file is not placed by this rule.`);
      continue;
    }
    say(g, `the router file "${facts.path}" does not register it: what counts is an import there of one of the guard's files (${[...files].join(', ') || 'none declared'}), by any name, or, for a guard written in the router file, its method's name there. Advisory: one import of a guard's file counts even when that guard is not the one the router wires.`);
  }
}

export const guardRealizationRule: SddRule = {
  name: 'guard-realization',
  judges: 'code',
  description:
    'Code-to-design for a Portal\'s request pipeline, ADVISORY: the Portal\'s router file should register each of its guards, and every finding of this rule is a notice, never a warning. The code model records no per-function value takes or class references, so the rule judges at FILE level with one simple test. A distinct guard {component, method} of a concrete Portal whose implementation names a router (`router`, code linkage) counts as registered in a file when that file is itself one of the guard component\'s source files (the guard is written there), or when it has an import binding (source_file_facts.importBindings, an ImportBindingFact each) whose `from` resolves — as source_file_facts.resolveImport resolves it against the project\'s files and local packages, or, for Rust, as the module resolver rewrote it to the file it lands in — to a source file of the guard component (any of its implementations\' or their methods\' sourcePath), whatever name the binding imports (the method, a class such as `@UseGuards(ApiKeyGuard)`\'s, a default, a renamed binding); or, in the router file itself, when it names the guard method. A guard the router file does not register so is GUARD_UNREALIZED as a notice; where another analysed file outside the guard\'s own component imports it instead — a composition root, a host builder — an unjudged notice names that file. Where the router\'s language\'s imports never name files (C#, Java, Go, whose imports name namespaces), each guard is an unjudged notice, `unjudged for <language>: imports do not name files`; where the router file\'s import bindings were not recorded (a TypeScript or JavaScript file read without the compiler, at pattern grade), each guard is an unjudged notice, `unjudged: the router file\'s imports were not recorded`, never a claim that the router does not import it. A guarded Portal is never silently unjudged: when it names no router, or its router file is missing or unreadable, each of its distinct guards is GUARD_UNREALIZED as a notice, `unjudged: the Portal declares no router the analysis reads`, naming why. Limits, stated plainly: one import of a guard\'s file counts even when that guard is not the one the router wires (two guards sharing a file, or a file imported for another reason), and the check is advisory — it says where a registration was not seen, not that the pipeline is wrong.',
  codes: [
    { code: 'GUARD_UNREALIZED', defaultSeverity: 'notice', summary: 'Advisory: a Portal\'s guard whose source file the router file does not import (or, for a guard written in the router file, whose method it does not name); also said, unjudged, when another analysed file imports it instead, when the router\'s language\'s imports do not name files, or when the Portal declares no router the analysis reads (none, missing or unreadable)' },
  ],
  check(ctx) {
    for (const comp of ctx.components) {
      if (comp.componentType !== 'Portal' || comp.abstract === true || (comp.guards ?? []).length === 0) continue;
      for (const intf of ctx.interfacesByComponent.get(comp.id) ?? []) {
        for (const impl of ctx.implementationsByContract.get(intf.id) ?? []) judgeImplementation(ctx, comp, impl);
      }
    }
  },
};
