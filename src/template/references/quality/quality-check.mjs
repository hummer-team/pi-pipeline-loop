#!/usr/bin/env node
/**
 * 267: project-side Sonar quality scan orchestration (Node >= 18, zero npm deps).
 *
 * Usage:
 *   SONAR_HOST_URL=... SONAR_TOKEN=... SONAR_PROJECT_KEY=... \
 *     node scripts/quality-check.mjs --report .pi/quality-report.json \
 *     [--scanner-cmd "npx @sonar/scan"]
 *
 * Flow: run scanner CLI -> read .scannerwork/report-task.txt ceTaskId ->
 * poll /api/ce/task until SUCCESS -> page /api/issues/search?resolved=false ->
 * write the normalized JSON report { dashboardUrl, issues } to --report.
 * Exit 0 on success (regardless of issue count); non-zero on infrastructure error.
 */

import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_SCANNER_CMD = "npx @sonar/scan";
const REPORT_TASK_RELATIVE = path.join(".scannerwork", "report-task.txt");
const CE_POLL_INTERVAL_MS = 2000;
const CE_MAX_WAIT_MS = 120000;
const ISSUES_PAGE_SIZE = 500;

/**
 * Normalize raw Sonar /api/issues/search issues into the plugin report shape.
 * Severity is passed through verbatim; `component` loses the `projectKey:`
 * prefix; `line` falls back to `textRange.startLine`, then 0.
 */
export function normalizeSonarIssues(rawIssues, projectKey) {
  const prefix = projectKey ? `${projectKey}:` : "";
  return (Array.isArray(rawIssues) ? rawIssues : [])
    .filter((raw) => raw !== null && typeof raw === "object")
    .map((raw) => {
      const component = typeof raw.component === "string" ? raw.component : "";
      const file = prefix && component.startsWith(prefix)
        ? component.slice(prefix.length)
        : component;
      let line = 0;
      if (typeof raw.line === "number" && Number.isFinite(raw.line)) {
        line = raw.line;
      } else if (
        raw.textRange
        && typeof raw.textRange === "object"
        && typeof raw.textRange.startLine === "number"
        && Number.isFinite(raw.textRange.startLine)
      ) {
        line = raw.textRange.startLine;
      }
      return {
        severity: typeof raw.severity === "string" ? raw.severity : "",
        file,
        line,
        rule: typeof raw.rule === "string" ? raw.rule : "",
        message: typeof raw.message === "string" ? raw.message : "",
      };
    });
}

/** Build the Sonar dashboard URL for the project. */
export function buildDashboardUrl(hostUrl, projectKey) {
  const base = String(hostUrl ?? "").replace(/\/+$/, "");
  return `${base}/dashboard?id=${encodeURIComponent(String(projectKey ?? ""))}`;
}

/** Aggregate paginated /api/issues/search pages and normalize their issues. */
export function aggregateSonarIssuePages(pages, projectKey) {
  const rawIssues = [];
  for (const page of Array.isArray(pages) ? pages : []) {
    if (page && Array.isArray(page.issues)) {
      rawIssues.push(...page.issues);
    }
  }
  return normalizeSonarIssues(rawIssues, projectKey);
}

/** Parse `key=value` lines from report-task.txt into an object. */
export function parseReportTaskProperties(content) {
  const props = {};
  for (const line of String(content ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    if (idx <= 0) continue;
    props[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
  }
  return props;
}

function parseCliArgs(argv) {
  let reportPath;
  let scannerCmd = DEFAULT_SCANNER_CMD;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--report") {
      reportPath = argv[i + 1];
      i += 1;
    } else if (arg === "--scanner-cmd") {
      scannerCmd = argv[i + 1];
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      throw new Error("Usage: quality-check.mjs --report <path> [--scanner-cmd \"<command>\"]");
    }
  }
  if (!reportPath) throw new Error("Missing required --report <path> argument");
  if (!scannerCmd || scannerCmd.trim() === "") {
    throw new Error("--scanner-cmd must be a non-empty command");
  }
  return { reportPath, scannerCmd };
}

function runScanner(scannerCmd, env, cwd) {
  const parts = scannerCmd.trim().split(/\s+/).filter(Boolean);
  const [cmd, ...args] = parts;
  const result = spawnSync(cmd, args, { stdio: "inherit", env, cwd });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Scanner exited with code ${result.status ?? "unknown"}`);
  }
}

async function readCeTaskId(cwd) {
  const reportTaskPath = path.join(cwd, REPORT_TASK_RELATIVE);
  let content;
  try {
    content = await readFile(reportTaskPath, "utf-8");
  } catch (err) {
    throw new Error(
      `Cannot read ${REPORT_TASK_RELATIVE}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const props = parseReportTaskProperties(content);
  if (!props.ceTaskId) {
    throw new Error(`Missing ceTaskId in ${REPORT_TASK_RELATIVE}`);
  }
  return props.ceTaskId;
}

async function fetchJson(url, token) {
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
  });
  if (!response.ok) {
    throw new Error(`Sonar API request failed (${response.status}) for ${url}`);
  }
  return response.json();
}

async function waitForCeTask(hostUrl, token, ceTaskId) {
  const deadline = Date.now() + CE_MAX_WAIT_MS;
  for (;;) {
    const data = await fetchJson(
      `${hostUrl}/api/ce/task?id=${encodeURIComponent(ceTaskId)}`,
      token,
    );
    const status = data && data.task && data.task.status;
    if (status === "SUCCESS") return;
    if (status === "FAILED" || status === "CANCELED") {
      throw new Error(`Sonar CE task ${ceTaskId} ended with status ${status}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`Sonar CE task ${ceTaskId} timed out after ${CE_MAX_WAIT_MS}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, CE_POLL_INTERVAL_MS));
  }
}

async function fetchAllIssuePages(hostUrl, token, projectKey) {
  const pages = [];
  let page = 1;
  let total = Number.POSITIVE_INFINITY;
  let collected = 0;
  while (collected < total) {
    const url =
      `${hostUrl}/api/issues/search?componentKeys=${encodeURIComponent(projectKey)}`
      + `&resolved=false&ps=${ISSUES_PAGE_SIZE}&p=${page}`;
    const data = await fetchJson(url, token);
    const issues = data && Array.isArray(data.issues) ? data.issues : [];
    pages.push(data);
    total = data && typeof data.total === "number" ? data.total : issues.length;
    collected += issues.length;
    if (issues.length === 0) break;
    page += 1;
  }
  return pages;
}

/**
 * Run the full scan pipeline and write the normalized report.
 * Throws on any infrastructure failure (missing config, scanner/CE/API errors).
 */
export async function runQualityCheck(
  argv = process.argv.slice(2),
  env = process.env,
  cwd = process.cwd(),
) {
  const { reportPath, scannerCmd } = parseCliArgs(argv);
  const hostUrl = env.SONAR_HOST_URL;
  const token = env.SONAR_TOKEN;
  const projectKey = env.SONAR_PROJECT_KEY;
  if (!hostUrl || !token || !projectKey) {
    throw new Error(
      "Missing required environment variables: SONAR_HOST_URL, SONAR_TOKEN, SONAR_PROJECT_KEY",
    );
  }
  const normalizedHost = hostUrl.replace(/\/+$/, "");

  runScanner(scannerCmd, env, cwd);
  const ceTaskId = await readCeTaskId(cwd);
  await waitForCeTask(normalizedHost, token, ceTaskId);
  const pages = await fetchAllIssuePages(normalizedHost, token, projectKey);
  const result = {
    dashboardUrl: buildDashboardUrl(normalizedHost, projectKey),
    issues: aggregateSonarIssuePages(pages, projectKey),
  };

  const absReportPath = path.resolve(cwd, reportPath);
  await mkdir(path.dirname(absReportPath), { recursive: true });
  await writeFile(absReportPath, JSON.stringify(result, null, 2), "utf-8");
  return result;
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runQualityCheck().catch((err) => {
    console.error(`[quality-check] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
