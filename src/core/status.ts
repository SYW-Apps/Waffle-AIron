// ---------------------------------------------------------------------------
// project_status — how complete the spec tree is, as a report anything can
// print: which subsystems exist, how far each has been specified, and what
// failed to parse.
//
// It lives in sdd_core rather than beside the command that shows it because it
// has two readers already. The MCP server was importing it out of
// ../commands/status.js — sdd_mcp reaching into an sdd_cli command file for a
// report that was never CLI-specific, which put one subsystem behind another
// for its own status tool. The terminal dashboard (`wairon status`) is the same
// renderer, handed the terminal's colours as `StatusDecor` roles: it used to be
// a second copy of this code, line for line, and the two drifted apart until
// only one of them carried the approval verdict. Both count from the specs the
// loader already holds rather than from the filesystem, so the report describes
// the tree as the rest of wairon sees it.
// ---------------------------------------------------------------------------

import * as path from 'path';
import { WAIRON_VERSION } from '../config/defaults.js';
import {
  graph,
  holdsDesign,
  listProjectRoots,
  loadSystemSpec,
  loadSubsystemSpecs,
  loadComponentSpecs,
  loadInterfaceSpecs,
  loadImplementationSpecs,
  loadTypeSpecs,
  loadGroupSpecs,
  groupChain,
  getLoaderIssues,
  scanAllSpecs,
  findOrphanedSpecFiles,
} from './specs.js';
import { implementationSourceFiles, statesCalls, type GroupSpec, type SubsystemSpec } from '../models/specs.js';
import { holdsOf } from '../models/specs.js';
import { pathExists, fromProjectRoot } from '../utils/fs.js';
import { readYamlFile } from '../utils/yaml.js';
import { describeApprovalParts, type ProjectApproval } from '../models/lock.js';

/**
 * The completeness report, and whether it could be produced at all. Two parts
 * rather than one string, for the same reason the approval verdict has two: a
 * caller decides what to DO from the fact, never by matching the prose. A
 * terminal exits non-zero on a tree it could not read; an MCP client shows the
 * text and carries on. Neither should have to recognise a sentence to tell
 * those apart — and for as long as this was one string, the terminal did not
 * try: `wairon status` answered 0 over a tree that would not parse.
 */
export interface StatusReport {
  /**
   * The report to show. On failure this is the explanation — each file that
   * would not parse and what was wrong with it, or that no system
   * specification exists — because a tree that will not load is exactly when
   * somebody is asking after its status.
   */
  text: string;
  /**
   * Whether the tree could be reported on at all: false for a normal report,
   * true when a spec file would not parse or there is no L0 system. A script
   * running `wairon status` over a broken tree must not read it as healthy.
   */
  failed: boolean;
  /**
   * The wairon release of the process that produced the report (WAIRON_VERSION).
   * Present on every report, failed ones included, so a reading can be dated
   * and a stale server told from a current one.
   */
  validatorVersion: string;
}

/**
 * How much of the tree a status report should cover. Both fields are optional
 * and both narrow rather than widen: absent means the whole project,
 * recursively.
 */
export interface StatusOptions {
  /** Report on one subsystem rather than the whole tree. Accepts a namespaced id. */
  subsystem?: string;
  /** How many member levels to follow: absent, all the way down; 0, the bound project alone; n, that many levels. */
  memberDepth?: number;
  /**
   * The approvals to print, computed by the validator at each project's own
   * root (validator_portal.familyApprovals) and handed in — core cannot compute
   * an approval identity itself. When given, each [Project] line carries its
   * member's own approval state, and the report ends with the root's own state
   * and what its build inputs owe. Absent: no approval states.
   */
  approvals?: ProjectApproval[];
}

/** One approval as a status tag: its state, and for a drifted one the parts that moved. */
function approvalTag(entry: ProjectApproval | undefined): string {
  if (!entry) return '';
  const words = APPROVAL_WORDS[entry.state];
  const moved = entry.state === 'drifted' && entry.partsMoved && entry.partsMoved.length > 0 ? `: ${describeApprovalParts(entry.partsMoved)} moved` : '';
  return ` [${words}${moved}]`;
}

/** A member's state in words, of its lock record as the root's own sentence is. */
const APPROVAL_WORDS: Record<ProjectApproval['state'], string> = { approved: 'approved', drifted: 'drifted', never: 'not locked yet' };

/**
 * The root's own state as the report's closing sentence. It speaks of the lock
 * record, which the state is read from: a design a person approved whose lock is
 * still to be taken is not locked yet, never "never approved".
 */
const OWN_APPROVAL_WORDS: Record<ProjectApproval['state'], string> = {
  approved: 'approved',
  drifted: 'drifted — its lock no longer covers this tree (`wairon lock` re-approves)',
  never: 'not locked yet (`wairon lock` approves and locks the design)',
};

/**
 * How a caller wants the report marked up, named by what each part MEANS
 * rather than by how it should look. Every role is optional and defaults to
 * leaving the text alone, so a caller that wants plain text passes nothing and
 * a caller that wants colour supplies its own.
 *
 * Naming roles instead of colours is what keeps this renderer ignorant of
 * terminals: it knows a line is a missing layer, not that missing is red —
 * which is what lets ONE renderer serve the terminal, the MCP client and a
 * test without any of them forking it. `wairon status` kept its own copy of
 * this rendering for exactly as long as it took the two to disagree about the
 * approval verdict.
 */
export interface StatusDecor {
  /**
   * The tree's own scaffolding — prefixes, indentation, and detail that should
   * recede, like a spec id beside an error or a note that no source path is set.
   */
  structure?(text: string): string;
  /** The one name the reader came for: the system's own. */
  emphasis?(text: string): string;
  /**
   * A layer's label, given which layer it is — `system`, `subsystem`,
   * `project` (a member), `component`, `interface` or `implementation` — so a caller may distinguish
   * them or not, as it chooses.
   */
  layer?(kind: string, text: string): string;
  /**
   * A completeness percentage, given the number, so a caller can grade it
   * however it grades things. This renderer never decides that 100 is good and
   * 40 is bad; it reports the number and who is reading decides what it means.
   */
  score?(pct: number, text: string): string;
  /** A status tag on something not yet complete. */
  draft?(text: string): string;
  /** A source file that exists where the spec says it should. */
  present?(text: string): string;
  /** A layer never written, or a source file a spec names that is not there. */
  missing?(text: string): string;
}

/** Every role filled in, so the renderer below never asks whether one is set. */
interface FilledDecor {
  structure(text: string): string;
  emphasis(text: string): string;
  layer(kind: string, text: string): string;
  score(pct: number, text: string): string;
  draft(text: string): string;
  present(text: string): string;
  missing(text: string): string;
}

/** The default for every role: leave the text exactly as it was. */
const asWritten = (text: string): string => text;

function fillDecor(decor?: StatusDecor): FilledDecor {
  return {
    structure: decor?.structure ?? asWritten,
    emphasis: decor?.emphasis ?? asWritten,
    layer: decor?.layer ?? ((_kind, text) => text),
    score: decor?.score ?? ((_pct, text) => text),
    draft: decor?.draft ?? asWritten,
    present: decor?.present ?? asWritten,
    missing: decor?.missing ?? asWritten,
  };
}

/** The folder `directory`, as a path relative to `from` with forward slashes (`../..`, `../ship`). */
function pathFrom(from: string, directory: string): string {
  const relative = path.relative(from, directory).replace(/\\/g, '/');
  return relative === '' ? '.' : relative.startsWith('.') ? relative : `./${relative}`;
}

/** How a member's storage reads in the report: contained, the path to its folder, git and its short commit, or hosted. */
function storageOf(storage: string, directory: string | undefined, commit: string | undefined, from?: string): string {
  if (storage === 'git') return `git ${commit ? commit.slice(0, 7) : ''}`.trim();
  if (storage === 'path') return directory ? pathFrom(from ?? fromProjectRoot('.'), directory) : 'sibling';
  if (storage === 'hosted') return 'hosted';
  return 'contained';
}

/** A part's pin of its parent, as its own lock records it: the excerpt's short digest, or never pinned. */
function parentPinState(parent: string): string {
  try {
    const lock = readYamlFile(fromProjectRoot('.wai', 'inputs.lock.yaml')) as { parent?: { project?: string; digest?: string } } | null;
    const entry = lock?.parent;
    if (entry?.project === parent && entry.digest) return `(pinned ${entry.digest.replace(/^sha256:/, '').slice(0, 12)}; \`wairon validate\` here judges this part against the pin)`;
  } catch { /* an unreadable lock reads as never pinned */ }
  return `(never pinned — validate from the parent, or pin it here with \`wairon externals pin\`)`;
}

export function getStatusReport(options: StatusOptions = {}, decor?: StatusDecor): StatusReport {
  return { ...buildStatusReport(options, decor), validatorVersion: WAIRON_VERSION };
}

function buildStatusReport(options: StatusOptions, decor?: StatusDecor): Omit<StatusReport, 'validatorVersion'> {
  const mark = fillDecor(decor);

  // Step 1: load the tree, following members as far as the options allow
  scanAllSpecs({ memberDepth: options.memberDepth });

  const system = loadSystemSpec();
  // Only a file that would not load fails the report: a loader WARNING (a key
  // the schema does not know) is validate's to report, not a reason to refuse.
  const loaderErrors = getLoaderIssues().filter((issue) => issue.severity === 'error');

  // Step 2/3: a tree that will not load is precisely when somebody asks after
  // its status, so name each failure rather than refusing to answer — and say
  // plainly that the report FAILED, because answering without that fact is how
  // a script came to read a tree that would not parse as a healthy one.
  if (loaderErrors.length > 0) {
    let errText = 'Failed to parse specification files:\n';
    // Each failure said once: a file read twice reports the same issue twice.
    const said = new Set<string>();
    for (const issue of loaderErrors) {
      const prefix = issue.specId ? mark.structure(`[${issue.specId}] `) : '';
      const line = `${prefix}[${issue.code}] ${issue.message}`;
      if (said.has(line)) continue;
      said.add(line);
      errText += `${line}\n`;
    }
    return { text: errText, failed: true };
  }

  // Stage 8: at a part's root, one line — what it is a part of, and its pin —
  // above its own subsystems; a part has no L0 of its own.
  const partOf = listProjectRoots()[0]?.config?.partOf;
  const partLine = partOf ? `${mark.layer('system', '● Part of:')} ${mark.emphasis(partOf.project)} ${parentPinState(partOf.project)}\n` : '';

  // Step 4/5: a missing L0 is a different state from a tree that failed to
  // parse, and reads differently to whoever is looking. The sentence stops
  // here: `wairon init` is advice only a terminal can give, and the MCP client
  // reading the same report cannot run it.
  if (!system && !partOf) {
    // Two different states, said apart: no project binds this folder at all
    // (an MCP server started where no .wai/ is), or a project whose design
    // has not been started. Naming a retired file name sent readers looking
    // for a system.yaml that never exists.
    if (!pathExists(fromProjectRoot('.wai/project.yaml'))) {
      return { text: `No wairon project binds this folder (no .wai/project.yaml at ${fromProjectRoot('.')}): there is no design to report.`, failed: true };
    }
    // Spec files left below a missing L0: a tree whose root is gone, said as
    // `validate` and `lock-check` say it — never "not started".
    const orphaned = findOrphanedSpecFiles();
    if (orphaned.length > 0) {
      const shown = orphaned.slice(0, 3).join(', ') + (orphaned.length > 3 ? `, … and ${orphaned.length - 3} more` : '');
      return {
        text: `The L0 System spec (.wai/specs/.index.yaml) is missing, but ${orphaned.length} spec file(s) remain below it (${shown}): `
          + 'the tree is not empty, its root is gone, so nothing below it can be judged. Restore it from version control '
          + '(`git checkout -- .wai/specs/.index.yaml`).',
        failed: true,
      };
    }
    return { text: 'This project has no L0 System spec yet (.wai/specs/.index.yaml): its design has not been started.', failed: true };
  }

  // Step 6: read the subsystems, components, interfaces and implementations
  let subsystems = loadSubsystemSpecs();
  let components = loadComponentSpecs();
  let interfaces = loadInterfaceSpecs();
  let implementations = loadImplementationSpecs();

  if (options.subsystem) {
    // A subsystem the tree does not hold is refused, naming the ones it does:
    // an empty dashboard for a typo would read like a subsystem with nothing in it.
    if (!subsystems.some(s => s.id === options.subsystem || s.id.startsWith(`${options.subsystem}::`))) {
      const known = subsystems.map(s => s.id);
      return { text: `No subsystem "${options.subsystem}" in this tree — ${known.length ? `it holds ${known.join(', ')}` : 'it holds none yet'}.`, failed: true };
    }
    subsystems = subsystems.filter(s => s.id === options.subsystem || s.id.startsWith(`${options.subsystem}::`));
    components = components.filter(c => c.subsystem === options.subsystem || c.subsystem.startsWith(`${options.subsystem}::`));
    interfaces = interfaces.filter(i => {
      const c = components.find(comp => comp.id === i.component);
      return c !== undefined;
    });
    implementations = implementations.filter(im => {
      const inf = interfaces.find(i => i.id === im.contract);
      return inf !== undefined;
    });
  }

  // The component scores the tree below is marked with, through the roles the
  // caller supplied — structure, layer, score, draft, present or missing. Roles
  // rather than colours, so this renderer never learns what a terminal is.
  let output = '';
  const componentScores = new Map<string, number>();
  // The project graph, read once: the scores below and the tree after them
  // judge a source file against the root of the project that owns its spec,
  // so the percentage and the line beside it can never disagree.
  const family = graph();
  const ownerOf = (key: string): string => family.owners.get(key) ?? '';
  /** A source file a spec names, read against the root of the project that owns the spec. */
  const sourceExists = (specId: string, file: string): boolean => {
    const owner = ownerOf(specId);
    const dir = owner === '' ? undefined : family.nodes.find((n) => n.namespace === owner)?.directory;
    return pathExists(dir ? path.resolve(dir, file) : fromProjectRoot(file));
  };

  for (const comp of components) {
    let score = 20;

    const intf = interfaces.find(i => i.component === comp.id);
    if (intf) {
      score += 30;
    }

    const impl = implementations.find(im => intf && im.contract === intf.id);
    if (impl) {
      score += 30;
      const sourceFiles = implementationSourceFiles(impl);
      if (sourceFiles.length > 0 && sourceFiles.every(f => sourceExists(impl.id, f))) {
        score += 20;
      }
    } else if (intf && comp.abstract === true) {
      // An abstraction needs no implementation of its own: its implementers
      // realize it, so it scores as implemented, its source files not counted.
      score += 50;
    }

    const isDraft =
      comp.status === 'draft' ||
      comp.status === 'design' ||
      (intf && (intf.status === 'draft' || intf.status === 'design')) ||
      (impl && (impl.status === 'draft' || impl.status === 'design'));

    if (isDraft) {
      score = Math.min(score, 50);
    }

    componentScores.set(comp.id, score);
  }

  const typeOwners = new Set(loadTypeSpecs().map((t) => t.subsystem).filter((id): id is string => typeof id === 'string'));
  // Step 11: the types counted per home (a subsystem, or the shared types) and per type group,
  // nested groups under their parent with the subtree's total. Shown when the tree has groups,
  // or holds no component at all (a tree of types alone shows what it holds instead of nothing).
  const ownTypes = loadTypeSpecs().filter((t) => !t.id.includes('::'));
  const allOwnGroups = loadGroupSpecs().filter((g) => !g.id.includes('::'));
  // Types are counted per type group; the groups of components and subsystems list those members below.
  const ownGroups = allOwnGroups.filter((g) => holdsOf(g) === 'types');
  const showTypeCounts = ownGroups.length > 0 || components.length === 0;
  /**
   * Members listed under their groups (step 15): the groups holding them as lines with their counts, nested groups
   * indented under their parent, each group's members beneath it, the members in no group on their own. A group is a
   * namespace and changes no score. `trailing` is true when something else follows this list at the same level.
   */
  const renderGroupedMembers = <T extends { id: string; group?: string }>(
    groups: GroupSpec[], members: T[], noun: string, indent: string, trailing: boolean,
    renderMember: (member: T, indent: string, last: boolean) => void,
  ): void => {
    const known = new Set(groups.map((g) => g.id));
    const grouped = (m: T): boolean => m.group !== undefined && known.has(m.group);
    const subtree = (g: GroupSpec): number => members.filter((m) => grouped(m) && groupChain(groups.find((x) => x.id === m.group)!, groups).includes(g.id)).length;
    const byId = (a: GroupSpec, b: GroupSpec): number => (a.id < b.id ? -1 : 1);
    const walk = (g: GroupSpec, ind: string, last: boolean): void => {
      const kids = groups.filter((c) => c.parent === g.id && subtree(c) > 0).sort(byId);
      const own = members.filter((m) => m.group === g.id);
      const total = subtree(g);
      const count = kids.length > 0 ? `${own.length} here, ${total} in all` : `${own.length}`;
      output += `${mark.structure(ind + (last ? '└── ' : '├── '))}${mark.layer('type', `[Group] ${g.id}`)} (${count} ${noun}${total === 1 ? '' : 's'})
`;
      const inner = ind + (last ? '    ' : '│   ');
      const items = [...kids.map((k) => (l: boolean) => walk(k, inner, l)), ...own.map((m) => (l: boolean) => renderMember(m, inner, l))];
      items.forEach((item, i) => item(i === items.length - 1));
    };
    const roots = groups.filter((g) => (g.parent === undefined || !known.has(g.parent)) && subtree(g) > 0).sort(byId);
    const items = [...roots.map((g) => (l: boolean) => walk(g, indent, l)), ...members.filter((m) => !grouped(m)).map((m) => (l: boolean) => renderMember(m, indent, l))];
    items.forEach((item, i) => item(i === items.length - 1 && !trailing));
  };
  /** The type-count lines of one home (a subsystem id, '' for the shared types), already indented; empty when it holds none or the counts are not shown. */
  const typeCountLines = (home: string, indent: string): string[] => {
    const types = ownTypes.filter((t) => (t.subsystem ?? '') === home);
    if (!showTypeCounts || types.length === 0) return [];
    const groups = ownGroups.filter((g) => (g.subsystem ?? '') === home);
    const known = new Set(groups.map((g) => g.id));
    const inSubtree = (g: string): number => types.filter((t) => t.group !== undefined && known.has(t.group) && groupChain(groups.find((x) => x.id === t.group)!, groups).includes(g)).length;
    const direct = (g: string): number => types.filter((t) => t.group === g).length;
    const ungrouped = types.filter((t) => t.group === undefined || !known.has(t.group)).length;
    const roots = groups.filter((g) => g.parent === undefined || !known.has(g.parent)).sort((a, b) => (a.id < b.id ? -1 : 1));
    const lines: string[] = [];
    const walk = (g: (typeof groups)[number], prefix: string, last: boolean): void => {
      const kids = groups.filter((c) => c.parent === g.id).sort((a, b) => (a.id < b.id ? -1 : 1));
      const total = inSubtree(g.id);
      const own = direct(g.id);
      const count = kids.length > 0 ? `${own} here, ${total} in all` : `${own}`;
      lines.push(`${mark.structure(prefix + (last ? '└── ' : '├── '))}${mark.layer('type', `[Group] ${g.id}`)} (${count} type${total === 1 ? '' : 's'})`);
      kids.forEach((c, i) => walk(c, prefix + (last ? '    ' : '│   '), i === kids.length - 1));
    };
    roots.forEach((g, i) => walk(g, indent + '    ', i === roots.length - 1 && ungrouped === 0));
    if (ungrouped > 0 && groups.length > 0) lines.push(`${mark.structure(indent + '    └── ')}(in no group) ${ungrouped} type${ungrouped === 1 ? '' : 's'}`);
    return [`${mark.structure(indent + '└── ')}${mark.layer('type', '[Types]')} ${types.length} type${types.length === 1 ? '' : 's'}${home === '' ? ' (shared)' : ''}`, ...lines];
  };
  const getSubsystemScore = (subId: string): number => {
    const sub = subsystems.find(s => s.id === subId);
    if (!sub) return 0;

    const subComps = components.filter(c => c.subsystem === subId);
    // A subsystem of types alone (a shared contracts library) is as far along as
    // its own status says, not 0%: it has no component to count.
    if (subComps.length === 0) {
      if (!typeOwners.has(subId)) return 0;
      return sub.status === 'complete' ? 100 : 50;
    }

    const totalScore = subComps.reduce((acc, c) => acc + (componentScores.get(c.id) ?? 0), 0);
    let avg = Math.round(totalScore / subComps.length);

    if (sub.status === 'draft' || sub.status === 'design') {
      avg = Math.min(avg, 50);
    }
    return avg;
  };

  const totalSubsystemsScore = subsystems.reduce((acc, s) => acc + getSubsystemScore(s.id), 0);
  const systemScore = subsystems.length > 0 ? Math.round(totalSubsystemsScore / subsystems.length) : 0;

  output += system
    ? `${mark.layer('system', '● System:')} ${mark.emphasis(system.name)} ${mark.score(systemScore, `(${systemScore}% Complete)`)}\n`
    : partLine;
  // Below 100% the reader is told what the number counts, so nobody guesses
  // at the missing part: a component with no code yet stops at 80%.
  if (system && systemScore < 100) {
    output += `${mark.structure('  Completeness per component: 20% its spec, +30% a contract, +30% an implementation, +20% once the source files it names exist.')}\n`;
  }
  // What the percentage does not say: how much of the design is binding. A
  // method that states its calls is binding; one that does not leaves every
  // route its component depends on open, and the gate shows those as open.
  let statedMethods = 0;
  let openMethods = 0;
  for (const impl of implementations) {
    for (const method of impl.methods) {
      if (statesCalls(method)) statedMethods++;
      else openMethods++;
    }
  }
  if (system && statedMethods + openMethods > 0) {
    output += `${mark.structure(`  Detail: ${statedMethods} method(s) state their calls (binding), ${openMethods} leave routes open (the design allows each collaborator their component depends on).`)}\n`;
  }

  // Step 7: the project graph — each member the tree reaches prints as a
  // project holding its own subsystems, never as a subsystem of its parent.
  /** Whether a project, or a member below it, holds a subsystem this report shows (narrowed reports only). */
  const holdsShown = (ns: string): boolean =>
    subsystems.some((s) => ownerOf(s.id) === ns)
    || family.nodes.some((n) => n.parent === ns && n.namespace !== ns && holdsShown(n.namespace));
  // Stage 8: each part's subsystems print among their project's own, marked
  // with the part's alias and storage (a git part's short commit).
  const partMark = new Map<string, string>();
  for (const node of family.nodes) {
    for (const part of node.parts) {
      for (const sub of part.subsystems) partMark.set(sub, ` [part ${part.alias} · ${storageOf(part.storage, part.directory, part.commit)}]`);
    }
  }

  // Step 8: each component's progress through the layers, per project.
  const renderSubsystem = (sub: SubsystemSpec, label: string, indent: string, isLastSub: boolean): void => {
    const subPrefix = isLastSub ? '└── ' : '├── ';
    const subIndent = indent + (isLastSub ? '    ' : '│   ');

    const subScore = getSubsystemScore(sub.id);
    const subStatusStr = sub.status !== 'complete' ? mark.draft(` [${sub.status}]`) : '';

    output += `${mark.structure(indent + subPrefix)}${mark.layer('subsystem', `[Subsystem] ${label}`)}${partMark.has(sub.id) ? mark.structure(partMark.get(sub.id)!) : ''}${subStatusStr} ${mark.score(subScore, `(${subScore}%)`)}\n`;

    const subComps = components.filter(c => c.subsystem === sub.id);
    const typeLines = typeCountLines(sub.id, subIndent);
    const renderComponent = (comp: (typeof subComps)[number], subIndent: string, isLastComp: boolean): void => {
      const compPrefix = isLastComp ? '└── ' : '├── ';
      const compIndent = isLastComp ? '    ' : '│   ';

      const compScore = componentScores.get(comp.id) ?? 0;
      const compStatusStr = comp.status !== 'complete' ? mark.draft(` [${comp.status}]`) : '';

      output += `${mark.structure(subIndent + compPrefix)}${mark.layer('component', `[Component: ${comp.componentType}] ${comp.id}`)}${compStatusStr} ${mark.score(compScore, `(${compScore}%)`)}\n`;

      const intf = interfaces.find(inf => inf.component === comp.id);
      const impl = implementations.find(im => intf && im.contract === intf.id);

      const intfPrefix = (intf && impl) ? '├── ' : '└── ';
      if (intf) {
        const intfStatusStr = intf.status !== 'complete' ? mark.draft(` [${intf.status}]`) : '';
        output += `${mark.structure(subIndent + compIndent + intfPrefix)}${mark.layer('interface', `Interface: ${intf.id}`)}${intfStatusStr} (${intf.methods.length} methods)\n`;
      } else {
        output += `${mark.structure(subIndent + compIndent + intfPrefix)}${mark.missing('Interface: Missing (-30%)')}\n`;
      }

      if (impl) {
        const implStatusStr = impl.status !== 'complete' ? mark.draft(` [${impl.status}]`) : '';
        const methodsWithOwnPath = impl.methods.filter(m => m.sourcePath);
        let pathStr: string;
        if (impl.sourcePath) {
          pathStr = sourceExists(impl.id, impl.sourcePath)
            ? mark.present(` -> ${impl.sourcePath}`)
            : mark.draft(` -> ${impl.sourcePath} (planned — not written yet)`);
        } else if (methodsWithOwnPath.length > 0) {
          pathStr = '';
        } else {
          pathStr = mark.structure(' (No source path)');
        }
        output += `${mark.structure(subIndent + compIndent + '└── ')}${mark.layer('implementation', `Implementation: ${impl.id}`)}${implStatusStr}${pathStr}\n`;

        const methodIndent = `${subIndent}${compIndent}    `;
        for (let k = 0; k < methodsWithOwnPath.length; k++) {
          const method = methodsWithOwnPath[k];
          const isLastMethod = k === methodsWithOwnPath.length - 1;
          const methodPrefix = isLastMethod ? '└── ' : '├── ';
          const methodPath = method.sourcePath as string;
          const methodLine = sourceExists(impl.id, methodPath)
            ? mark.present(`method ${method.name} -> ${methodPath}`)
            : mark.draft(`method ${method.name} -> ${methodPath} (planned — not written yet)`);
          output += `${mark.structure(methodIndent + methodPrefix)}${methodLine}\n`;
        }
      } else {
        output += comp.abstract === true
          ? `${mark.structure(subIndent + compIndent + '└── ')}${mark.structure('Implementation: none of its own — an abstraction, realized by its implementers')}\n`
          : `${mark.structure(subIndent + compIndent + '└── ')}${mark.missing('Implementation: Missing (-30%)')}\n`;
      }
    };
    const componentGroups = allOwnGroups.filter((g) => holdsOf(g) === 'components' && g.subsystem === sub.id);
    renderGroupedMembers(componentGroups, subComps, 'component', subIndent, typeLines.length > 0, renderComponent);
    for (const line of typeLines) output += `${line}\n`;
  };

  /** A project's own subsystems, then each member it declares as a `[Project]` holding its own. */
  const renderProject = (ns: string, indent: string): void => {
    const ownSubs = subsystems.filter((s) => ownerOf(s.id) === ns);
    // Every member prints; narrowed to one subsystem, only the members leading to it.
    const members = family.nodes.filter((n) => n.parent === ns && n.namespace !== ns && (!options.subsystem || holdsShown(n.namespace)));
    // Stage 8: a part that could not be read, and each referenced project member, print too.
    const node = family.nodes.find((n) => n.namespace === ns);
    const unread = options.subsystem ? [] : (node?.parts ?? []).filter((p) => p.availability === 'unavailable');
    const referenced = options.subsystem ? [] : (node?.externals ?? []).filter((e) => e.role === 'member');
    const extra = unread.length + referenced.length;
    // Step 15: the project's own subsystems list under their groups (the system's groups are the bound project's).
    const subsystemGroups = ns === '' ? allOwnGroups.filter((g) => holdsOf(g) === 'subsystems') : [];
    const knownSubGroups = new Set(subsystemGroups.map((g) => g.id));
    const subGroupRoots = subsystemGroups.filter((g) => (g.parent === undefined || !knownSubGroups.has(g.parent))
      && ownSubs.some((s) => s.group !== undefined && knownSubGroups.has(s.group) && groupChain(subsystemGroups.find((x) => x.id === s.group)!, subsystemGroups).includes(g.id)));
    const ownCount = subGroupRoots.length > 0 ? ownSubs.filter((s) => s.group === undefined || !knownSubGroups.has(s.group)).length + subGroupRoots.length : ownSubs.length;
    const total = ownCount + members.length + extra;
    const subLabel = (sub: SubsystemSpec): string =>
      // Under a member a subsystem is labelled by its local name: its key
      // stays honest (`billing::billing`), the display does not repeat it.
      ns !== '' && sub.id.startsWith(`${ns}::`) ? sub.id.slice(ns.length + 2) : sub.id;
    if (subGroupRoots.length > 0) {
      renderGroupedMembers(subsystemGroups, ownSubs, 'subsystem', indent, members.length + extra > 0, (sub, ind, last) => renderSubsystem(sub, subLabel(sub), ind, last));
    } else {
      ownSubs.forEach((sub, i) => renderSubsystem(sub, subLabel(sub), indent, i === total - 1));
    }
    members.forEach((member, j) => {
      const isLast = ownCount + j === total - 1;
      // A member in a `../` sibling checkout is composed like a contained one; its label says where it is stored.
      const top = family.nodes.find((n) => n.namespace === '')?.directory;
      const sibling = top !== undefined && path.relative(top, member.directory).startsWith('..') ? ` · ${storageOf('path', member.directory, undefined, top)}` : '';
      const label = `[Project] ${member.mountAlias ?? member.namespace} (${member.id ?? 'no id'})${sibling}`;
      // Step 9: the member's approval state and pin — read, never recomputed.
      const approval = approvalTag(options.approvals?.find((a) => a.key === member.namespace));
      output += `${mark.structure(indent + (isLast ? '└── ' : '├── '))}${mark.layer('project', label)}${approval}\n`;
      renderProject(member.namespace, indent + (isLast ? '    ' : '│   '));
    });
    const prefix = (k: number): string => mark.structure(indent + (ownCount + members.length + k === total - 1 ? '└── ' : '├── '));
    unread.forEach((part, k) => {
      output += `${prefix(k)}${mark.missing(`[Part] ${part.alias} (unavailable: ${part.reason ?? 'it cannot be read'})`)}\n`;
    });
    referenced.forEach((e, k) => {
      const key = ns === '' ? e.alias : `${ns}::${e.alias}`;
      const approval = approvalTag(options.approvals?.find((a) => a.key === key));
      output += `${prefix(unread.length + k)}${mark.layer('project', `[Project] ${e.alias} · ${storageOf(e.sourceKind, e.directory, e.commit, node?.directory)}`)}${e.problem ? mark.missing(` (unavailable: ${e.problem})`) : ''}${approval}\n`;
    });
  };
  renderProject('', '');
  // The shared types (no subsystem), counted beside the subsystems.
  for (const line of typeCountLines('', '')) output += `${line}\n`;
  // Step 9: members the graph declares but no project stands behind, and the
  // root's own state to close the report.
  // A part is no project of its own (stage 8): its state is this project's.
  const referencedKeys = new Set(family.nodes.flatMap((n) => n.externals.filter((e) => e.role === 'member').map((e) => (n.namespace === '' ? e.alias : `${n.namespace}::${e.alias}`))));
  for (const absent of (options.approvals ?? []).filter((a) => a.key !== '' && a.as !== 'part' && !referencedKeys.has(a.key) && !family.nodes.some((n) => n.namespace === a.key))) {
    output += `${mark.structure('    ')}${mark.missing(`[Project] ${absent.alias ?? absent.key} (no project on disk)`)}${approvalTag(absent)}\n`;
  }
  // A conformance dial turned off is code linkage outside the approval, so the
  // approval line below cannot show it: one line names every implementation
  // whose realization the gate does not check, before that sentence.
  const dialledOff = implementations.flatMap((impl) => {
    if (impl.conformance === 'off') return [`${impl.id} (every method)`];
    const off = impl.methods.filter((m) => m.conformance === 'off').map((m) => m.name);
    return off.length > 0 ? [`${impl.id} (${off.join(', ')})`] : [];
  });
  if (dialledOff.length > 0) {
    output += `${mark.layer('system', 'Conformance off:')} ${dialledOff.join(', ')} — realization not checked (method, parameters, async, narrated calls); the doctrine checks still run\n`;
  }

  // Always said, a lone project never approved included: `status` promises the
  // approval state, and leaving it out read as "nothing to say" rather than "never".
  const own = options.approvals?.find((a) => a.key === '');
  // A tree holding the L0 and nothing below it, never approved, has no design
  // to approve: said as `wairon lock` (which writes no record then) and
  // `lock-check` say it, never as an approval waiting to be taken.
  const nothingDesigned = own?.state === 'never' && !holdsDesign();
  if (own && nothingDesigned) {
    output += `${mark.layer('system', 'Approval:')} nothing approvable yet — the tree holds the L0 and nothing below it\n`;
  } else if (own) {
    const moved = own.state === 'drifted' && own.partsMoved && own.partsMoved.length > 0 ? ` (${describeApprovalParts(own.partsMoved)} moved)` : '';
    const ignored = own.partsIgnored !== undefined ? ` (notice: the record's parts are ignored — ${own.partsIgnored}; \`wairon lock\` rewrites them)` : '';
    output += `${mark.layer('system', 'Approval:')} this project is ${OWN_APPROVAL_WORDS[own.state]}${moved}${ignored}\n`;
    // What the build inputs owe beside the approval: one line per debt, never a change of the approval.
    for (const debt of own.inputs) output += `${mark.layer('system', 'Inputs:')} ${debt.sentence}\n`;
  }

  // Step 10: answer the report as text, not failed, so a terminal, an MCP
  // client and a test all read the same account rather than three renderings
  // that can drift apart.
  return { text: output, failed: false };
}
