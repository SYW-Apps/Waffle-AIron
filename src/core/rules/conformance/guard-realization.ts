import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// guard-realization — registered scaffolding (service platform, wave 1): the rule's
// identity, description and declared finding codes as its spec method states
// them. The check is implemented in a later wave.
// ---------------------------------------------------------------------------

export const guardRealizationRule: SddRule = {
  name: 'guard-realization',
  judges: 'code',
  description:
    'Code-to-design for a Portal\'s request pipeline, ADVISORY: the Portal\'s router file should register each of its guards, and every finding of this rule is a notice, never a warning. The code model records no per-function value takes or class references, so the rule judges at FILE level with one simple test. A distinct guard {component, method} of a concrete Portal whose implementation names a router (`router`, code linkage) counts as registered in a file when that file is itself one of the guard component\'s source files (the guard is written there), or when it has an import binding (source_file_facts.importBindings, an ImportBindingFact each) whose `from` resolves — as source_file_facts.resolveImport resolves it against the project\'s files and local packages, or, for Rust, as the module resolver rewrote it to the file it lands in — to a source file of the guard component (any of its implementations\' or their methods\' sourcePath), whatever name the binding imports (the method, a class such as `@UseGuards(ApiKeyGuard)`\'s, a default, a renamed binding); or, in the router file itself, when it names the guard method. A guard the router file does not register so is GUARD_UNREALIZED as a notice; where another analysed file outside the guard\'s own component imports it instead — a composition root, a host builder — an unjudged notice names that file. Where the router\'s language\'s imports never name files (C#, Java, Go, whose imports name namespaces), each guard is an unjudged notice, `unjudged for <language>: imports do not name files`; where the router file\'s import bindings were not recorded (a TypeScript or JavaScript file read without the compiler, at pattern grade), each guard is an unjudged notice, `unjudged: the router file\'s imports were not recorded`, never a claim that the router does not import it. A guarded Portal is never silently unjudged: when it names no router, or its router file is missing or unreadable, each of its distinct guards is GUARD_UNREALIZED as a notice, `unjudged: the Portal declares no router the analysis reads`, naming why. Limits, stated plainly: one import of a guard\'s file counts even when that guard is not the one the router wires (two guards sharing a file, or a file imported for another reason), and the check is advisory — it says where a registration was not seen, not that the pipeline is wrong.',
  codes: [
    { code: 'GUARD_UNREALIZED', defaultSeverity: 'notice', summary: 'Advisory: a Portal\'s guard whose source file the router file does not import (or, for a guard written in the router file, whose method it does not name); also said, unjudged, when another analysed file imports it instead, when the router\'s language\'s imports do not name files, or when the Portal declares no router the analysis reads (none, missing or unreadable)' },
  ],
  check(_ctx) {
    // Implemented in wave 2 (conformance_rules_impl.guardRealization).
  },
};
