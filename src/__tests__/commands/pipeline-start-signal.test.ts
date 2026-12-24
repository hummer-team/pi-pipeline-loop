/**
 * 263 Phase 1: tests for the clarify menu signal input module
 * (`src/commands/pipeline-start-signal.ts`).
 *
 * Coverage per plan:
 * - `normalizeMenuSignal` acceptance matrix (full signal grammar + `N Answer`
 *   alias normalization + trailing prose passthrough);
 * - rejection matrix (`0` / `0 答` / `0 Answer` / non-signals);
 * - alias boundaries (word boundary `2 Answers`, no-space `2Answer`,
 *   trailing-punctuation `2 Answer.` — DR-1-3 option 1: accepted verbatim,
 *   mirroring the CLI leading-token admission);
 * - dialog loop branches: empty → default derivation, Esc (undefined) →
 *   cancel, invalid-then-valid retry, missing input fn → unavailable
 *   degradation, throwing input dialog → unavailable degradation (DR-1-2);
 * - `2 Answer` input → normalized `2 答` with visible normalization notice.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import {
  normalizeMenuSignal,
  promptClarifySignal,
} from "../../commands/pipeline-start-signal";
import type { DocMenuCtx } from "../../commands/pipeline-start";
import { createPipelineUI } from "../../core/pipeline-ui";
import { __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import { makeTestConfig } from "../helpers";

interface AuditRow {
  stage: string;
  message?: Record<string, string | boolean>;
  level?: string;
}

let audits: AuditRow[] = [];

beforeEach(() => {
  audits = [];
  __setSafeWriteAuditLogOverride(async (stage, message, level) => {
    audits.push({ stage, message, level });
  });
});

afterEach(() => {
  __setSafeWriteAuditLogOverride(null);
});

function signalAudits(): AuditRow[] {
  return audits.filter((a) => a.stage === "pipeline_start_menu_signal");
}

interface SignalPromptCtx {
  ui: {
    notify: (msg: string) => void;
    input?: (message: string) => Promise<string | undefined>;
  };
}

interface PromptHarness {
  ctx: SignalPromptCtx;
  notifications: string[];
  inputCalls: string[];
  ui: ReturnType<typeof createPipelineUI>;
}

function makePromptHarness(inputs: Array<string | undefined>): PromptHarness {
  const notifications: string[] = [];
  const inputCalls: string[] = [];
  const ctx: SignalPromptCtx = {
    ui: {
      notify: (msg: string) => {
        notifications.push(msg);
      },
      input: async (message: string) => {
        inputCalls.push(message);
        return inputs.shift();
      },
    },
  };
  return { ctx, notifications, inputCalls, ui: createPipelineUI(makeTestConfig()) };
}

describe("263 Phase 1 normalizeMenuSignal — acceptance matrix", () => {
  const accepted: Array<[string, string, string | undefined]> = [
    ["1", "1", undefined],
    ["2 答", "2 答", undefined],
    ["2  答", "2  答", undefined],
    ["full-und?", "full-und?", undefined],
    ["2 Answer", "2 答", "2 Answer"],
    ["2 answer", "2 答", "2 answer"],
    ["2 ANSWER", "2 答", "2 ANSWER"],
    ["2 Answer 重点看问题3", "2 答 重点看问题3", "2 Answer"],
    ["2 答 prose", "2 答 prose", undefined],
  ];

  for (const [input, args, normalizedFrom] of accepted) {
    it(`accepts "${input}" → "${args}"`, () => {
      const result = normalizeMenuSignal(input);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.args).toBe(args);
        expect(result.normalizedFrom).toBe(normalizedFrom);
      }
    });
  }
});

describe("263 Phase 1 normalizeMenuSignal — rejection matrix", () => {
  for (const input of ["0", "0 答", "0 Answer", "abc", "full-und", "答 2"]) {
    it(`rejects "${input}" with an English reason`, () => {
      const result = normalizeMenuSignal(input);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason.length).toBeGreaterThan(0);
      }
    });
  }
});

describe("263 Phase 1 normalizeMenuSignal — alias boundaries", () => {
  // DR-1-3 option 1: CLI-isomorphic admission — these pass the leading-token
  // check and are passed through verbatim (no normalization, no rejection).
  it("does not normalize '2 Answers' (word boundary) — accepted as round 2 + prose", () => {
    const result = normalizeMenuSignal("2 Answers");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.args).toBe("2 Answers");
      expect(result.normalizedFrom).toBeUndefined();
    }
  });

  it("does not normalize '2Answer' (no space) — accepted verbatim", () => {
    const result = normalizeMenuSignal("2Answer");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.args).toBe("2Answer");
      expect(result.normalizedFrom).toBeUndefined();
    }
  });

  it("does not normalize '2 Answer.' (trailing punctuation) — accepted verbatim", () => {
    const result = normalizeMenuSignal("2 Answer.");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.args).toBe("2 Answer.");
      expect(result.normalizedFrom).toBeUndefined();
    }
  });
});

describe("263 Phase 1 promptClarifySignal — dialog loop", () => {
  const DOC = "docs/design/263_Feat.md";

  it("empty input → returns '' with default notice + default audit", async () => {
    const h = makePromptHarness([""]);
    const signal = await promptClarifySignal(h.ctx as DocMenuCtx, h.ui, DOC);

    expect(signal).toBe("");
    expect(h.inputCalls).toHaveLength(1);
    expect(h.notifications.some((n) => n.includes("defaults to round 1"))).toBe(true);
    expect(h.notifications.some((n) => n.includes(DOC))).toBe(true);
    const rows = signalAudits();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.message?.outcome).toBe("default");
    expect(rows[0]!.message?.requirementDoc).toBe(DOC);
  });

  it("undefined (Esc) → returns null with cancelled audit", async () => {
    const h = makePromptHarness([undefined]);
    const signal = await promptClarifySignal(h.ctx as DocMenuCtx, h.ui, DOC);

    expect(signal).toBeNull();
    const rows = signalAudits();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.message?.outcome).toBe("cancelled");
  });

  it("invalid then valid → re-prompts (input called twice) and returns the normalized args", async () => {
    const h = makePromptHarness(["abc", "2 答"]);
    const signal = await promptClarifySignal(h.ctx as DocMenuCtx, h.ui, DOC);

    expect(signal).toBe("2 答");
    expect(h.inputCalls).toHaveLength(2);
    expect(h.notifications.some((n) => n.includes("Invalid round/signal"))).toBe(true);
    const rows = signalAudits();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.message?.outcome).toBe("user");
    expect(rows[0]!.message?.signal).toBe("2 答");
  });

  it("no input function → returns '' with unavailable notice + unavailable audit", async () => {
    const notifications: string[] = [];
    const ctx: SignalPromptCtx = {
      ui: {
        notify: (msg: string) => {
          notifications.push(msg);
        },
      },
    };
    const ui = createPipelineUI(makeTestConfig());
    const signal = await promptClarifySignal(ctx as DocMenuCtx, ui, DOC);

    expect(signal).toBe("");
    expect(notifications.some((n) => n.includes("Signal input unavailable"))).toBe(true);
    const rows = signalAudits();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.message?.outcome).toBe("unavailable");
  });

  it("input throws → returns '' with unavailable notice + error audit (no hang, DR-1-2)", async () => {
    const notifications: string[] = [];
    const ctx: SignalPromptCtx = {
      ui: {
        notify: (msg: string) => {
          notifications.push(msg);
        },
        input: async () => {
          throw new Error("TUI dialog crashed");
        },
      },
    };
    const ui = createPipelineUI(makeTestConfig());
    const signal = await promptClarifySignal(ctx as DocMenuCtx, ui, DOC);

    expect(signal).toBe("");
    expect(notifications.some((n) => n.includes("Signal input unavailable"))).toBe(true);
    const rows = signalAudits();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.message?.outcome).toBe("unavailable");
    expect(rows[0]!.message?.error).toBe("TUI dialog crashed");
    expect(rows[0]!.level).toBe("error");
  });

  it("'2 Answer' input → returns '2 答'; notice shows doc path + normalized-from", async () => {
    const h = makePromptHarness(["2 Answer"]);
    const signal = await promptClarifySignal(h.ctx as DocMenuCtx, h.ui, DOC);

    expect(signal).toBe("2 答");
    const notice = h.notifications.find((n) => n.includes("Selected"));
    expect(notice).toBeDefined();
    expect(notice).toContain(DOC);
    expect(notice).toContain('"2 答"');
    expect(notice).toContain('Normalized from "2 Answer".');
    const rows = signalAudits();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.message?.outcome).toBe("user");
    expect(rows[0]!.message?.signal).toBe("2 答");
    expect(rows[0]!.message?.normalizedFrom).toBe("2 Answer");
  });
});
