/**
 * 232 Phase 0: owner delivery channel unit tests.
 *
 * Covers the ONLY delivery-verdict implementation (`deliverOwnerMessage`) and
 * the ONLY ctx → sender extraction rule (`readOwnerSender`). Both live in
 * `src/utils/subagent-rpc.ts` and are consumed by Phase 2 (ask-reprompt /
 * verify-advance wake) and Phase 6 (hard-stop retry).
 *
 * NOT covered: the host's real `pi.sendUserMessage` SDK behaviour (no peer dep
 * in this repo — integration scope).
 */
import { describe, expect, it } from "bun:test";
import { deliverOwnerMessage, readOwnerSender } from "../../utils/subagent-rpc";

describe("deliverOwnerMessage (232 Phase 0, R3-Q2-A)", () => {
  it("treats a sync-void host as delivered", async () => {
    const calls: string[] = [];
    const send = (msg: string) => {
      calls.push(msg);
    };
    const result = await deliverOwnerMessage(send, "wake up");
    expect(result.delivered).toBe(true);
    expect(result.error).toBeUndefined();
    expect(calls).toEqual(["wake up"]);
  });

  it("treats a resolving Promise as delivered (awaits it)", async () => {
    let settled = false;
    const send = () =>
      Promise.resolve().then(() => {
        settled = true;
      });
    const result = await deliverOwnerMessage(send, "wake up");
    expect(result.delivered).toBe(true);
    expect(settled).toBe(true);
  });

  it("reports a rejecting Promise as NOT delivered, error carries the original text", async () => {
    const send = () => Promise.reject(new Error("Agent is already processing a prompt"));
    const result = await deliverOwnerMessage(send, "wake up");
    expect(result.delivered).toBe(false);
    expect(result.error).toContain("Agent is already processing a prompt");
  });

  it("reports a non-function send as send_user_message_unavailable", async () => {
    expect(await deliverOwnerMessage(undefined, "wake up")).toEqual({
      delivered: false,
      error: "send_user_message_unavailable",
    });
    expect(await deliverOwnerMessage(null, "wake up")).toEqual({
      delivered: false,
      error: "send_user_message_unavailable",
    });
    expect(await deliverOwnerMessage("not-a-function", "wake up")).toEqual({
      delivered: false,
      error: "send_user_message_unavailable",
    });
  });

  it("reports a synchronously throwing send as NOT delivered", async () => {
    const send = () => {
      throw new Error("boom");
    };
    const result = await deliverOwnerMessage(send, "wake up");
    expect(result.delivered).toBe(false);
    expect(result.error).toContain("boom");
  });
});

describe("readOwnerSender (232 Phase 0, Phase 2/6 shared extraction rule)", () => {
  it("extracts sendUserMessage from { pi: { sendUserMessage: fn } }", () => {
    const fn = () => undefined;
    expect(readOwnerSender({ pi: { sendUserMessage: fn } })).toBe(fn);
  });

  it("returns undefined for the four no-channel ctx shapes", () => {
    // 1. pi present but no sendUserMessage (partial stub)
    expect(readOwnerSender({ pi: {} })).toBeUndefined();
    // 2. no pi at all ({ session, config } fallback)
    expect(readOwnerSender({ session: {}, config: {} })).toBeUndefined();
    // 3. null ctx
    expect(readOwnerSender(null)).toBeUndefined();
    // 4. undefined ctx
    expect(readOwnerSender(undefined)).toBeUndefined();
  });
});
