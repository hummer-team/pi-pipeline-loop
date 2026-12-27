import { describe, it, expect } from "bun:test";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadJsonConfig, resolvePipelineConfig } from "../../core/json-config-loader";

let tempCounter = 0;

async function loadConfigWith(extra: Record<string, unknown>) {
  const dir = join(tmpdir(), `pi-265-optout-${Date.now()}-${tempCounter++}`);
  await mkdir(dir, { recursive: true });
  const jsonPath = join(dir, "pipeline_loop.json");
  await writeFile(
    jsonPath,
    JSON.stringify({ stages: { clarify: { require: true } }, projectRoot: dir, ...extra }),
    "utf-8",
  );
  try {
    const json = loadJsonConfig(jsonPath);
    return { json, config: resolvePipelineConfig(json) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("265 Phase 0: designReviewTerminalAutoConsume loader switch", () => {
  it("explicit false survives load and resolve", async () => {
    const { json, config } = await loadConfigWith({ designReviewTerminalAutoConsume: false });
    expect(json.designReviewTerminalAutoConsume).toBe(false);
    expect(config.designReviewTerminalAutoConsume).toBe(false);
  });

  it("explicit true survives load and resolve", async () => {
    const { json, config } = await loadConfigWith({ designReviewTerminalAutoConsume: true });
    expect(json.designReviewTerminalAutoConsume).toBe(true);
    expect(config.designReviewTerminalAutoConsume).toBe(true);
  });

  it("unconfigured → key absent at both levels", async () => {
    const { json, config } = await loadConfigWith({});
    expect("designReviewTerminalAutoConsume" in json).toBe(false);
    expect("designReviewTerminalAutoConsume" in config).toBe(false);
  });

  it("non-boolean warns once and is ignored", async () => {
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    let json: ReturnType<typeof loadJsonConfig>;
    let config: ReturnType<typeof resolvePipelineConfig>;
    try {
      // The loader and the resolver each parse the switch; both emit the same
      // warning once per pass. Assert key omission and the warning presence.
      const loaded = await loadConfigWith({ designReviewTerminalAutoConsume: "false" });
      json = loaded.json;
      config = loaded.config;
    } finally {
      console.warn = origWarn;
    }
    expect("designReviewTerminalAutoConsume" in json).toBe(false);
    expect("designReviewTerminalAutoConsume" in config).toBe(false);
    expect(warnings.filter((w) => w.includes("designReviewTerminalAutoConsume")).length).toBe(1);
  });
});
