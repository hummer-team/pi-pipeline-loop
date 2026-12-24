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
import * as fsp from "node:fs/promises";
import fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  normalizeMenuSignal,
  promptClarifySignal,
} from "../../commands/pipeline-start-signal";
import {
  createPipelineStartCommand,
  type DocMenuCtx,
} from "../../commands/pipeline-start";
import { createPipelineUI } from "../../core/pipeline-ui";
import { __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import { createMockCtx, makeTestConfig, makeTestMeta } from "../helpers";
import type { PipelineConfig, SessionMeta } from "../../types";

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

// ─── 263 Phase 2: start integration wiring (clarify-only) ────────────────────

const SRC_ROOT = path.resolve(__dirname, "..", "..", "..");
const IT_DOC = "docs/design/263_Feat.md";

interface StartHarness {
  ctx: ReturnType<typeof createMockCtx> & {
    ui: ReturnType<typeof createMockCtx>["ui"] & {
      input?: (message: string) => Promise<string | undefined>;
    };
  };
  sent: string[];
  notifications: string[];
  metadataUpdates: SessionMeta[];
  selectCalls: string[];
  inputCalls: string[];
}

function makeStartHarness(opts: {
  selects?: Array<string | undefined>;
  inputs?: Array<string | undefined>;
  noInput?: boolean;
}): StartHarness {
  const meta = makeTestMeta({
    currentStage: undefined as unknown as SessionMeta["currentStage"],
    pipelineId: undefined,
  });
  const sent: string[] = [];
  const ctx = createMockCtx(meta, {
    pi: { sendUserMessage: (msg: string) => { sent.push(msg); } },
  });
  const selectQueue = [...(opts.selects ?? [])];
  const inputQueue = [...(opts.inputs ?? [])];
  const selectCalls: string[] = [];
  const inputCalls: string[] = [];
  ctx.ui.select = async (message: string) => {
    selectCalls.push(message);
    return selectQueue.shift();
  };
  const uiWithInput = ctx.ui as StartHarness["ctx"]["ui"];
  if (!opts.noInput) {
    uiWithInput.input = async (message: string) => {
      inputCalls.push(message);
      return inputQueue.shift();
    };
  }
  return {
    ctx: ctx as StartHarness["ctx"],
    sent,
    notifications: ctx.notifications,
    metadataUpdates: ctx.metadataUpdates,
    selectCalls,
    inputCalls,
  };
}

describe("263 Phase 2 — start integration wiring (clarify-only)", () => {
  let ROOT: string;

  beforeEach(async () => {
    ROOT = fsSync.mkdtempSync(path.join(os.tmpdir(), "pi-start-signal-"));
    // Skills (template-residue gate) + agent frontmatter (seek dispatch prompt).
    const skillsDir = path.join(ROOT, ".pi", "skills");
    for (const stage of ["design", "plan", "design-review", "develop", "review", "fix"]) {
      const stageDir = path.join(skillsDir, stage);
      await fsp.mkdir(stageDir, { recursive: true });
      await fsp.writeFile(path.join(stageDir, "SKILL.md"), `# ${stage}\n- **Must** ok\n`, "utf-8");
    }
    const agentsDir = path.join(ROOT, "agents");
    await fsp.mkdir(agentsDir, { recursive: true });
    await fsp.writeFile(
      path.join(agentsDir, "test-agent.md"),
      "---\nname: test-clarify-agent\n---\n# test agent\n",
      "utf-8",
    );
    // Real clarify contract deploy so the derivation is anchor-configured.
    const verifyTarget = path.join(ROOT, ".pi", "references", "clarify_spec", "verify.md");
    await fsp.mkdir(path.dirname(verifyTarget), { recursive: true });
    await fsp.copyFile(
      path.join(SRC_ROOT, "src", "template", "references", "clarify_spec", "verify.md"),
      verifyTarget,
    );
  });

  afterEach(async () => {
    await fsp.rm(ROOT, { recursive: true, force: true });
  });

  async function touchDoc(rel: string): Promise<string> {
    const abs = path.join(ROOT, rel);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, "# 263_Feat\nRequirement body\n", "utf-8");
    return rel;
  }

  function baseConfig(): PipelineConfig {
    return makeTestConfig({ projectRoot: ROOT });
  }

  it("menu pick + input '2 答' → dispatch prompt carries '<doc> 2 答', launch audit argsSource=user", async () => {
    await touchDoc(IT_DOC);
    const h = makeStartHarness({ selects: [IT_DOC], inputs: ["2 答"] });
    const result: any = await createPipelineStartCommand(baseConfig()).execute({}, h.ctx as any);

    expect(result.success).toBe(true);
    expect(h.sent.some((m) => m.includes(`${IT_DOC} 2 答`))).toBe(true);
    const launch = audits.find((a) => a.stage === "pipeline_start_launch");
    expect(launch?.message?.argsSource).toBe("user");
    const sig = signalAudits();
    expect(sig).toHaveLength(1);
    expect(sig[0]!.message?.outcome).toBe("user");
    expect(sig[0]!.message?.signal).toBe("2 答");
  });

  it("menu pick + input '2 Answer' → dispatch prompt uses normalized '<doc> 2 答', notice shows doc + signal", async () => {
    await touchDoc(IT_DOC);
    const h = makeStartHarness({ selects: [IT_DOC], inputs: ["2 Answer"] });
    const result: any = await createPipelineStartCommand(baseConfig()).execute({}, h.ctx as any);

    expect(result.success).toBe(true);
    expect(h.sent.some((m) => m.includes(`${IT_DOC} 2 答`))).toBe(true);
    expect(h.sent.some((m) => m.includes("2 Answer"))).toBe(false);
    const notice = h.notifications.find((n) => n.includes("Selected"));
    expect(notice).toBeDefined();
    expect(notice).toContain(IT_DOC);
    expect(notice).toContain('"2 答"');
    expect(notice).toContain('Normalized from "2 Answer".');
    const sig = signalAudits();
    expect(sig).toHaveLength(1);
    expect(sig[0]!.message?.signal).toBe("2 答");
    expect(sig[0]!.message?.normalizedFrom).toBe("2 Answer");
  });

  it("menu pick + empty input → fresh doc dispatches '<doc> 1' (derived), notice states default semantics", async () => {
    await touchDoc(IT_DOC);
    const h = makeStartHarness({ selects: [IT_DOC], inputs: [""] });
    const result: any = await createPipelineStartCommand(baseConfig()).execute({}, h.ctx as any);

    expect(result.success).toBe(true);
    expect(h.sent.some((m) => m.includes(`${IT_DOC} 1`))).toBe(true);
    expect(h.notifications.some((n) => n.includes("defaults to round 1"))).toBe(true);
    expect(h.notifications.some((n) => n.includes("derived from document state"))).toBe(true);
    const launch = audits.find((a) => a.stage === "pipeline_start_launch");
    expect(launch?.message?.argsSource).toBe("derived");
  });

  it("menu pick + undefined (cancel) → original error string, no meta write, cancelled audit", async () => {
    await touchDoc(IT_DOC);
    const h = makeStartHarness({ selects: [IT_DOC], inputs: [undefined] });
    const result: any = await createPipelineStartCommand(baseConfig()).execute({}, h.ctx as any);

    expect(result.success).toBe(false);
    expect(result.error).toBe("run /pipeline-start <doc_file> start pipeline loop");
    expect(h.metadataUpdates).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
    const sig = signalAudits();
    expect(sig).toHaveLength(1);
    expect(sig[0]!.message?.outcome).toBe("cancelled");
  });

  it("manual input path + signal input (call-order mock) → starts normally", async () => {
    await touchDoc(IT_DOC);
    const h = makeStartHarness({ selects: ["Manual input path"], inputs: [IT_DOC, "2 答"] });
    const result: any = await createPipelineStartCommand(baseConfig()).execute({}, h.ctx as any);

    expect(result.success).toBe(true);
    expect(h.inputCalls).toHaveLength(2);
    expect(h.sent.some((m) => m.includes(`${IT_DOC} 2 答`))).toBe(true);
  });

  it("cross-archive auto-select + signal input → starts normally", async () => {
    const archiveDoc = await touchDoc("docs/archive/263_Feat.md");
    const h = makeStartHarness({ inputs: ["2 答"] });
    const config = makeTestConfig({ projectRoot: ROOT, archiveDirs: ["docs/archive"] });
    const result: any = await createPipelineStartCommand(config).execute({}, h.ctx as any);

    expect(result.success).toBe(true);
    expect(h.inputCalls).toHaveLength(1);
    expect(h.notifications.some((n) => n.includes(`Auto-selected latest document: ${archiveDoc}`))).toBe(true);
    expect(h.sent.some((m) => m.includes(`${archiveDoc} 2 答`))).toBe(true);
  });

  it("explicit /pipeline-start <doc> → input dialog is never called", async () => {
    await touchDoc(IT_DOC);
    const h = makeStartHarness({});
    const result: any = await createPipelineStartCommand(baseConfig()).execute(
      { file: IT_DOC },
      h.ctx as any,
    );

    expect(result.success).toBe(true);
    expect(h.inputCalls).toHaveLength(0);
  });

  it("non-clarify spec-stage menu path → signal input is never called", async () => {
    await touchDoc(IT_DOC);
    const h = makeStartHarness({
      selects: ["Spec stage", "Start at: plan", IT_DOC],
      inputs: ["2 答"],
    });
    const config = makeTestConfig({ projectRoot: ROOT, startStageMode: "ask" });
    const result: any = await createPipelineStartCommand(config).execute({}, h.ctx as any);

    expect(result.success).toBe(true);
    expect(h.selectCalls).toHaveLength(3);
    expect(h.inputCalls).toHaveLength(0);
  });

  it("verify.md missing + selected doc + entered signal → error, no startup-assertion notify (DR-1-1)", async () => {
    await touchDoc(IT_DOC);
    // Remove the deployed clarify contract so the verify gate reports it missing.
    await fsp.rm(path.join(ROOT, ".pi", "references", "clarify_spec", "verify.md"), { force: true });
    const h = makeStartHarness({ selects: [IT_DOC], inputs: ["2 答"] });
    const base = baseConfig();
    const config: PipelineConfig = {
      ...base,
      stages: {
        ...base.stages,
        clarify: { ...base.stages.clarify, verify: { require: true } },
      },
    };
    const result: any = await createPipelineStartCommand(config).execute({}, h.ctx as any);

    expect(result.success).toBe(false);
    expect(result.error).toContain("verify.md missing for stages: [clarify]");
    expect(h.notifications.some((n) => n.includes(`Selected ${IT_DOC}`))).toBe(true);
    expect(h.notifications.filter((n) => n.includes("Clarify start")).length).toBe(0);
    expect(h.metadataUpdates).toHaveLength(0);
  });
});
