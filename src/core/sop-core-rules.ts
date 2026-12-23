/**
 * @module sop-core-rules
 * 261 W2: stage-scoped SOP core rules inlined into the system prompt.
 *
 * Single source of truth: the sections are extracted VERBATIM at runtime from
 * the deployed reference documents (`{piWorkDir}/references/sop.md` and
 * `review-loop-contract.md`), never re-written or duplicated here. The full
 * documents remain authoritative and progressively disclosed by path.
 *
 * Degradations are fail-visible (fail-open): an unreadable source skips the
 * whole inline section with a throttled error audit + notify; a missing
 * heading anchor skips that section with a warn audit while the rest render.
 */

import fs from "node:fs/promises";
import path from "node:path";
import type { PipelineConfig, PipelineStage, SessionMeta } from "../types";
import { AUDIT_THROTTLE_WINDOW_MS } from "../constants";
import { resolvePiWorkDir } from "../utils/work-dir";
import { safeWriteAuditLog } from "../utils/auditLog";
import { shouldEmitWithinWindow } from "../utils/audit-throttle";

/** Reference document file names under `{piWorkDir}/references/`. */
type SopSourceFile = "sop.md" | "review-loop-contract.md";

/** Heading anchor IDs (D2 mapping table). */
export type SopAnchorId =
  | "S2"
  | "S5"
  | "S6"
  | "C2"
  | "C3"
  | "C4"
  | "C5.1"
  | "C5.2"
  | "C6"
  | "C7"
  | "C8"
  | "C9";

interface SopAnchorDef {
  file: SopSourceFile;
  heading: string;
}

/** Anchor ID → deployed source file + verbatim heading line. */
export const SOP_ANCHORS: Record<SopAnchorId, SopAnchorDef> = {
  S2: { file: "sop.md", heading: "## Verification Budget (test flow)" },
  S5: { file: "sop.md", heading: "# Pillar 3 — Model Attention Points" },
  S6: { file: "sop.md", heading: "## PIPELINE AUTOMATION RULES" },
  C2: { file: "review-loop-contract.md", heading: "## 2. Issue Schema" },
  C3: { file: "review-loop-contract.md", heading: "## 3. Verdict Gate" },
  C4: { file: "review-loop-contract.md", heading: "## 4. Issue Ledger" },
  "C5.1": { file: "review-loop-contract.md", heading: "### 5.1 Code-fix dispositions (three values)" },
  "C5.2": { file: "review-loop-contract.md", heading: "### 5.2 Plan-revision dispositions (five values)" },
  C6: { file: "review-loop-contract.md", heading: "## 6. Convergence Gates" },
  C7: { file: "review-loop-contract.md", heading: "## 7. Dispatch Ownership" },
  C8: { file: "review-loop-contract.md", heading: "## 8. Artifacts" },
  C9: { file: "review-loop-contract.md", heading: "## 9. Plan Contract" },
};

/**
 * Stage → anchor allowlist (D2). Minimal high-signal set; `awaiting_human`
 * and `completed` have no executor work and are intentionally absent.
 */
export const STAGE_SOP_CORE_MAP: Partial<Record<PipelineStage, readonly SopAnchorId[]>> = {
  clarify: ["S5", "C7"],
  plan: ["S5", "S2", "C7", "C9"],
  "design-review": ["S5", "C2", "C3", "C4", "C5.2", "C6", "C7", "C8"],
  develop: ["S5", "S2", "S6", "C7"],
  review: ["S5", "S2", "C2", "C3", "C4", "C5.1", "C6", "C7", "C8"],
  fix: ["S5", "S2", "C2", "C4", "C5.1", "C7", "S6"],
};

/**
 * Extracts a Markdown section verbatim: from the heading line matching
 * `headingAnchor` (trimmed, exact) through the line before the next heading of
 * the same or higher level. Sub-sections are included. CRLF is normalized to
 * LF; trailing blank lines are dropped.
 *
 * @returns The verbatim section, or null when the anchor heading is absent
 */
export function extractMarkdownSection(text: string, headingAnchor: string): string | null {
  const lines = text.split(/\r?\n/);
  const anchor = headingAnchor.trim();
  const start = lines.findIndex((line) => line.trimEnd().trim() === anchor);
  if (start < 0) return null;

  const startMatch = lines[start].match(/^(#{1,6})\s/);
  const level = startMatch ? startMatch[1].length : 6;

  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i].match(/^(#{1,6})\s/);
    if (m && m[1].length <= level) {
      end = i;
      break;
    }
  }

  const sectionLines = lines.slice(start, end);
  while (sectionLines.length > 0 && sectionLines[sectionLines.length - 1].trim() === "") {
    sectionLines.pop();
  }
  return sectionLines.join("\n");
}

/**
 * Builds the `# SOP CORE RULES ({STAGE})` suffix section.
 *
 * Gating: `config.sopCoreInline === false` → null (byte-identical prompt).
 * Unmapped stages (`awaiting_human` / `completed`) → null.
 *
 * Fail-open: when either source document cannot be read the whole section is
 * skipped (throttled error audit + notify); when an individual anchor is
 * missing it is skipped with a warn audit and the remaining anchors render.
 */
export async function buildSopCoreSection(
  config: PipelineConfig,
  meta: SessionMeta,
  notify?: (msg: string) => void,
): Promise<string | null> {
  if (config.sopCoreInline === false) return null;
  const stage = meta.currentStage;
  const anchorIds = STAGE_SOP_CORE_MAP[stage];
  if (!anchorIds || anchorIds.length === 0) return null;

  const piWorkDir = resolvePiWorkDir(config);
  const refsDir = path.join(config.projectRoot, piWorkDir, "references");

  // Read each needed source once. Any source failure skips the whole section
  // (fail-open — the base prompt still renders).
  const sourceTexts = new Map<SopSourceFile, string>();
  for (const anchorId of anchorIds) {
    const def = SOP_ANCHORS[anchorId];
    if (sourceTexts.has(def.file)) continue;
    const sourcePath = path.join(refsDir, def.file);
    try {
      sourceTexts.set(def.file, await fs.readFile(sourcePath, "utf-8"));
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      if (shouldEmitWithinWindow(`sop_core_source_unavailable:${def.file}`, AUDIT_THROTTLE_WINDOW_MS)) {
        await safeWriteAuditLog(
          "sop_core_source_unavailable",
          {
            stage,
            pipelineId: meta.pipelineId,
            source: def.file,
            path: sourcePath,
            error,
          },
          "error",
        );
        if (notify) {
          try {
            notify(
              `SOP core rules skipped for stage '${stage}': cannot read ${sourcePath} (${error}). ` +
                `Full SOP/contract documents remain authoritative; restore the deployed references or run /pipeline-init.`,
            );
          } catch {
            // Fail-open: notification failure must never block injection
          }
        }
      }
      return null;
    }
  }

  const sections: string[] = [];
  for (const anchorId of anchorIds) {
    const def = SOP_ANCHORS[anchorId];
    const sourceText = sourceTexts.get(def.file) ?? "";
    const section = extractMarkdownSection(sourceText, def.heading);
    if (section === null) {
      await safeWriteAuditLog(
        "sop_core_section_missing",
        {
          stage,
          pipelineId: meta.pipelineId,
          anchor: def.heading,
          source: def.file,
        },
        "warn",
      );
      continue;
    }
    sections.push(section);
  }

  if (sections.length === 0) return null;

  const sourceLine =
    `<!-- Derived verbatim from ${piWorkDir}/references/sop.md and ` +
    `${piWorkDir}/references/review-loop-contract.md (single source). ` +
    `The full documents remain authoritative at those paths. -->`;
  return [
    `# SOP CORE RULES (${stage.toUpperCase()})`,
    sourceLine,
    "",
    sections.join("\n\n"),
  ].join("\n");
}
