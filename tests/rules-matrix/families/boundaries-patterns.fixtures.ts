/**
 * Pattern-ownership fixtures, for the four rules that judge it:
 * doctrine/pattern-membership.ts (who may own and what a claim must name),
 * pattern-containment.ts (what each pattern must contain), unowned-blocks.ts
 * (the data blocks no pattern owns), registry-shape.ts (what a Registry may
 * be) and member-visibility.ts.
 *
 * Documented intents pinned here:
 *  - EMPTY_PATTERN (error): a pattern must own member blocks.
 *  - BLOCK_OWNS_MEMBERS (error): building blocks never use `owns`; a block's
 *    claim makes it no owner, so what it claims stays standalone.
 *  - INVALID_OWNED_MEMBER (error): owns must name existing components.
 *  - PATTERN_OWNS_PATTERN (error): patterns own only building blocks (a block
 *    owning a pattern is BLOCK_OWNS_MEMBERS, not this code).
 *  - SHARED_OWNED_MEMBER (error): a block has exactly one owner.
 *  - REPOSITORY_CONTAINMENT (error): Repository owns only Store/Index/Query/
 *    Adapter (a Registry member is REGISTRY_WRITE_PATH's one finding).
 *  - FEATURE_COMPONENT_CONTAINMENT (error): exactly one Orchestrator + one or
 *    more Views, nothing else.
 *  - ROUTER_COMPONENT_CONTAINMENT (error, two documented behaviors): must own
 *    a Portal facade AND at least one routed child.
 *  - VISIBILITY_VIOLATION (error): nobody reaches a block privately owned by
 *    ANOTHER pattern; the facade, the owner itself, and siblings are legal.
 *  - REGISTRY_WRITE_PATH (error): a Registry no Supervisor keeps that
 *    depends on a Store or that a Repository owns is a write path, retired
 *    in 7.0 — its methods belong on the Store.
 *  - REGISTRY_UNSUPERVISED (warning): a standalone Registry no Supervisor
 *    keeps and with no Store is a mistyped Store or a directory nobody keeps.
 *  - UNOWNED_QUERY (error): a Query computes reads over its own Repository's
 *    Store, so it is always a Repository member.
 */
import { defineRuleFixture } from '../harness.js';

const SYSTEM = {
  name: 'MediBook',
  vision: 'Clinic appointment booking platform covering scheduling, pharmacy, and partner integrations.',
};

const PHARMACY_SUB = { id: 'pharmacy', description: 'Medication dispensing and refill management for the clinic.' };

const MEDICATION_STORE = { id: 'medication-store', componentType: 'Store', description: 'Holds the medication inventory records.' };
const MEDICATION_INDEX = { id: 'medication-code-index', componentType: 'Index', description: 'In-memory lookup of medication inventory records by code.' };

export default [
  // -------------------------------------------------------------------------
  // EMPTY_PATTERN
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'EMPTY_PATTERN',
    severity: 'error',
    anchoredTo: 'medication-repository',
    expectFire: true,
    scenario:
      'The medication repository pattern declares no owned member blocks, so there is no store, registry, or index behind its facade.',
    tree: {
      system: SYSTEM,
      subsystems: [PHARMACY_SUB],
      components: [
        { id: 'medication-repository', componentType: 'Repository', description: 'Facade meant to front the medication data blocks.', owns: [] },
      ],
    },
  }),
  defineRuleFixture({
    code: 'EMPTY_PATTERN',
    expectFire: false,
    reason: 'The Repository owns its member blocks via `owns`, which is exactly what the pattern definition prescribes.',
    scenario:
      'The medication repository pattern owns its medication store and write registry behind one facade.',
    tree: {
      system: SYSTEM,
      subsystems: [PHARMACY_SUB],
      components: [
        {
          id: 'medication-repository',
          componentType: 'Repository',
          description: 'Facade over the medication store and its write registry.',
          owns: ['medication-store', 'medication-code-index'],
        },
        MEDICATION_STORE,
        MEDICATION_INDEX,
      ],
    },
  }),

  // -------------------------------------------------------------------------
  // BLOCK_OWNS_MEMBERS
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'BLOCK_OWNS_MEMBERS',
    severity: 'error',
    anchoredTo: 'dose-scheduling-orchestrator',
    expectFire: true,
    scenario:
      'The dose scheduling orchestrator, a building block, tries to privately own the dose plan store instead of depending on it.',
    tree: {
      system: SYSTEM,
      subsystems: [PHARMACY_SUB],
      components: [
        {
          id: 'dose-scheduling-orchestrator',
          componentType: 'Orchestrator',
          description: 'Schedules medication doses for admitted patients.',
          owns: ['dose-plan-store'],
        },
        { id: 'dose-plan-store', componentType: 'Store', description: 'Holds the planned dose schedules.' },
      ],
    },
  }),
  defineRuleFixture({
    code: 'BLOCK_OWNS_MEMBERS',
    expectFire: false,
    reason: 'The building block collaborates via dependsOn and owns nothing — only patterns use `owns`.',
    scenario:
      'The dose scheduling orchestrator depends on the dose plan store as a collaborator without claiming ownership.',
    tree: {
      system: SYSTEM,
      subsystems: [PHARMACY_SUB],
      components: [
        {
          id: 'dose-scheduling-orchestrator',
          componentType: 'Orchestrator',
          description: 'Schedules medication doses for admitted patients.',
          dependsOn: ['dose-plan-store'],
        },
        { id: 'dose-plan-store', componentType: 'Store', description: 'Holds the planned dose schedules.' },
      ],
    },
  }),

  // -------------------------------------------------------------------------
  // INVALID_OWNED_MEMBER
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'INVALID_OWNED_MEMBER',
    severity: 'error',
    anchoredTo: 'medication-repository',
    expectFire: true,
    scenario:
      'The medication repository claims ownership of a medication batch store that was deleted from the pharmacy subsystem.',
    tree: {
      system: SYSTEM,
      subsystems: [PHARMACY_SUB],
      components: [
        {
          id: 'medication-repository',
          componentType: 'Repository',
          description: 'Facade over the medication data blocks.',
          owns: ['medication-store', 'medication-batch-store'],
        },
        MEDICATION_STORE,
      ],
    },
  }),
  defineRuleFixture({
    code: 'INVALID_OWNED_MEMBER',
    expectFire: false,
    reason: 'Every owns entry resolves to an existing component of the tree.',
    scenario:
      'The medication repository owns exactly the medication store and registry components that exist in the pharmacy subsystem.',
    tree: {
      system: SYSTEM,
      subsystems: [PHARMACY_SUB],
      components: [
        {
          id: 'medication-repository',
          componentType: 'Repository',
          description: 'Facade over the medication data blocks.',
          owns: ['medication-store', 'medication-code-index'],
        },
        MEDICATION_STORE,
        MEDICATION_INDEX,
      ],
    },
  }),

  // -------------------------------------------------------------------------
  // PATTERN_OWNS_PATTERN
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'PATTERN_OWNS_PATTERN',
    severity: 'error',
    anchoredTo: 'pharmacy-repository',
    expectFire: true,
    scenario:
      'The pharmacy repository tries to own the dispensing repository, nesting one pattern inside another instead of composing them at the subsystem level.',
    tree: {
      system: SYSTEM,
      subsystems: [PHARMACY_SUB],
      components: [
        {
          id: 'pharmacy-repository',
          componentType: 'Repository',
          description: 'Facade over the pharmacy data blocks.',
          owns: ['medication-store', 'dispensing-repository'],
        },
        MEDICATION_STORE,
        {
          id: 'dispensing-repository',
          componentType: 'Repository',
          description: 'Facade over the dispensing record blocks.',
          owns: ['dispensing-record-store'],
        },
        { id: 'dispensing-record-store', componentType: 'Store', description: 'Holds the dispensing records.' },
      ],
    },
  }),
  defineRuleFixture({
    code: 'PATTERN_OWNS_PATTERN',
    expectFire: false,
    reason: 'Both patterns own only building blocks and stand side by side in the subsystem — patterns compose at L1, never by nesting.',
    scenario:
      'The pharmacy repository and the dispensing repository each own their building blocks and are composed side by side in the pharmacy subsystem.',
    tree: {
      system: SYSTEM,
      subsystems: [PHARMACY_SUB],
      components: [
        {
          id: 'pharmacy-repository',
          componentType: 'Repository',
          description: 'Facade over the pharmacy data blocks.',
          owns: ['medication-store'],
        },
        MEDICATION_STORE,
        {
          id: 'dispensing-repository',
          componentType: 'Repository',
          description: 'Facade over the dispensing record blocks.',
          owns: ['dispensing-record-store'],
        },
        { id: 'dispensing-record-store', componentType: 'Store', description: 'Holds the dispensing records.' },
      ],
    },
  }),

  // -------------------------------------------------------------------------
  // SHARED_OWNED_MEMBER
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'SHARED_OWNED_MEMBER',
    severity: 'error',
    expectFire: true,
    scenario:
      'Both the medication repository and the inventory repository claim private ownership of the same medication store.',
    tree: {
      system: SYSTEM,
      subsystems: [PHARMACY_SUB],
      components: [
        {
          id: 'medication-repository',
          componentType: 'Repository',
          description: 'Facade over the medication data blocks.',
          owns: ['medication-store'],
        },
        {
          id: 'inventory-repository',
          componentType: 'Repository',
          description: 'Facade over the stock inventory data blocks.',
          owns: ['medication-store'],
        },
        MEDICATION_STORE,
      ],
    },
  }),
  defineRuleFixture({
    code: 'SHARED_OWNED_MEMBER',
    expectFire: false,
    reason: 'Each repository owns its own store — every block has exactly one owner.',
    scenario:
      'The medication repository and the inventory repository each own their own distinct store.',
    tree: {
      system: SYSTEM,
      subsystems: [PHARMACY_SUB],
      components: [
        {
          id: 'medication-repository',
          componentType: 'Repository',
          description: 'Facade over the medication data blocks.',
          owns: ['medication-store'],
        },
        {
          id: 'inventory-repository',
          componentType: 'Repository',
          description: 'Facade over the stock inventory data blocks.',
          owns: ['stock-inventory-store'],
        },
        MEDICATION_STORE,
        { id: 'stock-inventory-store', componentType: 'Store', description: 'Holds the stock inventory records.' },
      ],
    },
  }),

  // -------------------------------------------------------------------------
  // REPOSITORY_CONTAINMENT
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'REPOSITORY_CONTAINMENT',
    severity: 'error',
    anchoredTo: 'medication-repository',
    expectFire: true,
    scenario:
      'The medication repository owns the refill reminder orchestrator, folding workflow logic into a pattern that may only contain data blocks.',
    tree: {
      system: SYSTEM,
      subsystems: [PHARMACY_SUB],
      components: [
        {
          id: 'medication-repository',
          componentType: 'Repository',
          description: 'Facade over the medication data blocks.',
          owns: ['medication-store', 'refill-reminder-orchestrator'],
        },
        MEDICATION_STORE,
        { id: 'refill-reminder-orchestrator', componentType: 'Orchestrator', description: 'Drives refill reminder campaigns.' },
      ],
    },
  }),
  defineRuleFixture({
    code: 'REPOSITORY_CONTAINMENT',
    expectFire: false,
    reason: 'The Repository owns exactly the documented member set: Store, Index, Query, and (optionally) a backend Adapter.',
    scenario:
      'The medication repository owns its store, write registry, read index, reorder query, and the backing database adapter — the full documented containment.',
    tree: {
      system: SYSTEM,
      subsystems: [PHARMACY_SUB],
      components: [
        {
          id: 'medication-repository',
          componentType: 'Repository',
          description: 'Facade over the medication data blocks.',
          owns: ['medication-store', 'medication-code-index', 'medication-lookup-index', 'medication-reorder-query', 'medication-db-adapter'],
        },
        MEDICATION_STORE,
        MEDICATION_INDEX,
        { id: 'medication-lookup-index', componentType: 'Index', description: 'Read projection for medication lookups.' },
        { id: 'medication-reorder-query', componentType: 'Query', description: 'Computed read of the medications below their reorder level.' },
        { id: 'medication-db-adapter', componentType: 'Adapter', description: 'Backend adapter to the pharmacy database.' },
      ],
    },
  }),

  defineRuleFixture({
    code: 'REPOSITORY_CONTAINMENT',
    severity: 'error',
    anchoredTo: 'dispensing-repository',
    expectFire: true,
    scenario:
      'The dispensing repository owns, beside its store, the directory of live dispensing robots that the robot supervisor registers each robot in — a directory inside a data facade.',
    tree: {
      system: SYSTEM,
      subsystems: [PHARMACY_SUB],
      components: [
        { id: 'dispensing-repository', componentType: 'Repository', description: 'Facade over the dispensing records.', owns: ['dispensing-store', 'robot-handle-registry'] },
        { id: 'dispensing-store', componentType: 'Store', description: 'Holds the dispensing records.' },
        { id: 'robot-handle-registry', componentType: 'Registry', description: 'Directory of the live dispensing robots, looked up by id.' },
        { id: 'robot-supervisor', componentType: 'Supervisor', description: 'Starts and stops the dispensing robots.', dependsOn: ['robot-handle-registry'] },
      ],
      interfaces: [
        { id: 'irobot_handle_registry', component: 'robot-handle-registry', methods: [{ name: 'enroll', description: 'Enroll a live robot handle under its id.', effect: 'lifecycle' }] },
        { id: 'irobot_supervisor', component: 'robot-supervisor', methods: [{ name: 'startRobot', description: 'Start one dispensing robot.' }] },
      ],
      implementations: [
        { id: 'robot_supervisor_impl', contract: 'irobot_supervisor', methods: [{ name: 'startRobot', narrative: [{ stepNumber: 1, type: 'call', description: 'Enroll the started robot.', targetComponent: 'robot-handle-registry', targetMethod: 'enroll' }] }] },
      ],
    },
  }),

  // -------------------------------------------------------------------------
  // FEATURE_COMPONENT_CONTAINMENT (frontend profile so the slice is legal)
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'FEATURE_COMPONENT_CONTAINMENT',
    severity: 'error',
    anchoredTo: 'refill-request-feature',
    expectFire: true,
    scenario:
      'The refill request feature slice owns two orchestrators, which the pattern reads as a second feature hiding inside the slice.',
    tree: {
      system: SYSTEM,
      projectType: 'frontend-reactive',
      subsystems: [{ id: 'pharmacy-web-ui', description: 'The pharmacy self-service web frontend.' }],
      components: [
        {
          id: 'refill-request-feature',
          componentType: 'FeatureComponent',
          description: 'The refill request feature slice of the pharmacy UI.',
          owns: ['refill-request-orchestrator', 'refill-history-orchestrator', 'refill-request-view'],
        },
        { id: 'refill-request-orchestrator', componentType: 'Orchestrator', description: 'Logic hook driving the refill request flow.' },
        { id: 'refill-history-orchestrator', componentType: 'Orchestrator', description: 'Logic hook loading past refill requests.' },
        { id: 'refill-request-view', componentType: 'View', description: 'Renders the refill request form.' },
      ],
    },
  }),
  defineRuleFixture({
    code: 'FEATURE_COMPONENT_CONTAINMENT',
    expectFire: false,
    reason: 'Exactly one Orchestrator (the logic side) plus one or more Views (the UI faces) is the documented feature-slice shape.',
    scenario:
      'The refill request feature slice owns one logic orchestrator and its two view faces, the form and the confirmation panel.',
    tree: {
      system: SYSTEM,
      projectType: 'frontend-reactive',
      subsystems: [{ id: 'pharmacy-web-ui', description: 'The pharmacy self-service web frontend.' }],
      components: [
        {
          id: 'refill-request-feature',
          componentType: 'FeatureComponent',
          description: 'The refill request feature slice of the pharmacy UI.',
          owns: ['refill-request-orchestrator', 'refill-request-view', 'refill-confirmation-view'],
        },
        { id: 'refill-request-orchestrator', componentType: 'Orchestrator', description: 'Logic hook driving the refill request flow.' },
        { id: 'refill-request-view', componentType: 'View', description: 'Renders the refill request form.' },
        { id: 'refill-confirmation-view', componentType: 'View', description: 'Renders the refill confirmation panel.' },
      ],
    },
  }),

  // -------------------------------------------------------------------------
  // ROUTER_COMPONENT_CONTAINMENT — both documented behaviors
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'ROUTER_COMPONENT_CONTAINMENT',
    severity: 'error',
    anchoredTo: 'pharmacy-shell-router',
    expectFire: true,
    scenario:
      'The pharmacy shell router owns only its child views and lacks the Portal facade that should front the routing.',
    tree: {
      system: SYSTEM,
      projectType: 'frontend-reactive',
      subsystems: [{ id: 'pharmacy-web-ui', description: 'The pharmacy self-service web frontend.' }],
      components: [
        {
          id: 'pharmacy-shell-router',
          componentType: 'RouterComponent',
          description: 'Routes between the pharmacy UI\'s top-level pages.',
          owns: ['refill-request-view', 'order-status-view'],
        },
        { id: 'refill-request-view', componentType: 'View', description: 'Renders the refill request form.' },
        { id: 'order-status-view', componentType: 'View', description: 'Renders the order status page.' },
      ],
    },
  }),
  defineRuleFixture({
    code: 'ROUTER_COMPONENT_CONTAINMENT',
    severity: 'error',
    anchoredTo: 'pharmacy-shell-router',
    expectFire: true,
    scenario:
      'The pharmacy shell router owns its Portal facade but no child component or view to route to.',
    tree: {
      system: SYSTEM,
      projectType: 'frontend-reactive',
      subsystems: [{ id: 'pharmacy-web-ui', description: 'The pharmacy self-service web frontend.' }],
      components: [
        {
          id: 'pharmacy-shell-router',
          componentType: 'RouterComponent',
          description: 'Routes between the pharmacy UI\'s top-level pages.',
          owns: ['pharmacy-shell-portal'],
        },
        { id: 'pharmacy-shell-portal', componentType: 'Portal', transport: 'Custom', description: 'The routing facade of the pharmacy UI shell.' },
      ],
    },
  }),
  defineRuleFixture({
    code: 'ROUTER_COMPONENT_CONTAINMENT',
    expectFire: false,
    reason: 'The RouterComponent owns its Portal facade and at least one routed child — both documented obligations are met.',
    scenario:
      'The pharmacy shell router owns its Portal facade plus the refill and order status views it routes between.',
    tree: {
      system: SYSTEM,
      projectType: 'frontend-reactive',
      subsystems: [{ id: 'pharmacy-web-ui', description: 'The pharmacy self-service web frontend.' }],
      components: [
        {
          id: 'pharmacy-shell-router',
          componentType: 'RouterComponent',
          description: 'Routes between the pharmacy UI\'s top-level pages.',
          owns: ['pharmacy-shell-portal', 'refill-request-view', 'order-status-view'],
        },
        { id: 'pharmacy-shell-portal', componentType: 'Portal', transport: 'Custom', description: 'The routing facade of the pharmacy UI shell.' },
        { id: 'refill-request-view', componentType: 'View', description: 'Renders the refill request form.' },
        { id: 'order-status-view', componentType: 'View', description: 'Renders the order status page.' },
      ],
    },
  }),

  // -------------------------------------------------------------------------
  // VISIBILITY_VIOLATION
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'VISIBILITY_VIOLATION',
    severity: 'error',
    anchoredTo: 'refill-reminder-orchestrator',
    expectFire: true,
    scenario:
      'The refill reminder orchestrator reaches the medication store that the medication repository privately owns, bypassing the facade.',
    tree: {
      system: SYSTEM,
      subsystems: [PHARMACY_SUB],
      components: [
        {
          id: 'medication-repository',
          componentType: 'Repository',
          description: 'Facade over the medication data blocks.',
          owns: ['medication-store', 'medication-code-index'],
        },
        MEDICATION_STORE,
        MEDICATION_INDEX,
        {
          id: 'refill-reminder-orchestrator',
          componentType: 'Orchestrator',
          description: 'Drives refill reminder campaigns.',
          dependsOn: ['medication-store'],
        },
      ],
    },
  }),
  defineRuleFixture({
    code: 'VISIBILITY_VIOLATION',
    expectFire: false,
    reason: 'The consumer depends on the pattern FACADE, which is the documented access path to privately owned members.',
    scenario:
      'The refill reminder orchestrator reads medication data through the medication repository facade.',
    tree: {
      system: SYSTEM,
      subsystems: [PHARMACY_SUB],
      components: [
        {
          id: 'medication-repository',
          componentType: 'Repository',
          description: 'Facade over the medication data blocks.',
          owns: ['medication-store', 'medication-code-index'],
        },
        MEDICATION_STORE,
        MEDICATION_INDEX,
        {
          id: 'refill-reminder-orchestrator',
          componentType: 'Orchestrator',
          description: 'Drives refill reminder campaigns.',
          dependsOn: ['medication-repository'],
        },
      ],
    },
  }),
  defineRuleFixture({
    code: 'VISIBILITY_VIOLATION',
    expectFire: false,
    reason: 'A sibling member of the SAME pattern may reach a co-owned block (documented: the owning pattern and siblings are inside the visibility group).',
    scenario:
      'Inside the medication repository, the code index reads its sibling medication store to project the records it looks up.',
    tree: {
      system: SYSTEM,
      subsystems: [PHARMACY_SUB],
      components: [
        {
          id: 'medication-repository',
          componentType: 'Repository',
          description: 'Facade over the medication data blocks.',
          owns: ['medication-store', 'medication-code-index'],
        },
        MEDICATION_STORE,
        { ...MEDICATION_INDEX, dependsOn: ['medication-store'] },
      ],
    },
  }),

  // -------------------------------------------------------------------------
  // REGISTRY_WRITE_PATH
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'REGISTRY_WRITE_PATH',
    severity: 'error',
    anchoredTo: 'consent-form-registry',
    expectFire: true,
    scenario:
      'The consent form repository keeps a registry beside its store that validates each consent form and writes it into the store — the write path 7.0 retired.',
    tree: {
      system: SYSTEM,
      subsystems: [{ id: 'patient-intake', description: 'Patient intake, eligibility, and consent handling.' }],
      components: [
        {
          id: 'consent-form-repository',
          componentType: 'Repository',
          description: 'Facade over the consent form data blocks.',
          owns: ['consent-form-store', 'consent-form-registry'],
        },
        { id: 'consent-form-store', componentType: 'Store', description: 'Holds the signed patient consent forms.' },
        { id: 'consent-form-registry', componentType: 'Registry', description: 'Validated write path for patient consent forms.', dependsOn: ['consent-form-store'] },
      ],
    },
  }),
  defineRuleFixture({
    code: 'REGISTRY_WRITE_PATH',
    severity: 'error',
    anchoredTo: 'referral-registry',
    expectFire: true,
    scenario:
      'A standalone referral registry writes incoming referrals into the referral store it depends on, outside any Repository.',
    tree: {
      system: SYSTEM,
      subsystems: [{ id: 'patient-intake', description: 'Patient intake, eligibility, and consent handling.' }],
      components: [
        { id: 'referral-store', componentType: 'Store', description: 'Holds the incoming referrals.' },
        { id: 'referral-registry', componentType: 'Registry', description: 'Validated write path for incoming referrals.', dependsOn: ['referral-store'] },
      ],
    },
  }),
  defineRuleFixture({
    code: 'REGISTRY_WRITE_PATH',
    expectFire: false,
    reason: 'The write lives on the Store itself and the Repository owns only its Store and Index — the 7.0 shape, with no Registry at all.',
    scenario:
      'The consent form repository writes consent forms straight into its store, which checks them through pure consent rules, beside an in-memory index.',
    tree: {
      system: SYSTEM,
      subsystems: [{ id: 'patient-intake', description: 'Patient intake, eligibility, and consent handling.' }],
      components: [
        {
          id: 'consent-form-repository',
          componentType: 'Repository',
          description: 'Facade over the consent form data blocks.',
          owns: ['consent-form-store', 'consent-form-index'],
        },
        { id: 'consent-form-store', componentType: 'Store', description: 'Holds the signed patient consent forms.', dependsOn: ['consent-rules'] },
        { id: 'consent-form-index', componentType: 'Index', description: 'In-memory lookup of consent forms by patient.', dependsOn: ['consent-form-store'] },
        { id: 'consent-rules', componentType: 'Orchestrator', dependencyClass: 'pure', description: 'Pure rules a consent form must satisfy.' },
      ],
    },
  }),
  defineRuleFixture({
    code: 'REGISTRY_WRITE_PATH',
    severity: 'error',
    anchoredTo: 'intake-worker-registry',
    expectFire: true,
    scenario:
      'The intake worker supervisor owns the directory of its live intake workers, and that directory writes its entries into a checkpoint store — a directory writes to no Store, so it is a write path even under its Supervisor.',
    tree: {
      system: SYSTEM,
      subsystems: [{ id: 'patient-intake', description: 'Patient intake, eligibility, and consent handling.' }],
      components: [
        { id: 'intake-worker-supervisor', componentType: 'Supervisor', description: 'Supervises the live intake workers.', owns: ['intake-worker-registry'] },
        { id: 'intake-worker-registry', componentType: 'Registry', description: 'Directory of the live intake workers, looked up by id.', dependsOn: ['intake-checkpoint-store'] },
        { id: 'intake-checkpoint-store', componentType: 'Store', description: 'Holds the intake checkpoints a restarted worker resumes from.' },
      ],
    },
  }),

  defineRuleFixture({
    code: 'REGISTRY_WRITE_PATH',
    expectFire: false,
    reason: 'A Registry a Supervisor owns that holds the live handles itself and writes to no Store is a directory, the one shape a Registry has.',
    scenario:
      'The intake worker supervisor owns the directory of its live intake workers, which holds their handles itself.',
    tree: {
      system: SYSTEM,
      subsystems: [{ id: 'patient-intake', description: 'Patient intake, eligibility, and consent handling.' }],
      components: [
        { id: 'intake-worker-supervisor', componentType: 'Supervisor', description: 'Supervises the live intake workers.', owns: ['intake-worker-registry'] },
        { id: 'intake-worker-registry', componentType: 'Registry', description: 'Directory of the live intake workers, looked up by id.' },
      ],
    },
  }),

  // -------------------------------------------------------------------------
  // REGISTRY_UNSUPERVISED
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'REGISTRY_UNSUPERVISED',
    severity: 'warning',
    anchoredTo: 'consent-form-registry',
    expectFire: true,
    scenario:
      'The consent form registry stands alone with no Store and no Supervisor keeping it, so it is either a mistyped store holding the forms itself or a directory nobody maintains.',
    tree: {
      system: SYSTEM,
      subsystems: [{ id: 'patient-intake', description: 'Patient intake, eligibility, and consent handling.' }],
      components: [
        { id: 'consent-form-registry', componentType: 'Registry', description: 'Holds the signed patient consent forms.' },
      ],
    },
  }),
  defineRuleFixture({
    code: 'REGISTRY_UNSUPERVISED',
    expectFire: false,
    reason: 'A Supervisor owns the Registry as its supervision state: the directory of live things it keeps, the one shape a Registry has.',
    scenario:
      'The intake worker supervisor owns the directory of its live intake workers.',
    tree: {
      system: SYSTEM,
      subsystems: [{ id: 'patient-intake', description: 'Patient intake, eligibility, and consent handling.' }],
      components: [
        { id: 'intake-worker-supervisor', componentType: 'Supervisor', description: 'Supervises the live intake workers.', owns: ['intake-worker-registry'] },
        { id: 'intake-worker-registry', componentType: 'Registry', description: 'Directory of the live intake workers, looked up by id.' },
      ],
    },
  }),

  // -------------------------------------------------------------------------
  // UNOWNED_QUERY
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'UNOWNED_QUERY',
    severity: 'error',
    anchoredTo: 'refill-due-query',
    expectFire: true,
    scenario:
      'The refill due query computes which prescriptions are due for refill but stands outside the refill repository whose store it reads.',
    tree: {
      system: SYSTEM,
      subsystems: [PHARMACY_SUB],
      components: [
        {
          id: 'refill-repository',
          componentType: 'Repository',
          description: 'Facade over the refill prescription data blocks.',
          owns: ['refill-prescription-store'],
        },
        { id: 'refill-prescription-store', componentType: 'Store', description: 'Holds the refillable prescriptions.' },
        {
          id: 'refill-due-query',
          componentType: 'Query',
          description: 'Computed read of the prescriptions due for refill.',
          dependsOn: ['refill-prescription-store'],
        },
      ],
    },
  }),
  defineRuleFixture({
    code: 'UNOWNED_QUERY',
    expectFire: false,
    reason: 'The Query is a member of the Repository whose Store it reads — the only home a Query has.',
    scenario:
      'The refill due query is a member of the refill repository and computes its read over the sibling prescription store.',
    tree: {
      system: SYSTEM,
      subsystems: [PHARMACY_SUB],
      components: [
        {
          id: 'refill-repository',
          componentType: 'Repository',
          description: 'Facade over the refill prescription data blocks.',
          owns: ['refill-prescription-store', 'refill-due-query'],
        },
        { id: 'refill-prescription-store', componentType: 'Store', description: 'Holds the refillable prescriptions.' },
        {
          id: 'refill-due-query',
          componentType: 'Query',
          description: 'Computed read of the prescriptions due for refill.',
          dependsOn: ['refill-prescription-store'],
        },
      ],
    },
  }),

  // -------------------------------------------------------------------------
  // A RouterComponent has exactly one Portal facade; only a pattern's owns
  // makes it an owner (a block's claim is wholly BLOCK_OWNS_MEMBERS)
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'ROUTER_COMPONENT_CONTAINMENT',
    severity: 'error',
    anchoredTo: 'pharmacy-shell-router',
    expectFire: true,
    scenario:
      'The pharmacy shell router owns two Portal facades, a patient shell and a staff shell, giving the one routing pattern two front doors.',
    tree: {
      system: SYSTEM,
      projectType: 'frontend-reactive',
      subsystems: [{ id: 'pharmacy-web-ui', description: 'The pharmacy self-service web frontend.' }],
      components: [
        {
          id: 'pharmacy-shell-router',
          componentType: 'RouterComponent',
          description: 'Routes between the pharmacy UI\'s top-level pages.',
          owns: ['patient-shell-portal', 'staff-shell-portal', 'refill-request-view'],
        },
        { id: 'patient-shell-portal', componentType: 'Portal', transport: 'Custom', description: 'The routing facade of the patient-facing pharmacy shell.' },
        { id: 'staff-shell-portal', componentType: 'Portal', transport: 'Custom', description: 'The routing facade of the staff-facing pharmacy shell.' },
        { id: 'refill-request-view', componentType: 'View', description: 'Renders the refill request form.' },
      ],
    },
  }),
  defineRuleFixture({
    code: 'PATTERN_OWNS_PATTERN',
    expectFire: false,
    reason: 'The owner is a building block, whose owns is wholly the BLOCK_OWNS_MEMBERS finding; only a pattern owning a pattern is this code.',
    scenario:
      'The dispensing orchestrator, a building block, claims the dispensing repository through owns instead of depending on it.',
    tree: {
      system: SYSTEM,
      subsystems: [PHARMACY_SUB],
      components: [
        {
          id: 'dispensing-orchestrator',
          componentType: 'Orchestrator',
          description: 'Drives the dispensing workflow.',
          owns: ['dispensing-repository'],
        },
        {
          id: 'dispensing-repository',
          componentType: 'Repository',
          description: 'Facade over the dispensing record blocks.',
          owns: ['dispensing-record-store'],
        },
        { id: 'dispensing-record-store', componentType: 'Store', description: 'Holds the dispensing records.' },
      ],
    },
  }),
  defineRuleFixture({
    code: 'VISIBILITY_VIOLATION',
    expectFire: false,
    reason: 'A building block\'s owns makes it no owner, so the store stays standalone and depending on it reaches no pattern\'s private member.',
    scenario:
      'The refill reminder orchestrator depends on the dose plan store that the dose scheduling orchestrator wrongly claims through owns.',
    tree: {
      system: SYSTEM,
      subsystems: [PHARMACY_SUB],
      components: [
        {
          id: 'dose-scheduling-orchestrator',
          componentType: 'Orchestrator',
          description: 'Schedules medication doses for admitted patients.',
          owns: ['dose-plan-store'],
        },
        {
          id: 'refill-reminder-orchestrator',
          componentType: 'Orchestrator',
          description: 'Drives refill reminder campaigns.',
          dependsOn: ['dose-plan-store'],
        },
        { id: 'dose-plan-store', componentType: 'Store', description: 'Holds the planned dose schedules.' },
      ],
    },
  }),
];
