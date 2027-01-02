# upgrade-v6.7.4-packs fixture

Three projects written and locked by the released `@wairon/cli@6.7.4`. They are used by
`tests/upgrade/v6-pack-evidence.test.ts` to prove that the v6-to-v7 step re-takes wairon 6's
`packs` gate part exactly. No LLM was involved.

## What it holds

Each project has an L0, one draft subsystem (`billing`) and the format-3 lock record that 6.7.4
wrote. Its `.wai/lock.json` records wairon 6's gate parts, `packs` among them.

- `none`: no pack selected.
- `one`: the `pack init tester` scaffold, pinned and bundled into `.wai/packs/tester/0.1.0`.
- `two`: packs `alpha` and `beta`, pinned and bundled. Both add an entry to the same language
  table: `alpha` adds `rust.unsupportedFlow.parallel`, and `beta` adds `Rust.unsupportedFlow.try`.
  wairon 6 merged that table entry by entry under the lower-cased name.

Only `.wai/project.yaml`, `.wai/specs`, `.wai/lock.json` and `.wai/packs` are kept.

## How it was generated

With the 6.7.4 CLI, in a temporary folder, each run isolated by `WAIRON_CACHE_DIR`,
`WAIRON_PACKS_DIR` and an empty `CLAUDE_CONFIG_DIR`:

```
wairon pack init tester; wairon pack init alpha; wairon pack init beta
# alpha/pack.yaml:  languages: { rust: { unsupportedFlow: { parallel: no structured parallel arms here } } }
# beta/pack.yaml:   languages: { Rust: { unsupportedFlow: { try: errors are values here } } }
# per project: wairon init --yes, add .wai/specs/billing/.index.yaml (a draft subsystem), then for each pack
wairon pack install ../<pack>; wairon pack use <pack> --pin --bundle --yes; wairon pack bundle <pack>
wairon lock --yes          # wairon lock-check --strict passes
```

Afterwards each `.install.yaml` origin was rewritten to `../<pack>`, and each record's `lockedBy`
to `{ id: fixture-approver, source: git }`. Neither is part of wairon 6's identity or of the pack
integrity.
