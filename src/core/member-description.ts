import { projectConfigRepository } from '../config/project-config.js';
import { declaredMembers } from '../models/project.js';
import { WaironError } from '../utils/errors.js';
import { invalidateSpecCache } from './specs.js';

/**
 * member_description_change — what setting one member's description did, or would do. A member's
 * description documents the family for people and agents; it is outside every approval, so the
 * change never asks for a re-lock.
 */
export interface MemberDescriptionChange {
  /** The member's alias. */
  alias: string;
  /** Its description before the change; none when it had none. */
  before?: string;
  /** Its description after the change; none when the change cleared it. */
  after?: string;
  /** Whether project.yaml was written: false for a dry run and for a description equal to the stored one. */
  written: boolean;
}

/**
 * core_orchestrator.describeMember — set, or with an empty text clear, the description of one
 * member the bound project declares, keeping every other part of its entry. The text is stored
 * exactly as given and refused, writing nothing, when it would not read back byte for byte.
 */
export function describeMember(alias: string, description: string, dryRun?: boolean): MemberDescriptionChange {
  // Step 1: the configuration, for the member's entry and its stored description.
  const config = projectConfigRepository.load() ?? {};
  const members = declaredMembers(config);
  // Steps 2-3: an alias `members` does not declare is refused.
  const member = members.find((m) => m.alias === alias);
  if (!member) {
    const declared = members.map((m) => m.alias);
    throw new WaironError(
      `Refusing to describe "${alias}": \`members\` declares no such alias`
      + `${declared.length > 0 ? ` (it declares ${declared.join(', ')})` : ' (it declares none)'}. Nothing was written.`,
    );
  }
  // Step 4: before and after. The configuration writer proves the edited file reads back as the
  // document before it replaces it, so a text that would not survive is refused there, nothing written.
  const before = member.description !== undefined && member.description !== '' ? member.description : undefined;
  const after = description === '' ? undefined : description;
  // Steps 5-6: write only when owed.
  const written = !dryRun && after !== before && projectConfigRepository.updateMember(alias, { description });
  if (written) invalidateSpecCache();
  // Step 7.
  return { alias, ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}), written };
}
