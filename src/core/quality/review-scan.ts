/**
 * @module core/quality/review-scan
 * 268: review-entry quality scan. Runs once per review stage visit (memoized
 * by `meta.stageStartTime`), renders the findings section into the review
 * prompt, and persists the rendered text in `meta.qualityReviewScan` so later
 * injections in the same visit are byte-identical. The scan never blocks the
 * stage: blocking findings are consumed by the reviewer as CR issues.
 */

import type { ExecFn, PipelineConfig, SessionMeta } from "../../types";
import { docsDirsOf } from "../../docs-paths";
import { runQualityGate } from "./gate";
import { formatBlockingIssueList } from "./repair-prompt";
import type { QualityConfig, QualityGateOutcome } from "./types";

/** Section header rendered into the review prompt. */
export const QUALITY_SCAN_SECTION_HEADER = "## QUALITY SCAN FINDINGS (SONAR)";

type QualityReviewScanFact = NonNullable<SessionMeta["qualityReviewScan"]>;

/**
 * Render the review-prompt section for a gate outcome. The text is generated
 * once at scan time and persisted verbatim (DR-1-1).
 */
function renderScanSection(outcome: QualityGateOutcome, config: QualityConfig): string {
  const blocking = outcome.blocking ?? [];
  const totalCount = outcome.report?.issues.length ?? 0;
  const dashboardUrl = outcome.report?.dashboardUrl;
  const lines: string[] = [QUALITY_SCAN_SECTION_HEADER];

  if (outcome.status === "blocked") {
    const shownCount = Math.min(blocking.length, Math.max(0, config.maxIssuesInPrompt));
    lines.push(
      `Quality scan found ${blocking.length} blocking issue(s) (${totalCount} total) at or above the configured severity threshold.`,
    );
    lines.push(`Issues (showing ${shownCount} of ${blocking.length}):`);
    lines.push(formatBlockingIssueList(blocking, config.maxIssuesInPrompt));
    if (outcome.reportPath) lines.push(`Report: ${outcome.reportPath}`);
    if (dashboardUrl) lines.push(`Sonar: ${dashboardUrl}`);
    lines.push(
      "All above-threshold findings are blocking: record every one as a CR issue (blocker → Blocker / high → High) with Evidence pointing to the report entry and conclude FAIL.",
    );
    return lines.join("\n");
  }

  if (outcome.status === "pass") {
    lines.push(
      "Quality scan completed: no above-threshold findings. Review normally — no quality-derived CR issues are required.",
    );
    if (outcome.reportPath) lines.push(`Report: ${outcome.reportPath}`);
    if (dashboardUrl) lines.push(`Sonar: ${dashboardUrl}`);
    return lines.join("\n");
  }

  if (outcome.status === "skipped" && outcome.reason === "empty_diff") {
    lines.push("Quality scan skipped: no changed files since the pipeline baseline (empty diff).");
    lines.push("The conditional quality MUST clause does NOT apply; review as usual.");
    return lines.join("\n");
  }

  lines.push(
    `Quality scan unavailable (${outcome.status}: ${outcome.reason ?? "unknown reason"}).`,
  );
  lines.push("The conditional quality MUST clause does NOT apply; review as usual.");
  return lines.join("\n");
}

function toScanFact(
  outcome: QualityGateOutcome,
  stageStartTime: number,
  rendered: string,
): QualityReviewScanFact {
  const status = outcome.status === "blocked"
    ? "findings"
    : outcome.status === "pass"
      ? "clean"
      : outcome.status === "degraded"
        ? "degraded"
        : "skipped";
  const fact: QualityReviewScanFact = {
    stageStartTime,
    status,
    blockingCount: outcome.status === "blocked" ? outcome.blocking?.length ?? 0 : 0,
    totalCount: outcome.status === "blocked" || outcome.status === "pass"
      ? outcome.report?.issues.length ?? 0
      : 0,
    scannedAt: Date.now(),
    rendered,
  };
  if (outcome.reportPath) fact.reportPath = outcome.reportPath;
  return fact;
}

/**
 * Build the review-stage quality scan section.
 * - `null` outside review or when the quality block is disabled;
 * - memo hit for the same visit returns the persisted rendered text;
 * - a new visit runs the gate in forced auto mode (no ask menu, no merge into
 *   verification) and persists the rendered fact via `session.updateMeta`.
 */
export async function buildQualityScanContext(
  config: PipelineConfig,
  meta: SessionMeta,
  execFn?: ExecFn,
  session?: { updateMeta(patch: Partial<SessionMeta>): unknown },
): Promise<string | null> {
  if (meta.currentStage !== "review" || config.quality?.enabled !== true) {
    return null;
  }
  const fact = meta.qualityReviewScan;
  if (fact?.stageStartTime === meta.stageStartTime) {
    return fact.rendered;
  }

  const quality = config.quality;
  const outcome = await runQualityGate(
    { ...quality, repairMode: "auto" },
    {
      projectRoot: config.projectRoot,
      reviewDir: docsDirsOf(config).reviewDir,
      round: meta.reviewRound?.index ?? 1,
      meta,
      workDir: config.piWorkDir,
      trigger: "review-entry",
    },
    {
      ...(execFn ? { execFn } : {}),
      ...(session ? { session } : {}),
    },
  );

  const rendered = renderScanSection(outcome, quality);
  const next = toScanFact(outcome, meta.stageStartTime, rendered);
  meta.qualityReviewScan = next;
  if (session) {
    await Promise.resolve(session.updateMeta({ qualityReviewScan: next }));
  }
  return rendered;
}
