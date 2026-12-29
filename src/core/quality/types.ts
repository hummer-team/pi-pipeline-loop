/**
 * @module core/quality/types
 * 267: shared domain types and constants for the quality gate.
 * Pure data shapes plus constants — no behaviour.
 */

/** Normalized 5-level severity vocabulary (scanner-independent). */
export type QualitySeverity = "blocker" | "high" | "medium" | "low" | "info";

/** Scanner report formats understood by the report parser. */
export type QualityReportFormat = "sarif" | "json";

/** Repair decision mode: automatic feedback or interactive user decision. */
export type QualityRepairMode = "auto" | "ask";

/**
 * Scan-scope mode: full project fetch or incremental (git-changed files only).
 */
export type QualityScanScope = "project" | "incremental";

/**
 * Declarative `quality` configuration block (10 configured fields plus the
 * derived `missingRequiredFields` admission marker). Stored under
 * `PipelineConfig.quality` after resolution.
 */
export interface QualityConfig {
  /** Master switch; a disabled block never runs the gate. */
  enabled: boolean;
  /** Scanner orchestration command (single string split on whitespace). */
  command: string;
  /** Path (relative to projectRoot) where the scanner writes the machine report. */
  reportPath: string;
  /** Pre-flight probe command (single string split on whitespace). */
  probe: string;
  /** Machine report format. */
  reportFormat: QualityReportFormat;
  /** Minimum normalized severity that blocks stage exit. */
  severityThreshold: QualitySeverity;
  /** Scan/probe subprocess timeout in milliseconds. */
  timeoutMs: number;
  /** Repair interaction mode. */
  repairMode: QualityRepairMode;
  /** Maximum issues rendered into the model feedback detail. */
  maxIssuesInPrompt: number;
  /** Issue fetch scope: "project" (all issues) or "incremental" (git-changed files). */
  scanScope: QualityScanScope;
  /**
   * Required fields absent from the raw block (command, reportPath, probe),
   * recorded regardless of `enabled`; only present when non-empty.
   */
  missingRequiredFields?: string[];
}

/** A single normalized issue from the machine report. */
export interface QualityIssue {
  /** 1-based index assigned after sorting (single source for TUI/report/prompt). */
  index: number;
  /** Normalized severity used for blocking decisions. */
  severity: QualitySeverity;
  /** Native severity label kept for display fidelity (e.g. BLOCKER / error). */
  rawLevel?: string;
  /** File path relative to the project root. */
  file: string;
  /** 1-based line number, 0 when unknown. */
  line: number;
  /** Rule identifier (e.g. sonar:S1234). */
  rule: string;
  /** Human-readable issue message. */
  message: string;
}

/** Normalized machine report. */
export interface QualityReport {
  issues: QualityIssue[];
  dashboardUrl?: string;
}

/**
 * Gate outcome. Exactly one of the five exits:
 * - pass: scan parsed and no issue reaches the threshold
 * - degraded: infrastructure failure (no failure item, no attempt budget)
 * - blocked: blocking issues produced a countable failure
 * - deferred: user deferred the decision (non-countable failure)
 * - skipped: gate does not apply to this config/stage
 */
export interface QualityGateOutcome {
  status: "pass" | "degraded" | "blocked" | "deferred" | "skipped";
  /** Machine reason for degraded/skipped outcomes. */
  reason?: string;
  /** Parsed report when one was produced. */
  report?: QualityReport;
  /** Issues at or above the configured threshold. */
  blocking?: QualityIssue[];
  /** Human-readable report path (when rendered). */
  reportPath?: string;
  /** Countable/non-countable failure descriptor for blocked/deferred. */
  failure?: {
    ruleType: "quality";
    detail: string;
    nonCountable?: boolean;
  };
}

/** UI channels the quality gate may use (TUI controls, notify and model wake). */
export interface QualityUi {
  /** TUI notification channel. */
  notify?: (msg: string) => void;
  /** Model-facing wake message channel (followUp delivery). */
  wake?: (text: string) => Promise<void> | void;
  /** TUI single-choice menu. */
  select?: (message: string, options: string[]) => Promise<string | undefined>;
  /** TUI confirmation dialog. */
  confirm?: (message: string, detail?: string) => Promise<boolean>;
  /** TUI text input dialog. */
  input?: (message: string, placeholder?: string) => Promise<string | undefined>;
  /** Interactive UI capability (from hasInteractiveUI). */
  hasInteractiveUi?: boolean;
}

/** Stages where the quality gate runs at stage exit. */
export const QUALITY_GATE_STAGES = ["develop", "fix"] as const;

/** Default values for the declarative config block. */
export const QUALITY_DEFAULTS = {
  enabled: false,
  reportFormat: "json",
  severityThreshold: "high",
  timeoutMs: 300000,
  repairMode: "auto",
  maxIssuesInPrompt: 20,
  scanScope: "project",
} as const;

/** Severity ranks for threshold comparison (higher = more severe). */
export const QUALITY_SEVERITY_RANK: Record<QualitySeverity, number> = {
  info: 0,
  low: 1,
  medium: 2,
  high: 3,
  blocker: 4,
};

/** Normalized severity names, ordered for validation/messages. */
export const QUALITY_SEVERITIES: readonly QualitySeverity[] = [
  "blocker",
  "high",
  "medium",
  "low",
  "info",
];
