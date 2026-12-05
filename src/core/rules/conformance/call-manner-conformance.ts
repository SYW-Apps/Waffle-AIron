import {
  bodySitesOf,
  callClaims,
  defaultConformanceTier,
  languageOfSourcePath,
  pathKey,
  statesCalls,
  type CallClaim,
} from '../../../models/index.js';
import { RuleContext, SddRule } from '../types.js';
import {
  bodyKey,
  closedCallSites,
  declaredLandings,
  describeSite,
  invokedAs,
  isRemoteLink,
  isTarget,
  resolveCallTarget,
  targetForwards,
  type CallTarget,
} from './call-conformance.js';

// ---------------------------------------------------------------------------
// Code↔narrative for HOW a call runs (code↔spec Level 3, the manner of a call).
//
// call-conformance proves a claimed call is THERE; this rule reads the two
// things a narrative says about how it runs, where it says them:
//
//   detach    a step marked detach is fire-and-forget, so the code must not
//             wait for the call (DETACHED_CALL_AWAITED);
//   caught    a step that names catches of its own, or lies inside the body of
//             a try step that catches, says its error is caught, so the code
//             must catch it (CALL_NOT_CAUGHT);
//   awaited   a step not marked detach finishes before the next step, so a
//             call that completes later must be waited for (CALL_NOT_AWAITED,
//             or the notice OPEN_CALL_NOT_AWAITED where the method does not
//             state its detail and the design leaves open whether it waits).
//
// It reads only the call sites WRITTEN in the method's own function and landing
// on the claim's target — a call reached through a helper is not judged, nor a
// site whose landing is not settled — and only what every writing of a shape
// agrees on, so a doubt is never an accusation. The reverse is never reported
// either: a try the code adds, and a call it waits for that the narrative does
// not mark, are routes the design leaves open.
//
// What it does not judge it says, where the narrative states a manner (detach,
// or inside a catching try): a call reached only through a helper, or to a
// target that plans no code yet, is CALL_MANNER_UNJUDGED — a pass that judged
// nothing must never read as a judged one.
// ---------------------------------------------------------------------------

export const callMannerConformanceRule: SddRule = {
  name: 'call-manner-conformance',
  judges: 'code',
  description:
    "Code-to-narrative for HOW a call runs, where the narrative says it: a narrative call step and the call realizing it agree on whether the method waits for the call and whether an error the call raises is caught. A step marked detach is fire-and-forget, so the code must not wait for the call; a step the narrative does not mark detach finishes before the next step, so where the call is proven to complete later the code must wait for it; and a step that names catches of its own, or lies inside the body of a try step that catches, says its error is caught, so the code must catch it. Read for the call sites call-conformance matched to the claim, at exact grade (or where a Python or Rust file's reading records manner), and only for sites written directly in the method's own function: a call reached through a helper the method calls is not judged, nor is a site whose landing is not settled, a target that plans no code or lives in another project, a dispatch step (which names no call site), or a method whose conformance dial is off (its own, else its implementation's). A step whose manner the narrative states — marked detach, or caught — whose call is reached only through a helper the method calls, whose target plans no code yet, whose method's file is read without manner, or whose call by the target's name lands on no file the reading resolves (a Rust `use` path is not resolved to a file), is not judged either, and that is said rather than left silent: the notice CALL_MANNER_UNJUDGED names the step and why, so a pass is never read as a judged one (a call into another project is CALL_TARGET_UNJUDGED's to say, and a call the code does not make at all is call-conformance's CALL_STEP_UNREALIZED). Where a claim has several realizing sites, or one shape is written several times, only what every writing agrees on is reported. A detach step whose call every writing waits for is DETACHED_CALL_AWAITED; a caught step whose call no writing catches is CALL_NOT_CAUGHT. A step not marked detach whose target's realizing function completes later (source_file_facts.asyncFunctions) and whose call no writing waits for is CALL_NOT_AWAITED when the method states its detail (full or calls-only, its own or its implementation's: the narrative is then the whole flow), and the notice OPEN_CALL_NOT_AWAITED when it does not — the design then leaves open whether the method waits, and the notice says so without failing the gate. A try the code adds around a call the narrative does not catch, and a call the code waits for that the narrative does not mark, are open routes and never reported.",
  codes: [
    {
      code: 'DETACHED_CALL_AWAITED',
      defaultSeverity: 'warning',
      summary: 'A call step marked detach (fire-and-forget) is realized by a call the code waits for, so the method does not go on until the call finishes, as its narrative says it does',
      carryable: true,
    },
    {
      code: 'CALL_NOT_CAUGHT',
      defaultSeverity: 'warning',
      summary: 'A call step that names catches of its own, or lies inside the body of a try step that catches, is realized by a call no try/catch (or try/except) encloses and no .catch handles in the code, so an error the design says is caught escapes the method',
      carryable: true,
    },
    {
      code: 'CALL_NOT_AWAITED',
      defaultSeverity: 'warning',
      summary: 'A call step not marked detach, in a method that states its detail, is realized by a call that completes later and that the code never waits for, so the next step can run before the call finishes',
      carryable: true,
    },
    {
      code: 'OPEN_CALL_NOT_AWAITED',
      defaultSeverity: 'notice',
      summary: 'A call step not marked detach, in a method that leaves its detail open, is realized by a call that completes later and that the code never waits for: the design leaves open whether the method waits, and this says the code does not',
    },
    {
      code: 'CALL_MANNER_UNJUDGED',
      defaultSeverity: 'notice',
      summary: 'A call step whose manner the narrative states (detach, or inside a catching try) is realized only through a helper the method calls, or targets a component that plans no code yet, so whether the code runs it that way is not judged',
    },
  ],

  check(ctx: RuleContext): void {
    const code = ctx.codeIndex();

    /** Whether the target's realizing function completes later: every judged anchor is async, and at least one was judged. */
    const completesLater = (target: CallTarget): boolean => {
      let judged = 0;
      for (const anchor of target.anchors) {
        const there = code.factsAt(anchor.file);
        if (!there || there.status !== 'analyzed') return false;
        const readable = there.analysisGrade === 'exact' || there.reads?.includes('calls');
        if (!readable) return false;
        if (!(there.asyncFunctions ?? []).includes(anchor.symbol)) return false;
        judged++;
      }
      return judged > 0;
    };

    // ---- 1. gather: each method's step claims, with how the narrative says they run ----
    for (const entry of ctx.implementationMethods()) {
      const { implementation: impl, method, component, sourceFile: file, draftContext } = entry;
      if ((method.conformance ?? impl.conformance ?? defaultConformanceTier(component)) === 'off') continue;
      const claims = callClaims(method).filter(c => c.step !== undefined);
      if (claims.length === 0 || !file) continue;
      const facts = code.factsAt(file);
      if (!facts || facts.status !== 'analyzed') continue;
      const exact = facts.analysisGrade === 'exact';
      // A file read without manner records no awaited or guarded calls: no site is judged, but a stated manner is said.
      const noManner = !exact && !facts.reads?.includes('manner');
      const here = pathKey(file);
      const fnSymbol = method.symbol ?? method.name;
      // The sites written in the method's own function, in its own file.
      const own = noManner ? undefined : bodySitesOf(facts, fnSymbol, method.exportedVia);
      if (!noManner && !own) continue;
      const sites = own ? own.sites.filter(s => pathKey(s.from ?? here) === here) : [];
      const stated = statesCalls(method, impl, component);

      // ---- 2. for each claim ----
      for (const claim of claims as (CallClaim & { step: number })[]) {
        const callee = ctx.componentMap.get(claim.component);
        // ---- 4. a claim that can be judged: a target of this project that plans code ----
        if (!callee || claim.component.includes('::') || isRemoteLink(component, callee)) continue;
        const target = resolveCallTarget(ctx, claim.component, claim.method);
        const ref = `${claim.component}.${claim.method}`;
        const unit = `${claim.step}:${ref}`;
        const manner = claim.detach ? 'detach (fire-and-forget)' : claim.caught ? 'caught (its own catches, or inside a try that catches)' : undefined;
        /** Says a stated manner was not judged: the step, the target, the manner, and why. */
        const unjudged = (why: string): void => {
          ctx.addIssue('notice', 'CALL_MANNER_UNJUDGED', `Method "${method.name}" in implementation "${impl.id}": step ${claim.step} → ${ref} states its manner (${manner}), which is not judged — ${why}. The pass says nothing about whether the code runs the call that way.`, impl.id, draftContext, undefined, { at: method.name, covers: [unit] });
        };
        if (target.files.size === 0) {
          if (manner) unjudged('the target plans no code yet');
          continue;
        }
        if (![...target.files].every(f => languageOfSourcePath(f) === languageOfSourcePath(file))) continue;
        if (!code.holdsAny([...target.files])) {
          if (manner) unjudged('the target plans no code yet');
          continue;
        }
        if (noManner) {
          if (manner) unjudged(`the file "${file}" is read without manner (its analysis records no awaited or guarded calls)`);
          continue;
        }
        // N:1 identity: the caller IS the target, so there is no call to read.
        if (target.bodies.has(bodyKey(here, fnSymbol, method.exportedVia))) continue;
        const sharedBody = targetForwards(code, target);
        if (code.forwardsOf(file, fnSymbol, method.exportedVia)
          .some(p => p.file !== here && sharedBody.has(`${p.file}#${p.name}`))) continue;
        if (isTarget(code.forwardsOf(file, fnSymbol, method.exportedVia), target)) continue;

        // ---- 3. the sites call-conformance matched to the claim ----
        const landsOnTarget = (s: (typeof sites)[number]): boolean => {
          if (isTarget(invokedAs(code, s, file), target)) return true;
          if (!target.accepted.has(s.name)) return false;
          if (exact) {
            return [...code.originOf(s, file)].some(o => target.files.has(o))
              || [...code.possibleOriginsOf(s, file)].some(o => target.files.has(o));
          }
          const scope = pathKey(s.from ?? here);
          return declaredLandings(code, s, scope, code.factsAt(scope) ?? facts).some(o => target.files.has(o));
        };
        const matched = sites.filter(landsOnTarget);
        if (matched.length === 0) {
          // ---- 4-5. a stated manner whose call is written only in a helper, or whose receiver is not resolved to the target's file, is said, not judged ----
          if (manner && (closedCallSites(code, file, fnSymbol, undefined, method.exportedVia) ?? []).some(landsOnTarget)) {
            unjudged(`the call is reached through a helper the function "${fnSymbol}" calls, not written in the function itself`);
          } else if (manner && (closedCallSites(code, file, fnSymbol, undefined, method.exportedVia) ?? []).some(s => target.accepted.has(s.name))) {
            unjudged("the call's receiver is not resolved to the target's file");
          }
          continue;
        }

        const line = matched.find(s => s.line !== undefined)?.line;
        const where = `step ${claim.step} → ${ref}, written as ${[...new Set(matched.map(s => `\`${describeSite(s, file)}\``))].sort().join(' / ')} in the function "${fnSymbol}" in "${file}"${line !== undefined ? ` (line ${line})` : ''}`;
        const report = (severity: 'warning' | 'notice', codeName: string, message: string): void => {
          ctx.addIssue(severity, codeName, `Method "${method.name}" in implementation "${impl.id}": ${where} — ${message}`, impl.id, draftContext, undefined, { at: method.name, covers: [unit] });
        };

        // ---- 5. detach: the code must not wait ----
        if (claim.detach && matched.every(s => s.awaited === 'all')) {
          report('warning', 'DETACHED_CALL_AWAITED', 'the step is marked detach (fire-and-forget), but the code waits for the call, so the method does not go on until it finishes. Remove the await or drop detach from the step.');
        }
        // ---- 6. caught: the code must catch ----
        if (claim.caught && matched.every(s => s.guarded === undefined)) {
          report('warning', 'CALL_NOT_CAUGHT', 'the step names catches of its own or lies in the body of a try step that catches, but no try/catch (or try/except) in the code encloses the call and no rejection handler is chained on it, so an error the design says is caught escapes the method. Catch it around the call, or drop the catches from the design.');
        }
        // ---- 7. awaited: the code must wait where the call completes later ----
        if (!claim.detach && matched.every(s => s.awaited === undefined) && completesLater(target)) {
          if (stated) {
            report('warning', 'CALL_NOT_AWAITED', 'the step is not marked detach, so the next step follows it, but the target completes later (async) and the code never waits for the call. Await it, or mark the step detach if the method goes on without it.');
          } else {
            report('notice', 'OPEN_CALL_NOT_AWAITED', 'the target completes later (async) and the code never waits for the call, while the method leaves its detail open, so the design does not say whether it waits. State the method\'s detail and mark the step detach, or await the call.');
          }
        }
      }
    }
  },
};
