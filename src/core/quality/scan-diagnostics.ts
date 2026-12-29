/**
 * @module core/quality/scan-diagnostics
 * 269: fixed failure classification, English Step-N guidance and script path
 * resolution for quality scan degradation (pure functions, no scanner calls).
 */

import * as path from "node:path";
import { hasShellOperator } from "../verifiers/command-verifier";
import { splitCommandLine } from "./config";

/** Closed set of scan failure classes mapped to fixed guidance. */
export type ScanFailureClass =
  | "script_missing"
  | "env_missing"
  | "properties_missing"
  | "auth_401"
  | "sonarcloud_organization"
  | "jgit_missing_blob"
  | "unknown";

/** Inputs used to classify one scan failure. */
export interface ScanFailureInput {
  reason: string;
  stderrTail?: string;
}

/** Context rendered into the guidance text. */
export interface ScanGuidanceContext {
  command: string;
  reportPath: string;
  stderrTail?: string;
  auditLogPath?: string;
}

/**
 * Map failure evidence to one fixed class. Order is significant: the most
 * specific signatures (JGit blob corruption) win over generic text matches.
 */
export function classifyScanFailure(input: ScanFailureInput): ScanFailureClass {
  const text = `${input.reason}\n${input.stderrTail ?? ""}`.toLowerCase();
  if (/missingobjectexception|missing blob/i.test(text)) return "jgit_missing_blob";
  if (
    text.includes("scan script missing")
    || text.includes("no such file or directory")
    || text.includes("cannot find module")
    || text.includes("module_not_found")
  ) {
    return "script_missing";
  }
  if (text.includes("sonar-project.properties")) return "properties_missing";
  if (
    text.includes("sonar_token")
    || text.includes("sonar_host_url")
    || text.includes("sonar_project_key")
    || text.includes("environment variable")
  ) {
    return "env_missing";
  }
  if (/\b401\b/.test(text) || text.includes("unauthorized") || text.includes("invalid token")) {
    return "auth_401";
  }
  if (text.includes("sonarcloud") || text.includes("organization")) return "sonarcloud_organization";
  return "unknown";
}

/**
 * Render the fixed English "Step 1. … Step 2. …" guidance for a failure class.
 * Wording is a constant table; Sonar domain details stay out of the gate body.
 */
export function buildScanGuidance(cls: ScanFailureClass, ctx: ScanGuidanceContext): string {
  switch (cls) {
    case "script_missing":
      return [
        `Step 1. Verify the scan script referenced by quality.command exists ("${ctx.command}").`,
        "Step 2. Run /pipeline-init to materialize .pi/references/quality/quality-check.mjs.",
        "Step 3. Re-run the quality scan.",
      ].join(" ");
    case "env_missing":
      return [
        "Step 1. Generate a SonarQube token with scan permissions.",
        "Step 2. Export SONAR_HOST_URL, SONAR_TOKEN and SONAR_PROJECT_KEY in the shell that starts pi.",
        "Step 3. Restart pi and re-run the quality scan.",
      ].join(" ");
    case "properties_missing":
      return [
        "Step 1. Create sonar-project.properties in the project root with sonar.projectKey, sonar.host.url, sonar.sources and sonar.java.binaries.",
        "Step 2. Re-run the quality scan.",
      ].join(" ");
    case "auth_401":
      return [
        "Step 1. Regenerate a SonarQube token with scan permissions and verify its project access.",
        "Step 2. Update SONAR_TOKEN in the shell that starts pi, then restart pi.",
        "Step 3. Re-run the quality scan.",
      ].join(" ");
    case "sonarcloud_organization":
      return [
        "Step 1. Check that SONAR_HOST_URL points to your SonarQube server rather than SonarCloud.",
        "Step 2. If SonarCloud is intended, set sonar.organization in sonar-project.properties.",
        "Step 3. Re-run the quality scan.",
      ].join(" ");
    case "jgit_missing_blob":
      return [
        "Step 1. Set sonar.scm.use.blame.algorithm=GIT_NATIVE_BLAME in sonar-project.properties.",
        "Step 2. If the error recurs, run git config core.multiPackIndex false.",
        "Step 3. Re-run the quality scan.",
      ].join(" ");
    case "unknown": {
      const auditPath = ctx.auditLogPath ?? "the pi audit log (event quality_scanner_degraded)";
      const stderrNote = ctx.stderrTail ? ` Scanner stderr tail: ${ctx.stderrTail}` : "";
      return [
        `Step 1. Inspect the scanner output for command "${ctx.command}".${stderrNote}`,
        `Step 2. Review the audit log at ${auditPath} (event quality_scanner_degraded).`,
        `Step 3. Fix the scanner environment or command and re-run the quality scan (report path: ${ctx.reportPath}).`,
      ].join(" ");
    }
  }
}

/**
 * Build the English Step-N guidance shown when `/pipeline-code-scan` is
 * refused by the admission preflight (missing quality block or fields).
 */
export function buildAdmissionGuidance(
  quality: { missingRequiredFields?: string[] } | undefined,
): string {
  if (!quality) {
    return [
      "Step 1. Add a quality block to pipeline_loop.json (copy the template quality section with command, probe and reportPath).",
      "Step 2. Re-run /pipeline-code-scan.",
    ].join(" ");
  }
  const missing = quality.missingRequiredFields ?? [];
  return [
    `Step 1. Fill the missing quality field(s) in pipeline_loop.json: ${missing.join(", ") || "command, reportPath, probe"}.`,
    "Step 2. Re-run /pipeline-code-scan.",
  ].join(" ");
}

/**
 * Resolve the project-relative script path from `node <relative .mjs/.js>`.
 * Other command shapes return `undefined` (no generic guessing).
 */
export function resolveScriptPath(command: string): string | undefined {
  if (hasShellOperator(command)) return undefined;
  const { cmd, args } = splitCommandLine(command);
  if (cmd !== "node") return undefined;
  const script = args[0];
  if (!script) return undefined;
  if (path.isAbsolute(script)) return undefined;
  if (!/\.(?:mjs|js)$/i.test(script)) return undefined;
  return script;
}
