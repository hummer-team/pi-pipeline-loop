/**
 * @module resume/run-lookup
 * 233 Phase 0: read ONE run's on-disk shared meta by pipelineId (D6/D11).
 *
 * Reuses the bare shared-storage read (`readSharedPipelineMeta`) with NO
 * local-snapshot fallback and no staleness stripping — the caller needs
 * exactly what the disk says about the run it is about to resume.
 */

import type { PipelineConfig, SessionMeta } from "../../types";
import { resolveAuditDir } from "../../utils/work-dir";
import { readSharedPipelineMeta } from "../session-state";
import * as path from "node:path";

/** Why the run's meta could not be read back. */
export type RunMetaLookupFailure = "missing" | "read_failed" | "corrupt" | "foreign_pipeline";

/**
 * Read the disk meta of the run `pipelineId` points at. Returns
 * `{ meta }` on success, `{ reason }` otherwise (never throws).
 */
export function readRunMeta(
  config: PipelineConfig,
  pipelineId: string,
): { meta?: SessionMeta; reason?: RunMetaLookupFailure } {
  const baseDir = path.resolve(config.projectRoot, resolveAuditDir(config));
  const result = readSharedPipelineMeta(baseDir, pipelineId);
  if (result.error) return { reason: result.error };
  return { meta: result.meta };
}
