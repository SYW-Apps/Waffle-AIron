import { projectConfigRepository, projectConfigRepositoryAt } from '../config/project-config.js';
import { getProjectRoot, getRequestParentReach } from '../utils/fs.js';
import type { ProjectConfig, PracticeSelection } from '../models/project.js';
import { findChainingParent } from './specs.js';

// core_orchestrator.practiceSelection — realized in its own file: the family walk
// has logic of its own, and reaches spec_loader only through findChainingParent.

/**
 * icore_orchestrator.practiceSelection — the bound project's practice selection
 * with practices.family filled from the projects above it (each one's
 * practices.use, outermost first) when it is a member of a family. The walk
 * stays within the request's reach: a binding that denies parent reach walks
 * nothing, and the walk never climbs above the request's top root. Only the
 * composers of practice guidance read it; the owner's gate reads the
 * project's own file. Null when the project has no configuration.
 */
export function practiceSelection(): PracticeSelection | null {
  const own = projectConfigRepository.load();
  if (!own) return null;
  const selection: PracticeSelection = own.practices ?? {};
  const reach = getRequestParentReach();
  if (reach && !reach.parentReach) return selection;
  let inherited: string[] = [];
  let found = false;
  let root = getProjectRoot();
  for (let hops = 0; hops < 32; hops++) {
    const parent = findChainingParent(root, reach?.topRoot);
    if (!parent) break;
    found = true;
    let held: ProjectConfig | null = null;
    try {
      held = projectConfigRepositoryAt(parent.parentRoot).load();
    } catch {
      held = null; // a parent whose configuration cannot be read passes nothing down
    }
    inherited = [...(held?.practices?.use ?? []), ...inherited];
    root = parent.parentRoot;
  }
  return found ? { ...selection, family: inherited } : selection;
}
