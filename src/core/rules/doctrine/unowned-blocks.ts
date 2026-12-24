import { SddRule } from '../types.js';

/**
 * The data blocks that stand outside every pattern. A Store standing alone is
 * the default shape and raises nothing (UNOWNED_STORE is retired); a Query
 * with no Repository to read over may not. A standalone Registry is
 * registry-shape's question.
 */
export const unownedBlocksRule: SddRule = {
  name: 'unowned-blocks',
  judges: 'design',
  description:
    'Judges the data blocks no owner (a pattern, or a Supervisor keeping its supervision state) owns. A Store standing alone is the default shape for state with no lookup needs and raises nothing (UNOWNED_STORE, which once warned about it, is retired): a Repository earns its place only when Indexes, Queries or a backend Adapter are worth keeping private behind one facade. What must never happen is folding the state into a consuming component, where no spec, diagram or conformance check can see it again. A Query has no standalone form at all: it computes reads over its own Repository\'s Store. A Registry standing alone is registry-shape\'s question.',
  retiredCodes: ['UNOWNED_STORE'],
  codes: [
    { code: 'UNOWNED_QUERY', defaultSeverity: 'error', summary: 'Query not owned by a Repository — a Query computes reads over its own Repository\'s Store' },
  ],
  check(ctx) {
    // The tree's ONE ownership reading: which pattern privately owns each
    // member block, and therefore which blocks stand alone. A retired
    // component is never a Store or a Query, so no skip is needed.
    const ownership = ctx.ownershipIndex();

    for (const comp of ctx.components) {
      if (ownership.ownedMembers.has(comp.id)) continue;
      const isDraftCtx = ctx.isComponentDraft(comp.id);

      // A Query is a computed read over its own Repository's Store, so it has no
      // standalone form. A Query another pattern owns is that pattern's
      // containment finding, not this one.
      if (comp.componentType === 'Query') {
        ctx.addIssue(
          'error',
          'UNOWNED_QUERY',
          `Query "${comp.id}" is not owned by any pattern. A Query computes reads over its own Repository's Store — make it a member of the Repository whose Store it reads (owns: ["${comp.id}", …]).`,
          comp.id,
          isDraftCtx,
        );
      }
    }
  },
};
