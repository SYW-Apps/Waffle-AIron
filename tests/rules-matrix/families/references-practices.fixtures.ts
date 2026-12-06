/**
 * Practice selection references
 * (src/core/rules/extension/practice-references.ts).
 *
 * Documented intents pinned here:
 *  - UNKNOWN_PRACTICE (warning): every practice the project.yaml `practices`
 *    selection names, `!`-drops included, is declared by a loaded pack.
 *  - UNKNOWN_PRACTICE_SCOPE (warning): every subsystems / components / roles key
 *    names a subsystem, a component of this tree, or a built-in agent role.
 *
 * These run with the ledger-platform fixture pack loaded, which declares the
 * practice `double-entry-review`.
 */
import { defineRuleFixture, FIXTURE_PACK_DIR } from '../harness.js';

const ledgerTree = (practices: Record<string, unknown>) => ({
  subsystems: [{ id: 'ledger', description: 'Double-entry postings and balances.' }],
  components: [
    {
      id: 'posting-store',
      componentType: 'Store',
      subsystem: 'ledger',
      description: 'Holds the ledger postings, keyed by posting id.',
    },
  ],
  packs: [FIXTURE_PACK_DIR],
  practices,
});

export default [
  // -------------------------------------------------------------------------
  // UNKNOWN_PRACTICE
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'UNKNOWN_PRACTICE',
    severity: 'warning',
    expectFire: true,
    scenario:
      'The ledger project selects a triple-entry-review practice for its ledger subsystem, which no loaded pack declares.',
    tree: ledgerTree({ subsystems: { ledger: ['triple-entry-review'] } }),
  }),
  defineRuleFixture({
    code: 'UNKNOWN_PRACTICE',
    expectFire: false,
    reason: 'The selected practice, and the one the component drops, are declared by the loaded ledger-platform pack.',
    scenario:
      'The ledger project works under double-entry-review, and the posting store drops it again.',
    tree: ledgerTree({ use: ['double-entry-review'], components: { 'posting-store': ['!double-entry-review'] } }),
  }),

  // -------------------------------------------------------------------------
  // UNKNOWN_PRACTICE_SCOPE
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'UNKNOWN_PRACTICE_SCOPE',
    severity: 'warning',
    expectFire: true,
    scenario:
      'The ledger project selects double-entry-review for a "payouts" subsystem its tree does not have.',
    tree: ledgerTree({ subsystems: { payouts: ['double-entry-review'] } }),
  }),
  defineRuleFixture({
    code: 'UNKNOWN_PRACTICE_SCOPE',
    expectFire: false,
    reason: 'Every key names something real: the ledger subsystem, the posting store and the built-in reviewer role.',
    scenario:
      'The ledger project selects double-entry-review for its ledger subsystem, its posting store and its reviewers.',
    tree: ledgerTree({
      subsystems: { ledger: ['double-entry-review'] },
      components: { 'posting-store': ['double-entry-review'] },
      roles: { reviewer: ['double-entry-review'] },
    }),
  }),

  // -------------------------------------------------------------------------
  // PRACTICE_FILL_INVALID
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'PRACTICE_FILL_INVALID',
    severity: 'warning',
    expectFire: true,
    scenario:
      'The ledger project selects ledger-misfills, whose fills name a slot no skill marks, a skill that is not built in, and replace the appendable discussion slot.',
    tree: ledgerTree({ use: ['ledger-misfills'] }),
  }),
  defineRuleFixture({
    code: 'PRACTICE_FILL_INVALID',
    expectFire: false,
    reason: 'ledger-voice replaces a replaceable slot and appends to an appendable one, both of a built-in skill.',
    scenario: 'The ledger project selects ledger-voice, whose two fills are valid.',
    tree: ledgerTree({ use: ['ledger-voice'] }),
  }),

  // -------------------------------------------------------------------------
  // PRACTICE_SLOT_CONFLICT
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'PRACTICE_SLOT_CONFLICT',
    severity: 'warning',
    expectFire: true,
    scenario:
      'The ledger project selects ledger-terse and ledger-explicit for the whole project, and both replace the code-economy slot of sdd-implement.',
    tree: ledgerTree({ use: ['ledger-terse', 'ledger-explicit'] }),
  }),
  defineRuleFixture({
    code: 'PRACTICE_SLOT_CONFLICT',
    expectFire: false,
    reason: 'The posting store is a narrower scope than the project: its replacement wins, so no two replacements compete from one scope.',
    scenario:
      'The ledger project selects ledger-terse for the whole project and ledger-explicit for its posting store alone.',
    tree: ledgerTree({ use: ['ledger-terse'], components: { 'posting-store': ['ledger-explicit'] } }),
  }),
];
