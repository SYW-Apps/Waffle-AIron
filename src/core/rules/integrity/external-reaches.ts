import { SddRule } from '../types.js';
import { externalSystemProblems, implementationReaches, isRuntimeSystem, nameKey } from '../../../models/index.js';

/**
 * external-reaches — every reach an implementation declares must resolve in the
 * catalogue of the implementation's own project: the entry id, the version it
 * names, and whether it names one when the entry lists some. Each catalogue
 * file that does not read is reported once on the project's L0, and a reached
 * entry that is the project's own code (a subsystem, a member or an external)
 * is not an external system.
 */

/** Edit distance between two short ids (single-row Levenshtein). */
function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[b.length];
}

/** The entry ids nearest the one written, at most three; the first three ids when none is near. */
function nearest(id: string, ids: readonly string[]): string[] {
  const wanted = id.toLowerCase();
  const near = ids
    .map((candidate) => ({ candidate, d: distance(wanted, candidate.toLowerCase()) }))
    .filter(({ candidate, d }) => d <= Math.max(2, Math.floor(wanted.length / 2)) || candidate.toLowerCase().includes(wanted) || (wanted !== '' && wanted.includes(candidate.toLowerCase())))
    .sort((x, y) => x.d - y.d || (x.candidate < y.candidate ? -1 : 1))
    .map(({ candidate }) => candidate);
  return (near.length > 0 ? near : [...ids]).slice(0, 3);
}

export const externalReachesRule: SddRule = {
  name: 'external-reaches',
  judges: 'design',
  description: "Every reach an implementation declares resolves in the catalogue of the implementation's own project (ctx.catalogueOf; a part reads its project's): its entry id names an entry there (EXTERNAL_SYSTEM_UNKNOWN, an error naming the catalogue folder, the nearest entry ids, and sdd_set_external_system to add the entry; an empty id or version counts as unknown); a version it names is one the entry lists (EXTERNAL_VERSION_UNKNOWN, an error naming the versions listed); and when the entry lists versions, the reach names one (EXTERNAL_VERSION_MISSING, a warning naming the versions listed, since which version the code reaches is part of the decision). Each catalogue file of a project that does not read is EXTERNAL_CATALOGUE_INVALID (an error on that project's L0, naming the file and what to write), once per project per file. A catalogue entry this project reaches whose id is, ignoring case and separators (nameKey), the id of one of the project's own subsystems, a member's alias or a declared external's alias is EXTERNAL_SYSTEM_IS_OWN_CODE (a warning on the implementation): an external system is something the design reaches but does not build, and the project's own code is a subsystem, a part or a project, reached by dependsOn or `alias::name`, never declared as reached. No finding when no implementation declares a reach and every catalogue reads.",
  codes: [
    { code: 'EXTERNAL_SYSTEM_UNKNOWN', defaultSeverity: 'error', summary: 'A reach names an external system the project\'s catalogue does not hold' },
    { code: 'EXTERNAL_VERSION_UNKNOWN', defaultSeverity: 'error', summary: 'A reach names a version its catalogue entry does not list' },
    { code: 'EXTERNAL_VERSION_MISSING', defaultSeverity: 'warning', summary: 'A reach names no version of an entry that lists versions' },
    { code: 'EXTERNAL_CATALOGUE_INVALID', defaultSeverity: 'error', summary: 'A catalogue file does not read as an external system entry' },
    { code: 'EXTERNAL_SYSTEM_IS_OWN_CODE', defaultSeverity: 'warning', summary: 'A reached catalogue entry names the project\'s own subsystem, member or external' },
  ],
  check(ctx) {
    // Steps 1-2: the catalogue files that did not read, once per file, on the
    // project's L0. A contained member's own L0 is judged by its own gate.
    const read = ctx.catalogueOf(ctx.system.name);
    // An entry that read but breaks the id or token grammar is reported like an unreadable file: its tokens would police nothing.
    const problems = [
      ...read.problems,
      ...read.entries.flatMap((entry) => externalSystemProblems(entry).map((message) => ({ file: `${read.folder === '' ? '' : read.folder + '/'}${entry.id}.yaml`, message }))),
    ];
    for (const problem of problems) {
      ctx.addIssue(
        'error',
        'EXTERNAL_CATALOGUE_INVALID',
        `The catalogue file "${problem.file}" is not an external system entry: ${problem.message}.`,
        ctx.system.name,
        false,
        undefined,
        { at: problem.file },
      );
    }
    // The own-code names of a project: its subsystem ids, member aliases and
    // external aliases, each by nameKey, naming which kind.
    const ownCodeCache = new Map<string, Map<string, string>>();
    const ownCodeOf = (project: string): Map<string, string> => {
      const cached = ownCodeCache.get(project);
      if (cached) return cached;
      const names = new Map<string, string>();
      const node = ctx.projectFamily?.nodes.find((n) => n.namespace === project);
      for (const sub of ctx.subsystems) {
        if (ctx.projectOf(sub.id) === project && !sub.id.includes('::')) names.set(nameKey(sub.id), `the project's own subsystem "${sub.id}"`);
      }
      for (const alias of node?.aliases.keys() ?? []) names.set(nameKey(alias), `the project's member or external "${alias}"`);
      // Step 4: the bound root's declared members too, a member the scan did not follow included.
      if (project === '') for (const member of ctx.declaredMembers ?? []) names.set(nameKey(member.alias), `the project's member "${member.alias}"`);
      for (const external of node?.externals ?? []) names.set(nameKey(external.alias), `the project's declared external "${external.alias}"`);
      ownCodeCache.set(project, names);
      return names;
    };
    // Steps 3-12: each implementation that declares reaches.
    for (const impl of ctx.implementations) {
      if (!impl.reaches?.length) continue;
      const comp = ctx.componentMap.get(ctx.interfaceMap.get(impl.contract)?.component ?? '');
      // A dangling contract is the hierarchy rule's.
      if (!comp) continue;
      const draft = ctx.isImplementationDraft(impl);
      const catalogue = ctx.catalogueOf(impl.id);
      const reaches = implementationReaches(impl);
      reaches.forEach((reach, index) => {
        const written = impl.reaches![index];
        const entry = reach.system === '' ? undefined : ctx.externalSystemOf(impl.id, reach.system);
        // An abstraction's runtime reaches are judged here like any
        // component's; its other reaches, and one the catalogue lacks, are
        // abstraction-shape's finding as behaviour.
        if (comp.abstract === true && !isRuntimeSystem(entry)) return;
        // Steps 6-7: no such entry.
        if (!entry) {
          const ids = catalogue.entries.map((e) => e.id);
          const where = catalogue.folder === '' ? "the project's catalogue" : `the catalogue "${catalogue.folder}"`;
          ctx.addIssue(
            'error',
            'EXTERNAL_SYSTEM_UNKNOWN',
            `Implementation "${impl.id}" reaches "${written}", but ${where} holds no entry "${reach.system}"${ids.length > 0 ? ` (nearest: ${nearest(reach.system, ids).join(', ')})` : ' (it holds no entries)'}. Add the entry with sdd_set_external_system, or correct the reach.`,
            impl.id,
            draft,
            undefined,
            { at: written },
          );
          return;
        }
        // Step 8: the project's own code is no external system.
        const own = ownCodeOf(ctx.projectOf(impl.id)).get(nameKey(entry.id));
        if (own) {
          ctx.addIssue(
            'warning',
            'EXTERNAL_SYSTEM_IS_OWN_CODE',
            `Implementation "${impl.id}" reaches "${written}", but the catalogue entry "${entry.id}" names ${own}. An external system is something the design reaches but does not build: the project's own code is reached by dependsOn or \`alias::name\`, never declared as reached.`,
            impl.id,
            draft,
            undefined,
            { at: written },
          );
        }
        const listed = (entry.versions ?? []).map((v) => v.id);
        // Steps 9-10: a version named must be one the entry lists.
        if (reach.version !== undefined) {
          if (reach.version === '' || !listed.includes(reach.version)) {
            ctx.addIssue(
              'error',
              'EXTERNAL_VERSION_UNKNOWN',
              `Implementation "${impl.id}" reaches "${written}", but the entry "${entry.id}" ${listed.length > 0 ? `lists the versions ${listed.join(', ')}` : 'lists no versions'}. Name one of them, or add the version to the entry.`,
              impl.id,
              draft,
              undefined,
              { at: written },
            );
          }
          return;
        }
        // Step 11: an entry that lists versions is reached at one of them.
        if (listed.length > 0) {
          ctx.addIssue(
            'warning',
            'EXTERNAL_VERSION_MISSING',
            `Implementation "${impl.id}" reaches "${entry.id}" without a version, and the entry lists ${listed.join(', ')}. Write the reach as "${entry.id}@<version>": which version the code reaches is part of the decision.`,
            impl.id,
            draft,
            undefined,
            { at: written },
          );
        }
      });
    }
  },
};
