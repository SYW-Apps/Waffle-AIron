import { lintAllowConditionProblems, type RuleContext, type SddRule } from '../types.js';
import { familyCodes } from '../network-arbiter.js';

/** The first 80 characters of an allow's reason, with … when cut. */
function reasonHead(reason: string): string {
  return reason.length > 80 ? `${reason.slice(0, 80)}…` : reason;
}

type Allow = RuleContext['lintAllows'][number];
type Reported = ReturnType<RuleContext['sitesReported']>;

/**
 * The code, among those any catalogue entry of a.code says leave it unjudged,
 * that fired at the allow's site on its spec. A code several rules register
 * is judged by all its entries, whichever registered first.
 */
function unjudgedBy(ctx: RuleContext, a: Allow): string | undefined {
  if (a.at === undefined) return undefined;
  const blockers = [...new Set(ctx.ruleCodes.filter((rc) => rc.code === a.code).flatMap((rc) => rc.unjudgedBy ?? []))];
  return blockers.find((code) => ctx.sitesReported(a.specId, code).sites.includes(a.at!));
}

/**
 * Whether a code is judged only from narratives: when ANY of its registered
 * catalogue entries says so, in whatever order the rules registered it.
 */
export function judgedFromNarratives(ruleCodes: RuleContext['ruleCodes'], code: string): boolean {
  return ruleCodes.some((rc) => rc.code === code && rc.judgedFromNarratives === true);
}

/** The component an allow's spec belongs to: the component itself, a contract's component, an implementation's contract's component; undefined for any other spec. */
function componentOfSpec(ctx: RuleContext, specId: string): string | undefined {
  if (ctx.componentMap.has(specId)) return specId;
  const contract = ctx.interfaceMap.get(specId);
  if (contract) return contract.component;
  const impl = ctx.implementations.find((i) => i.id === specId);
  return impl ? ctx.interfaceMap.get(impl.contract)?.component : undefined;
}

/** Whether any implementation of the component's contracts has narrative steps. */
function hasNarratives(ctx: RuleContext, componentId: string): boolean {
  return (ctx.interfacesByComponent.get(componentId) ?? []).some((intf) =>
    (ctx.implementationsByContract.get(intf.id) ?? []).some((impl) =>
      (impl.methods ?? []).some((m) => (m.narrative ?? []).length > 0)));
}

/**
 * What keeps a.code from being judged at the allow's site, said for the
 * finding, or undefined when it is judged there: a blocking finding fired at
 * the site, the depth gate skips the code at the spec's effective depth, or
 * the code is judged only from narratives and the allow's component (on a
 * component, contract or implementation only) has none.
 */
function unjudgedCause(ctx: RuleContext, a: Allow, at: string): string | undefined {
  const blocker = unjudgedBy(ctx, a);
  if (blocker) {
    return `Keep the allow of "${a.code}"${at} on spec "${a.specId}" until "${blocker}" is fixed there — never remove it: "${a.code}" cannot be judged at that site while "${blocker}" fires, and is judged again once it is fixed.`;
  }
  const needs = ctx.depthUnjudged(a.code, a.specId);
  if (needs) {
    return `Keep the allow of "${a.code}"${at} on spec "${a.specId}" until the design is taken to depth ${needs} again — never remove it: "${a.code}" is judged only at design depth ${needs}, and the depth in force there is shallower, so it is judged again once the design goes that deep.`;
  }
  const component = judgedFromNarratives(ctx.ruleCodes, a.code) ? componentOfSpec(ctx, a.specId) : undefined;
  if (component !== undefined && !hasNarratives(ctx, component)) {
    return `Keep the allow of "${a.code}"${at} on spec "${a.specId}" until component "${component}" has narratives again — never remove it: "${a.code}" is judged only from implementation narratives, and no implementation of that component has narrative steps, so it is judged again once they are written.`;
  }
  return undefined;
}

/** The code that declares a recode transition from a.code and fired at the allow's site on its spec, with the version that moved it. */
function recodedTo(ctx: RuleContext, a: Allow): { code: string; since: string } | undefined {
  for (const rc of ctx.ruleCodes) {
    const from = rc.recodedFrom?.find((r) => r.code === a.code);
    if (!from) continue;
    const reported = ctx.sitesReported(a.specId, rc.code);
    // An allow naming no site pairs with the new code reported with none: both whole-spec.
    if (a.at === undefined ? reported.unsited : reported.sites.includes(a.at)) return { code: rc.code, since: from.since };
  }
  return undefined;
}

/** What to do about a component's allow of UNUSED_METHOD, left where the code was reported before wairon 6.0.0 moved it onto the contract. */
function movedMethodCause(ctx: RuleContext, a: Allow): string {
  const contracts = (ctx.interfacesByComponent.get(a.specId) ?? []).map((intf) => ({ id: intf.id, firing: ctx.sitesReported(intf.id, 'UNUSED_METHOD').sites }));
  const firing = contracts.filter((c) => c.firing.length > 0);
  const named = firing.length > 0
    ? firing.map((c) => `contract "${c.id}": ${c.firing.map((s) => `"${s}"`).join(', ')}`).join('; ')
    : contracts.length > 0 ? `none fires on ${contracts.map((c) => `"${c.id}"`).join(', ')}` : 'the component has no contract';
  const unreached = ctx.sitesReported(a.specId, 'UNUSED_COMPONENT').unsited;
  const covered = ctx.lintAllows.some((x) => x.specId === a.specId && x.code === 'UNUSED_COMPONENT');
  const moveAdvice = firing.length > 0
    ? `move the allow to the contract — one allow per method with \`at: <method>\` and its own reason (${named}); \`wairon doctor --fix\` moves it for the methods that fire, keeping the reason`
    : unreached && covered
      ? `no method fires UNUSED_METHOD on the component's contracts (${named}) because the component is itself unreached, and an allow of UNUSED_COMPONENT on it already covers that finding — this UNUSED_METHOD allow adds nothing and can go`
      : unreached
        ? `no method fires UNUSED_METHOD on the component's contracts (${named}) because the component is itself unreached (UNUSED_COMPONENT reports it once and never its methods) — model the component's caller, or retarget the allow to UNUSED_COMPONENT with its reason; never remove the decision`
        : `no method fires UNUSED_METHOD on the component's contracts (${named}), so the allow can go; \`wairon doctor --fix\` would move it only for methods that fire`;
  return `since wairon 6.0.0 UNUSED_METHOD is reported on the contract, at the method, not on the component — ${moveAdvice}`;
}

/** The cause of an unused allow, the first that holds, each leading with what to do. */
function staleCause(ctx: RuleContext, a: Allow, reported: Reported): string {
  if (a.at && reported.unsited && reported.sites.length === 0) {
    return `but findings of "${a.code}" on this spec name no site at all, so this allow must not name one — drop the \`at\``;
  }
  if (reported.sites.length > 0) {
    const sites = reported.sites.map((s) => `"${s}"`).join('; ');
    return a.at
      ? `but that code fired elsewhere — retarget the allow to the site it should name, or remove it (it fired at ${sites})`
      : `but a sited finding is covered only by an allow naming its site — give this allow an \`at\` (one per site, each with its own reason), or remove it (that code fired at ${sites})`;
  }
  const recoded = recodedTo(ctx, a);
  if (recoded) {
    return `but "${a.code}" was recoded — retarget the allow to ${recoded.code}${a.at === undefined ? '' : ' at the same site'}, keeping its reason; \`wairon doctor --fix\` retargets it (${a.code} was recoded to ${recoded.code} in wairon ${recoded.since})`;
  }
  if (a.code === 'UNUSED_METHOD' && ctx.componentMap.has(a.specId)) return `but ${movedMethodCause(ctx, a)}`;
  return 'but no such finding fired this run — remove the stale allow';
}

/**
 * Audits per-spec lint suppressions (lint.allow — wairon's #[allow(...)]).
 * The suppression itself happens centrally in ctx.addIssue; this rule runs
 * LAST in the rule sequence so every other rule has already had the chance to
 * match (and mark) each allow. Two failure modes are flagged:
 *
 * - an allow naming a code no registered rule can emit (typo / removed rule),
 * - an allow that matched nothing this run — stale suppressions rot into
 *   invisible risk exactly like commented-out tests.
 *
 * The second one now includes the allow whose SITE no longer exists, and the
 * coarse allow written for a rule that names sites. An allow covers exactly
 * the occurrence it names (`at`, and `covers` where the finding aggregates),
 * so the stale finding must say what the run actually saw — otherwise "no such
 * finding fired" would read as a lie on a spec where three of them did. The
 * sites are in the message for the same reason: the author is being asked to
 * write one, and guessing its spelling from prose is how allows rot.
 *
 * By design, allows silence WARNING- and NOTICE-severity findings only. Error findings
 * are architecture violations and always surface; a human can still re-tune
 * a code globally via rules.sddRuleSeverity in project.yaml. So an allow naming
 * a code that is an error on its spec covers nothing — whether or not it
 * matched a finding — and the audit says exactly that, instead of claiming
 * the finding never fired.
 */
export const lintAllowsRule: SddRule = {
  name: 'lint-allows',
  judges: 'design',
  description:
    "Per-spec lint suppressions (lint.allow) must name real issue codes and actually suppress a finding — unknown codes and stale allows are flagged. An allow covers exactly the occurrence it names: a finding that reports a site is silenced only by an allow whose `at` is that site, a finding that reports none only by an allow that names none, and an aggregating finding only by an allow whose `covers` lists every unit it reports — a unit nobody listed is named back as new instead of inheriting a decision taken about its neighbours. So a coarse allow left on a rule that names sites, and an allow whose site the run no longer reports, are both UNUSED_LINT_ALLOW, and the finding names the sites that did fire, leading with what to do. A finding a wairon release moved to another code keeps its site (the findings contract): when a code whose catalogue entry declares a recode transition from the allowed code (recodedFrom) fires at the allow's site, the finding says to retarget the allow to that code, keeping its reason, and that `wairon doctor --fix` retargets it — only declared transitions are paired, never two codes that merely fire at one site. An allow whose code could not be judged at its site is UNJUDGED_LINT_ALLOW, a notice: keep it until the code is judged there again, never remove it. A code is not judged at a site when a code its catalogue entry names in unjudgedBy fires there (a type position that does not parse cannot be judged neutral), when the depth gate skips it at the spec's effective design depth (UNUSED_METHOD needs implementations), or when it is judged only from narratives (judgedFromNarratives) and the spec's component has no implementation with narrative steps — so a design cut back to its contracts keeps its decisions for when it is taken deeper again. A component's allow of UNUSED_METHOD is one left behind when wairon 6.0.0 moved that code onto the contract, at the method: its finding says to move it to the contract, naming the contracts and the methods that fire there, and that `wairon doctor --fix` moves it — never to remove it, since its reason is a decision still wanted. When none of those methods fires because the component is itself unreached (UNUSED_COMPONENT reports an unreached component once and never its methods), the finding says so: model the component's caller, or retarget the allow to UNUSED_COMPONENT with its reason — and when an allow of UNUSED_COMPONENT on the component already covers that finding, that the UNUSED_METHOD allow adds nothing and can go. Allows silence warnings and notices; errors always surface — so an allow naming a code that is an error on its spec (it fired there as one, or its resolved severity is error) covers nothing, and the finding says plainly that an error cannot be allowed rather than that the code never fired. A code the family run judges over every member (network_arbiter.familyCodes, ENTRY_UNPROVEN among them) is a known code on any spec, and an allow of one this gate saw no finding of is the family run's to judge stale, not this gate's. A code a rule has retired is not unknown: an allow of one is RETIRED_LINT_ALLOW_CODE, a notice, so a project upgraded across the retirement keeps passing --ci while it is told to remove the allow. An allow that states a `while` (a proven shortcut, lint_allow.while) must name only measures its code declares (rule_code.measures), each with a limit from zero to that measure's cap: an allow of a code that declares none, a measure the code does not declare, or a limit past the cap is LINT_ALLOW_CONDITION_INVALID, and covers nothing until it is corrected — a shortcut is proven by the rule's own measures, never by a number the author picked. An allow whose condition stopped holding is not reported here: its finding fires again, naming the measure that grew (rule_context.addIssue).",
  codes: [
    { code: 'RETIRED_LINT_ALLOW_CODE', defaultSeverity: 'notice', summary: 'lint.allow names a code a rule has retired: the finding is no longer reported, so the allow can be removed' },
    { code: 'UNKNOWN_LINT_ALLOW_CODE', defaultSeverity: 'warning', summary: 'lint.allow names an issue code no registered rule emits' },
        { code: 'UNUSED_LINT_ALLOW', defaultSeverity: 'warning', summary: 'lint.allow entry covers nothing this run — the code never fired, it fired at sites this allow does not name, it was recoded to another code at the same site, or it is an error, which no allow can cover' },
    { code: 'LINT_ALLOW_CONDITION_INVALID', defaultSeverity: 'warning', summary: "lint.allow states a `while` its code cannot prove: the code declares no measures, the allow names a measure the code does not declare, or a limit below zero or past the measure's cap; such an allow covers nothing" },
    { code: 'UNJUDGED_LINT_ALLOW', defaultSeverity: 'notice', summary: 'lint.allow names a code that could not be judged at its site this run — a finding that blocks it fires there, the design depth in force skips it, or it is judged from narratives the component does not have: keep the allow until the code is judged there again' },
  ],
  check(ctx) {
    // The codes only the family run judges over every member: known here, and
    // judged stale only there (family_validator.checkReach).
    const family = new Set(familyCodes());
    // A code a release recoded to another is no unknown code: its allow is judged
    // below like any other, so its finding can say where to retarget it.
    const recodedFromCodes = new Set(ctx.ruleCodes.flatMap((rc) => (rc.recodedFrom ?? []).map((r) => r.code)));
    for (const a of ctx.lintAllows) {
      if (!ctx.knownIssueCodes.has(a.code) && !family.has(a.code) && !recodedFromCodes.has(a.code)) {
        if (ctx.retiredIssueCodes.has(a.code)) {
          ctx.addIssue(
            'notice',
            'RETIRED_LINT_ALLOW_CODE',
            `Spec "${a.specId}" allows "${a.code}", a code a rule has retired: the finding is no longer reported, so the allow can be removed.`,
            a.specId,
          );
          continue;
        }
        ctx.addIssue(
          'warning',
          'UNKNOWN_LINT_ALLOW_CODE',
          `Spec "${a.specId}" allows unknown issue code "${a.code}" — no registered rule emits it (see \`wairon rules list\`).`,
          a.specId,
        );
        continue;
      }
      // What the run DID report for this code on this spec, so the finding can
      // tell "the debt is paid" from "you named the wrong occurrence" — and
      // from "this is an error, which nothing can allow".
      const reported = ctx.sitesReported(a.specId, a.code);
      const at = a.at ? ` at "${a.at}"` : '';
      const fired = reported.unsited || reported.sites.length > 0;
      const isError = reported.errored || (!fired && ctx.severityOf(a.code, a.specId) === 'error');
      if (isError) {
        ctx.addIssue(
          'warning',
          'UNUSED_LINT_ALLOW',
          `Spec "${a.specId}" allows "${a.code}"${at}, but "${a.code}" is an error${fired ? ' and fired here as one' : ''}, and an error cannot be allowed — lint.allow silences warnings and notices only. Fix what the finding names, or remove the allow (a project may re-tune the code's severity in rules.sddRuleSeverity). Its reason: ${reasonHead(a.reason)}`,
          a.specId,
        );
        continue;
      }
      // A `while` the code cannot prove: such an allow never matches (addIssue),
      // so it is reported for what it is rather than as unused.
      const declared = a.while ? ctx.issueCodeMeasures.get(a.code) : undefined;
      const wrong = lintAllowConditionProblems(a, declared);
      if (wrong.length > 0) {
        const offers = declared?.length
          ? `it declares ${declared.map((m) => `"${m.name}" (up to ${m.cap})`).join(', ')}`
          : 'it declares no measures, so a shortcut of this code cannot be proven by a `while`';
        const named = declared?.length ? `; the allow's ${wrong.join('; ')}` : '';
        ctx.addIssue(
          'warning',
          'LINT_ALLOW_CONDITION_INVALID',
          `Spec "${a.specId}" allows "${a.code}"${at} with a \`while\` its code cannot prove: correct or drop it — "${a.code}" ${offers}${named}. The allow covers nothing until it is corrected. Its reason: ${reasonHead(a.reason)}`,
          a.specId,
        );
        continue;
      }
      if (a.used) continue;
      // A family code this gate saw no finding of may still fire in the family run.
      if (family.has(a.code)) continue;

      // A code the run could not judge at the allow's site is unjudged, not unused.
      const unjudged = unjudgedCause(ctx, a, at);
      if (unjudged) {
        ctx.addIssue('notice', 'UNJUDGED_LINT_ALLOW', `${unjudged} Its reason: ${reasonHead(a.reason)}`, a.specId);
        continue;
      }
      ctx.addIssue(
        'warning',
        'UNUSED_LINT_ALLOW',
        `Spec "${a.specId}" allows "${a.code}"${at}, ${staleCause(ctx, a, reported)}. Its reason: ${reasonHead(a.reason)}`,
        a.specId,
      );
    }
  },
};
