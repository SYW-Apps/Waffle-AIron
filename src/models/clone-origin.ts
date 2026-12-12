import { z } from 'zod';

// ---------------------------------------------------------------------------
// cloned_from — where a cloned project came from, recorded once in its
// project.yaml by the clone (project_config_registry.recordClone). It documents
// the project, like a member's description, so it sits outside the approval:
// the approval identity never reads it.
// ---------------------------------------------------------------------------

/** cloned_from: the source project's id, the content state it was cloned from, and when. */
export interface ClonedFrom {
  /** The source project's effective id at the time of the clone. */
  project: string;
  /** The content state of the source tree the clone was exported from (the export's stateId). */
  stateId: string;
  /** When the clone was made (ISO 8601). */
  at: string;
}

/** The `clonedFrom` key of project.yaml, as the configuration schema reads it. */
export const ClonedFromSchema: z.ZodType<ClonedFrom> = z.object({
  project: z.string(),
  stateId: z.string(),
  at: z.string(),
});
