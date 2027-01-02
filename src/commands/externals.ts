import chalk from 'chalk';
import { ownGet } from '../utils/own.js';
import { logger } from '../utils/logger.js';
import { WaironError } from '../utils/errors.js';
import { assertProjectInitialized } from '../config/paths.js';
import { declareExternal, getExternalsStatus, listConsumers, listExternals, pinExternals, removeExternal, updateExternalUse } from './adapters/surfaces.js';
import { stageProducerVersions } from './validate.js';
import { loadProjectConfig } from './adapters/core.js';
import { declaredExternals, consumerMethodLabels, relationHealth, type ExternalAddition, type ExternalConsumer, type ExternalListing, type ExternalPin, type ExternalRemoval, type ExternalStatus, type ExternalUseChange, type ProducerStageVersion, type RelationHealth } from '../models/index.js';

// ---------------------------------------------------------------------------
// `wairon externals` (sdd_cli → sdd_surfaces, through the surfaces client adapter)
//
// add <alias> [<source>] — declare one external in .wai/project.yaml, checked
//                against the producer it reaches and pinned by default (a
//                staged one from the version its stage holds, --stage)
// pin [alias…] — pin the named declared externals, else all, into
//                .wai/externals/ and .wai/inputs.lock.yaml; exit 1 when an
//                alias could not be pinned
// status       — each external's pin compared with its live producer at
//                signature level: the opt-in live gate (exit 1 incompatible,
//                2 not compared, 0 otherwise)
// list         — the declared externals, how each resolves, what is pinned
//                (an orphaned pin listed with its problem)
// remove <alias> — take one external and its pin out together
// use <alias>  — change one external field by field: add (--add) and remove
//                (--remove) its `use` imports, a new location (--source), a
//                move to another stage of its producer (--stage), pinned from
//                the version that stage holds
// consumers    — the family projects in reach that consume this project
// ---------------------------------------------------------------------------

/** An unknown `wairon externals` action. */
export class UnknownExternalsActionError extends WaironError {
  constructor(action: string) {
    super(`Unknown externals action "${action}" (supported: add, pin, status, list, remove, use, consumers).`);
    this.name = 'UnknownExternalsActionError';
  }
}

export interface ExternalsOptions {
  /** Print the structured answer instead of the table. */
  json?: boolean;
  /** add: the producer's project id when it differs from the alias (--project). */
  project?: string;
  /** add: git only — the branch, tag or full commit the pin follows (--ref). */
  ref?: string;
  /** add: the producer's stage to pin (--stage staging|prod); dev reads its dev design. use: move the external to that stage of its producer, the pin taken from the version it holds there (`dev` removes the stage; refused while its source carries a git ref). */
  stage?: string;
  /** add: git only — the producer's root inside the repository (--dir). */
  dir?: string;
  /** add: public names to import bare (--use a,b or --use '*'). */
  use?: string[];
  /** add: what the producer is to this project (--description). */
  description?: string;
  /** add: pin right after declaring (default true; --no-pin declares only). */
  pin?: boolean;
  /** add, use, remove: say what would change, write nothing (--dry-run); add still reads the producer. */
  dryRun?: boolean;
  /** use: public names to import bare (--add a,b or --add '*'). */
  add?: string[];
  /** use: names to stop importing (--remove a,b). */
  remove?: string[];
  /** use: a new location for the producer (--source <location>). */
  source?: string;
  /** consumers: folders to scan for projects declaring this one as an external (--search <dir>…). */
  search?: string[];
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

/** How a source.hosted external's reason begins when it is read outside a hosted server. */
const HOSTED_ONLY = 'hosted-only producer';

/** A short spelling of the version a staged external's stage holds: its commit, or `v<number>`. */
function spellVersion(v: ProducerStageVersion): string | undefined {
  if (v.commit !== undefined) return v.commit.slice(0, 10);
  if (v.number !== undefined) return `v${v.number}`;
  return undefined;
}

/** One line per staged alias: its stage and version, or the version's problem with its fix. */
function printVersions(versions: ProducerStageVersion[], aliases?: string[]): void {
  for (const v of versions) {
    if (aliases && !aliases.includes(v.alias)) continue;
    const version = spellVersion(v);
    if (v.problem) logger.warn(`    ${v.alias}: stage ${v.stage} — ${v.problem}`);
    else logger.info(chalk.gray(`    ${v.alias}: stage ${v.stage}${version ? ` at ${version}` : ''}`));
  }
}

/** One line per alias: its outcome, the used-name count and each unexported reference. */
function printPins(pins: ExternalPin[]): void {
  if (!pins.length) {
    logger.info('This project declares no externals (.wai/project.yaml `externals`).');
    return;
  }
  const outcome = (o: ExternalPin['outcome']): string =>
    o === 'pinned' ? chalk.green(o) : o === 'unchanged' ? chalk.gray(o) : chalk.yellow(o);
  for (const pin of pins) {
    // A source.hosted external outside a hosted server: say where it is available, never a bare unresolved.
    if (pin.outcome === 'unresolved' && pin.detail?.startsWith(HOSTED_ONLY)) {
      logger.info(`${chalk.cyan(pin.alias)} → ${pin.project ?? '?'}: ${chalk.yellow(pin.detail)}`);
      continue;
    }
    const what = pin.digest ? ` ${pin.usedNames} used name(s), ${pin.digest.slice(0, 19)}…` : '';
    logger.info(`${chalk.cyan(pin.alias)} → ${pin.project ?? '?'}: ${outcome(pin.outcome)}${what}${pin.detail ? ` — ${pin.detail}` : ''}`);
    for (const ref of pin.unexported) {
      // A used member the snapshot no longer carries is already named in the detail; say who uses it.
      const fix = ref.position === 'uncarried' ? 'the producer no longer has it — follow its rename or adapt the use' : 'export it from the producer\'s L0 to pin it';
      logger.info(`    unexported: "${ref.specId}" reaches "${ref.target}"${ref.member ? ` (${ref.member})` : ''} — ${fix}`);
    }
  }
}

/** How each health word reads in the table: never `current` beside `unreachable`. */
const HEALTH_WORD: Record<RelationHealth, string> = {
  incompatible: chalk.red('incompatible'),
  unavailable: chalk.yellow('not compared'),
  drifted: chalk.yellow('drifted'),
  ok: 'ok',
};

/** The status table: per alias its source, pin, reach and health, then each used member. */
function printStatuses(statuses: ExternalStatus[]): void {
  if (!statuses.length) {
    logger.info('This project declares no externals (.wai/project.yaml `externals`).');
    return;
  }
  for (const s of statuses) {
    const flags = [
      s.sourceKind,
      s.pinned ? 'pinned' : readLive(s) && s.reachable ? 'read live' : chalk.yellow('not pinned'),
      s.reachable ? 'reachable' : chalk.yellow('unreachable'),
      HEALTH_WORD[relationHealth(s)],
    ];
    logger.info(`${chalk.cyan(s.alias)} → ${s.project}: ${flags.join(', ')}${s.detail ? ` — ${s.detail}` : ''}`);
    if (s.stage !== undefined) {
      const pinned = s.pinnedVersion ?? 'not pinned';
      logger.info(`    stage ${s.stage}: pinned ${pinned}${s.liveVersion !== undefined ? `, live ${s.liveVersion}${s.liveVersion !== s.pinnedVersion ? chalk.yellow(' (moved)') : ''}` : ''}`);
    }
    if (s.staleFacts?.length) {
      logger.info(chalk.yellow(`    pinned snapshot is stale: ${s.staleFacts.join(', ')} changed in the producer — re-pin (\`wairon externals pin ${s.alias}\`) to refresh it`));
    }
    for (const u of s.uses) {
      const name = [u.publicName, u.member].filter(Boolean).join('.') || '(the external)';
      const state = u.state === 'renamed' && u.renamedTo ? `renamed to ${u.renamedTo}` : u.state;
      logger.info(`    ${name}: ${state}${u.code ? ` ${u.code}` : ''}${u.detail ? ` — ${u.detail}` : ''}`);
    }
  }
  // A legend for the words above that need one — only those this output used,
  // each with the fix it asks for. `ok`, `unchanged` and `changed` read as
  // themselves; a result that is all ok prints no legend at all.
  const legend = Object.entries(STATUS_LEGEND).flatMap(([word, text]) => {
    const using = statuses.filter((s) => relationHealth(s) === word || s.uses.some((u) => u.state === word));
    // An external read live holds no pin, so a word only such ones use asks for none.
    return using.length === 0 ? [] : [using.every(readLive) ? LIVE_LEGEND[word] ?? text : text];
  });
  if (legend.length > 0) logger.info(chalk.gray(legend.join(' · ')));
}

/** Whether an external is read live from a folder on disk and so never pinned. */
const readLive = (s: ExternalStatus): boolean => !s.pinned && s.stage === undefined && (s.sourceKind === 'family' || s.sourceKind === 'path');

/** What the words ask for where every external they stand on is read live: nothing there to re-pin. */
const LIVE_LEGEND: Record<string, string> = {
  incompatible: 'incompatible: adapt the uses (read live: nothing to re-pin)',
  unavailable: 'not compared: make the producer reachable — never a pass',
  renamed: 'renamed: follow the rename',
};

/** The words of the status table that ask for something, and what each asks for. */
const STATUS_LEGEND: Record<string, string> = {
  incompatible: 'incompatible: adapt the uses, then re-pin',
  unavailable: 'not compared: make the producer reachable, or re-pin — never a pass',
  drifted: 'drifted: re-pin when convenient',
  renamed: 'renamed: follow the rename, then re-pin',
  removed: 'removed: gone from the producer\'s exports — adapt the use',
  unlocked: 'unlocked: used but not in the pin yet — re-pin',
};

/** The list table: alias, producer, source kind and relation, audience, pinned digest or the problem. */
function printListings(rows: ExternalListing[], stages: Record<string, string> = {}): void {
  if (!rows.length) {
    logger.info('This project declares no externals (.wai/project.yaml `externals`).');
    return;
  }
  for (const r of rows) {
    const kind = r.relation ? `${r.sourceKind} (${r.relation})` : r.sourceKind;
    const stage = ownGet(stages, r.alias) ?? r.lock?.stage;
    const source = stage !== undefined ? `${kind}, stage ${stage}` : kind;
    const tail = r.problem ? chalk.yellow(r.problem) : r.lock ? `pinned ${r.lock.digest.slice(0, 19)}…` : chalk.gray('not pinned');
    logger.info(`${chalk.cyan(r.alias)} → ${r.project}: ${source}, audience ${r.audience} — ${tail}`);
  }
}

/** What declaring answered, one line per fact: the declaration and pin, a dry run, an unreadable producer, or the refusal. */
function printAddition(addition: ExternalAddition, dryRun: boolean): void {
  if (addition.refusal) {
    logger.error(addition.refusal);
    return;
  }
  const declaration = JSON.stringify(addition.declaration ?? {});
  if (dryRun) {
    const read = addition.unreachable ? ` — ${addition.unreachable}` : ' — the producer was read and agrees';
    logger.info(`Dry run: would declare ${chalk.cyan(addition.alias)} → ${addition.project ?? addition.alias} as ${declaration}${read}. Nothing was written.`);
    return;
  }
  logger.success(`Declared ${chalk.cyan(addition.alias)} → ${addition.project ?? addition.alias} as ${declaration} in .wai/project.yaml.`);
  if (addition.pin) printPins([addition.pin]);
  if (addition.unreachable) logger.warn(`Declared but not pinned: ${addition.unreachable}.`);
}

/** What removing answered: what went, or the refusal. */
function printRemoval(removal: ExternalRemoval, dryRun: boolean): void {
  if (removal.refusal) {
    logger.error(removal.refusal);
    return;
  }
  const declaration = removal.wouldRemove?.declaration ?? removal.removed;
  const pin = removal.wouldRemove?.pin ?? removal.unpinned;
  const what = [declaration ? 'its declaration' : '', pin ? 'its pin (lock entry and snapshot)' : ''].filter(Boolean).join(' and ') || 'nothing more';
  if (dryRun) logger.info(`Dry run: would remove ${chalk.cyan(removal.alias)} — ${what}. Nothing was written.`);
  else logger.success(`Removed ${chalk.cyan(removal.alias)}: ${what}.`);
}

/** What changing `use` answered: the resulting list and what moved, or the refusal. */
function printUseChange(change: ExternalUseChange, dryRun: boolean): void {
  if (change.refusal) {
    logger.error(change.refusal);
    return;
  }
  const moved = [change.added.length ? `+ ${change.added.join(', ')}` : '', change.removed.length ? `- ${change.removed.join(', ')}` : ''].filter(Boolean).join('; ') || 'no change';
  const list = change.use.length ? change.use.join(', ') : '(none)';
  if (change.source) logger.info(`${chalk.cyan(change.alias)} location: ${change.source}${change.pin ? ` (pin ${change.pin})` : ''}`);
  else if (change.pin) logger.info(`${chalk.cyan(change.alias)} pin: ${change.pin}`);
  if (dryRun) logger.info(`Dry run: ${chalk.cyan(change.alias)}.use would be [${list}] (${moved}). Nothing was written.`);
  else if (change.written) logger.success(`${chalk.cyan(change.alias)}.use is now [${list}] (${moved}).`);
  else logger.info(`${chalk.cyan(change.alias)}.use is already [${list}] — nothing to change.`);
}

/** The consumers table: one line per family project that consumes this one. */
function printConsumers(rows: ExternalConsumer[], searched: boolean): void {
  if (!rows.length) logger.info(`No project ${searched ? 'of the family in reach, nor in the searched folders,' : 'of the family in reach'} consumes this project.`);
  for (const r of rows) {
    const broken = r.broken?.length ? chalk.red(` — still writes ${r.broken.map((n) => `${n} (no longer exported)`).join(', ')}`) : '';
    const where = r.found === 'search' ? ` ${chalk.gray(`[${r.directory}]`)}` : '';
    logger.info(`${chalk.cyan(r.project)} (${r.section}.${r.alias})${where}: ${r.names.length ? r.names.join(', ') : chalk.gray('declares it, uses no name yet')}${broken}`);
    // Method-granular: who calls what, the line a producer reads before it renames a method.
    const { calls, implements: implemented } = consumerMethodLabels(r);
    if (calls.length) logger.info(chalk.gray(`    calls: ${calls.join(', ')}`));
    if (implemented.length) logger.info(chalk.gray(`    implements: ${implemented.join(', ')}`));
  }
  logger.info(chalk.gray(searched
    ? 'The family in reach, and the project roots in the searched folders that declare this one by path or git. A consumer elsewhere (another machine, a hosted project) declares its dependency on its own side.'
    : 'Only the family read from the highest root in reach is listed: a sibling checkout or git consumer is found with `--search <dir>…` (the folder holding the checkouts); a hosted one declares its dependency on its own side.'));
}

/** The worst health over every external, as the exit code: 1 incompatible, 2 not compared, 0 otherwise. */
export function statusExitCode(statuses: ExternalStatus[]): number {
  const health = statuses.map(relationHealth);
  if (health.includes('incompatible')) return 1;
  if (health.includes('unavailable')) return 2;
  return 0;
}

/** The pin outcomes that left an alias unpinned (its previous pin stays). */
const PIN_FAILED: ReadonlySet<ExternalPin['outcome']> = new Set<ExternalPin['outcome']>(['unresolved', 'unreachable', 'refused']);

/** A --stage as a declaration reads it: trimmed; empty or `dev` names no stage. */
function stageNamed(stage: string | undefined): string | undefined {
  const trimmed = stage?.trim();
  return trimmed === undefined || trimmed === '' || trimmed === 'dev' ? undefined : trimmed;
}

/** cli_runner.runExternals — `wairon externals <action> [alias…]`. */
/** The stage each declared external names, dev read as none. */
function declaredStages(): Record<string, string> {
  const stages: Record<string, string> = {};
  for (const e of declaredExternals(loadProjectConfig() ?? {})) if (e.stage !== undefined) stages[e.alias] = e.stage;
  return stages;
}

/** Whether any declared external names a stage: only then is a producer's version resolved. */
function anyStaged(): boolean {
  return Object.keys(declaredStages()).length > 0;
}

/** The versions the staged externals hold now, resolved only when one is declared. */
function resolveVersions(): ProducerStageVersion[] {
  return anyStaged() ? stageProducerVersions() : [];
}

export async function runExternals(action: string, aliases: string[], options: ExternalsOptions = {}): Promise<void> {
  assertProjectInitialized();
  // Step 1: route on the action.
  switch (action) {
    case 'add': {
      // Step 2: the alias, then the source when given; the options fill the rest.
      const [alias, source] = aliases;
      if (alias === undefined) throw new WaironError('`wairon externals add` needs an alias: `wairon externals add <alias> [<source>]`, the source being `../sibling`, `hosted:<id>`, `<git url>` or `<git url>#<commit>`.');
      const addition = declareExternal({
        alias,
        ...(source !== undefined ? { source } : {}),
        ...(options.project !== undefined ? { project: options.project } : {}),
        ...(options.ref !== undefined ? { ref: options.ref } : {}),
        ...(options.stage !== undefined ? { stage: options.stage } : {}),
        ...(options.dir !== undefined ? { dir: options.dir } : {}),
        ...(options.use !== undefined ? { use: options.use } : {}),
        ...(options.description !== undefined ? { description: options.description } : {}),
        ...(options.pin === false ? { pin: false } : {}),
        ...(options.dryRun ? { dryRun: true } : {}),
      });
      // Steps 3-5: a staged external is left unpinned by the declaration; pin it from the version its stage holds.
      let staged: ProducerStageVersion | undefined;
      if (addition.written && addition.declaration?.stage !== undefined && addition.declaration.stage !== 'dev' && options.pin !== false) {
        staged = stageProducerVersions().find((v) => v.alias === alias);
        if (staged && !staged.problem) addition.pin = pinExternals([alias], [staged])[0] ?? null;
      }
      // Step 6: the answer; a refusal exits 1.
      if (options.json) printJson(addition);
      else {
        printAddition(addition, options.dryRun === true);
        if (staged) printVersions([staged]);
      }
      // A refusal exits 1; a declaration whose producer could not be read
      // pinned nothing, which a script must not read as done (exit 2).
      if (addition.refusal) process.exitCode = 1;
      else if ((addition.unreachable || staged?.problem) && options.pin !== false) process.exitCode = 2;
      return;
    }
    case 'pin': {
      // Steps 7-9: the stage versions first; an alias that could not be pinned keeps its previous pin, and the command exits 1.
      const versions = resolveVersions();
      const pins = pinExternals(aliases.length ? aliases : undefined, versions);
      if (options.json) printJson(pins);
      else {
        printPins(pins);
        printVersions(versions, aliases.length ? aliases : undefined);
      }
      if (pins.some((p) => PIN_FAILED.has(p.outcome))) process.exitCode = 1;
      return;
    }
    case 'status': {
      // Steps 10-12: the live gate — fetching git producers — exiting with the worst health, a staged external at the version its stage holds.
      const statuses = getExternalsStatus(resolveVersions());
      if (options.json) printJson(statuses);
      else printStatuses(statuses);
      const code = statusExitCode(statuses);
      if (code !== 0) process.exitCode = code;
      return;
    }
    case 'list': {
      // Steps 13-14.
      const rows = listExternals();
      if (options.json) printJson(rows);
      else printListings(rows, declaredStages());
      return;
    }
    case 'remove': {
      // Steps 15-16.
      const [alias] = aliases;
      if (alias === undefined) throw new WaironError('`wairon externals remove` needs an alias: `wairon externals remove <alias> [--dry-run]`.');
      const removal = removeExternal(alias, options.dryRun === true);
      if (options.json) printJson(removal);
      else printRemoval(removal, options.dryRun === true);
      if (removal.refusal) process.exitCode = 1;
      return;
    }
    case 'use': {
      // Step 17: the external changed field by field, as sdd_update_external changes it.
      const [alias] = aliases;
      if (alias === undefined) throw new WaironError('`wairon externals use` needs an alias: `wairon externals use <alias> --add a,b --remove c --source <location> --stage <stage> [--dry-run]`.');
      let change = updateExternalUse({
        alias,
        ...(options.add !== undefined ? { add: options.add } : {}),
        ...(options.remove !== undefined ? { remove: options.remove } : {}),
        ...(options.source !== undefined ? { source: options.source } : {}),
        ...(options.stage !== undefined ? { stage: options.stage } : {}),
        ...(options.dryRun ? { dryRun: true } : {}),
      });
      // Step 18: moved to a stage other than dev and written — this caller pins it (the stage read as the declaration reads it: trimmed, empty or dev = none).
      const stage = stageNamed(options.stage);
      let staged: ProducerStageVersion | undefined;
      let unpinned = false;
      if (change.written && stage !== undefined) {
        // Step 19: the version its producer holds at the new stage.
        staged = stageProducerVersions().find((v) => v.alias === alias) ?? { alias, stage, problem: `no version of stage ${stage} could be resolved` };
        // Step 20: pinned from that version; a version problem keeps the previous pin.
        if (!staged.problem) {
          const pin = pinExternals([alias], [staged])[0];
          unpinned = pin === undefined || PIN_FAILED.has(pin.outcome);
          change = { ...change, pin: `${pin?.outcome ?? 'unresolved'} at stage ${stage}${spellVersion(staged) ? ` ${spellVersion(staged)}` : ''}${pin?.detail ? ` — ${pin.detail}` : ''}` };
        } else {
          change = { ...change, pin: `not re-taken: ${staged.problem} (the previous pin stays)` };
        }
      }
      // Step 21: the answer; a refusal exits 1, a moved external that could not be pinned exits 2.
      if (options.json) printJson(change);
      else {
        printUseChange(change, options.dryRun === true);
        if (staged) printVersions([staged]);
      }
      if (change.refusal) process.exitCode = 1;
      else if (staged?.problem || unpinned) process.exitCode = 2;
      return;
    }
    case 'consumers': {
      // Steps 22-23.
      const rows = listConsumers(options.search);
      if (options.json) printJson(rows);
      else printConsumers(rows, (options.search ?? []).length > 0);
      return;
    }
    default:
      // Step 24.
      throw new UnknownExternalsActionError(action);
  }
}
