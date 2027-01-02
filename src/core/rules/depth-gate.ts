import type { DesignDepth } from '../../models/index.js';

// ---------------------------------------------------------------------------
// Design depth gate — which layers a project/subsystem COMMITS to designing.
// EXPECTATION codes (something deeper must exist / be complete) are gated by
// the effective depth; SOUNDNESS codes (what is authored must be coherent)
// are deliberately absent from this map and always apply. The gate runs
// BEFORE severity overrides: a gated code is skipped, period — raising the
// depth is the way to get it back.
//
// One table, two readers: rule_context.addIssue skips a gated code below its
// depth, and rule_context.depthUnjudged answers the depth a code needs where
// the gate skips it, so the lint-allows audit reads an allow the depth keeps
// from being judged as unjudged rather than unused.
// ---------------------------------------------------------------------------

const DEPTH_RANK: Record<DesignDepth, number> = {
  components: 2,
  interfaces: 3,
  implementations: 4,
};

/** Expectation code → the minimum design depth at which it applies. */
const DEPTH_GATED_CODES: Record<string, DesignDepth> = {
  // L3 expectations: contract content the design promises at interface depth.
  MISSING_ENDPOINT: 'interfaces',
  MISSING_EFFECT_TAG: 'interfaces',
  UNUSED_TYPE: 'interfaces',
  // A verb's failure values a Portal leaves unmapped: below interface depth its verbs state no failure types yet.
  ERROR_UNMAPPED: 'interfaces',
  // A component with no contract: below interface depth no contract is designed yet.
  MISSING_CONTRACT: 'interfaces',
  // L4 expectations: implementations and their code linkage.
  MISSING_IMPLEMENTATION_METHOD: 'implementations',
  MISSING_SOURCE_PATH: 'implementations',
  MISSING_TYPE_SOURCE_PATH: 'implementations',
  PORTAL_CALL_UNRESOLVED: 'implementations',
  CROSS_PROJECT_IMPORT_UNRESOLVED: 'implementations',
  METHOD_SOURCE_PATH_MISSING: 'implementations',
  SOURCE_FILE_PLANNED: 'implementations',
  PORTAL_AUTH_UNMET: 'implementations',
  MISSING_SOURCE_FILE: 'implementations',
  SOURCE_PATH_ESCAPES_ROOT: 'implementations',
  UNREALIZED_METHOD: 'implementations',
  UNREALIZED_FINDING: 'implementations',
  CONFORMANCE_ANALYSIS_SKIPPED: 'implementations',
  CONFORMANCE_DEGRADED: 'implementations',
  UNDECLARED_DEPENDENCY: 'implementations',
  UNREALIZED_DEPENDENCY: 'implementations',
  IMPORT_BYPASSES_PORTAL: 'implementations',
  MISSING_INTEGRATION_SIM: 'implementations',
  // A setting binding's code name: a code finding, like the linkage above.
  SETTING_BINDING_UNREALIZED: 'implementations',
  // L5 expectations: narratives and everything whose fuel is narrative edges
  // (the reachability walk and the hydration round-trip would drown a
  // narrative-less tree in findings about flows nobody designed).
  INTENT_FLOOR: 'implementations',
  UNNARRATED_COMPLEXITY: 'implementations',
  UNASSERTED_INVARIANT: 'implementations',
  MISSING_HYDRATION: 'implementations',
  UNUSED_COMPONENT: 'implementations',
  UNUSED_METHOD: 'implementations',
  // A declared setting no step, method or auth.from cites: a tree designed only to
  // components or interfaces writes no citations.
  SETTING_UNUSED: 'implementations',
};

/** The gate over one validation run: the effective design depth each spec is judged under. */
export interface DepthGate {
  /**
   * rule_context.depthUnjudged — the design depth this code needs, when the
   * effective design depth of the spec's subsystem is shallower and the gate
   * therefore skips the code there; null when the code is judged at that
   * depth (or is not gated at all).
   */
  depthUnjudged(code: string, specId: string | undefined): DesignDepth | null;
}

/** The depth gate of a run, given the effective design depth a spec is judged under (its subsystem's, else the project's). */
export function depthGate(effectiveDepthOf: (specId: string | undefined) => DesignDepth): DepthGate {
  return {
    depthUnjudged(code: string, specId: string | undefined): DesignDepth | null {
      const required = Object.prototype.hasOwnProperty.call(DEPTH_GATED_CODES, code) ? DEPTH_GATED_CODES[code] : undefined;
      if (required === undefined) return null;
      return DEPTH_RANK[effectiveDepthOf(specId)] < DEPTH_RANK[required] ? required : null;
    },
  };
}
