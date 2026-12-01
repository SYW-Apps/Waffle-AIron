import chalk from 'chalk';
import { logger } from '../utils/logger.js';
import { listRules as listActiveRules } from '../core/validation.js';
import type { SddRule, RuleCode } from '../core/rules/index.js';
import { loadProjectConfig, projectConfigExists, loadProjectExtensions } from '../core/index.js';

// ---------------------------------------------------------------------------
// rules command
//
// The conformance gate as a documented linter: list every rule in the
// registry, the issue codes it can emit, default severities, and any
// project-level overrides from rules.sddRuleSeverity.
// ---------------------------------------------------------------------------

/**
 * The active rule catalogue's code entries that declare recode transitions
 * (RuleCode.recodedFrom), built-ins and loaded pack rules alike: the only
 * pairs the doctor's allow relocation retargets.
 */
export function recodedCodes(): RuleCode[] {
  return listActiveRules().flatMap((rule) => rule.codes).filter((c) => (c.recodedFrom?.length ?? 0) > 0);
}

/** The lines printed under a code that declares a recode or an unjudged-by list. */
function codeNotes(c: RuleCode): string[] {
  const notes = (c.recodedFrom ?? []).map((r) => `recoded from ${r.code} (since ${r.since})`);
  if (c.unjudgedBy?.length) notes.push(`unjudged where ${c.unjudgedBy.join(', ')} fires`);
  return notes;
}

export function listRules(): void {
  let overrides: Record<string, 'error' | 'warning' | 'notice' | 'off'> = {};
  if (projectConfigExists()) {
    try {
      overrides = loadProjectConfig()?.rules.sddRuleSeverity ?? {};
    } catch {
      // unreadable config — show defaults only
    }
  }

  const sevLabel = (sev: 'error' | 'warning' | 'notice' | 'off'): string => {
    if (sev === 'error') return chalk.red('error  ');
    if (sev === 'warning') return chalk.yellow('warning');
    if (sev === 'notice') return chalk.blue('notice ');
    return chalk.gray('off    ');
  };

  // Get the active rule set through the validator's published surface (built-ins
  // plus registered pack rules), and split it back out for display by matching
  // pack-rule names from the loaded extensions.
  const ext = loadProjectExtensions();
  const packRuleNames = new Set(ext.rules.map((r) => r.name));
  const active = listActiveRules();
  const builtin = active.filter((r) => !packRuleNames.has(r.name));
  const packRules = active.filter((r) => packRuleNames.has(r.name));
  const groups: { rules: SddRule[]; tag?: string }[] = [
    { rules: builtin },
    ...(packRules.length ? [{ rules: packRules, tag: `pack: ${ext.packNames.join(', ')}` }] : []),
  ];

  console.log(chalk.bold(`\nSDD conformance rules (${active.length})\n`));
  for (const group of groups) {
    for (const rule of group.rules) {
      console.log(chalk.bold.cyan(`■ ${rule.name}`) + (group.tag ? chalk.magenta(`  [${group.tag}]`) : ''));
      console.log(`  ${chalk.dim(rule.description)}`);
      for (const c of rule.codes) {
        const effective = overrides[c.code] ?? c.defaultSeverity;
        const overridden = overrides[c.code] && overrides[c.code] !== c.defaultSeverity;
        console.log(
          `    ${sevLabel(effective)} ${c.code}${overridden ? chalk.magenta(` (override; default ${c.defaultSeverity})`) : ''}`,
        );
        console.log(`            ${chalk.dim(c.summary)}`);
        for (const note of codeNotes(c)) console.log(`            ${chalk.dim(note)}`);
      }
      console.log('');
    }
  }
  for (const err of ext.errors) {
    logger.error(err);
  }
  logger.info('Override severities per project via rules.sddRuleSeverity in .wai/project.yaml (error | warning | notice | off). A notice is reported but never fails the gate, --ci included.');
  if (ext.packNames.length) {
    logger.info(`Extension packs loaded: ${ext.packNames.join(', ')} (.wai/project.yaml → extensions.packs).`);
  }
}
