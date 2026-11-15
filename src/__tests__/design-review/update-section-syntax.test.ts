/**
 * 234 Phase 0 (4a-A/4b-A): the `section:` declaration grammar of the
 * standalone update receipt.
 *
 * Boundaries covered (plan Phase 0 "单元测试目标，边界"):
 * - QUOTED titles (ASCII `"` and full-width `“…”`) are VERBATIM: ASCII
 *   `, ; | — –` and Chinese `，。` inside the quotes are all preserved;
 * - a quoted declaration may be followed by any entry separator or line end;
 * - an UNCLOSED quote (either opening char) yields the explicit
 *   `section_quote_unclosed` diagnostic (pre-234: silently ignored);
 * - ONE line may declare SEVERAL sections (`matchAll`), deduped in
 *   first-declaration order;
 * - the BARE compat layer keeps the legacy ASCII bound but now INCLUDES
 *   `，。` in the title (the 234_G1 regression anchor);
 * - `section_title_unparsed` is feedback-only with a ready-to-paste
 *   `suggestedDeclaration`.
 *
 * Explicitly NOT covered here (plan): the section-hash key rule
 * (`section-hashes.ts` stays untouched, guarded by its own suite) and quote
 * escaping (not implemented — a title containing `"` must use `“…”`).
 */

import { describe, expect, it } from "bun:test";
import { parseChangesMadeLocations } from "../../core/design-review/update-receipt";

describe("234 Phase 0: quoted section declarations", () => {
  it("half-width quotes keep the title verbatim (Chinese punctuation inside)", () => {
    expect(parseChangesMadeLocations(['- DR-4-1: section:"前置实测（A，B）" — x'])).toEqual({
      phases: [],
      sections: ["前置实测（A，B）"],
      diagnostics: [],
    });
  });

  it("full-width quotes keep the title verbatim", () => {
    expect(parseChangesMadeLocations(["- DR-4-1: section:“风险登记” — x"])).toEqual({
      phases: [],
      sections: ["风险登记"],
      diagnostics: [],
    });
  });

  it("ASCII separators inside the quotes are all preserved", () => {
    expect(
      parseChangesMadeLocations(['- DR-4-1: section:"a, b; c|d — e–f" — x']).sections,
    ).toEqual(["a, b; c|d — e–f"]);
  });

  it("a quoted declaration may be followed by any separator or line end", () => {
    const { sections } = parseChangesMadeLocations([
      '- DR-4-1: section:"验收标准" — x',
      '- DR-4-1: section:"风险登记", y',
      '- DR-4-1: section:"尾项"| z',
      '- DR-4-1: section:"行尾"',
    ]);
    expect(sections).toEqual(["验收标准", "风险登记", "尾项", "行尾"]);
  });

  it("outer whitespace inside the quotes is trimmed, nothing else", () => {
    expect(parseChangesMadeLocations(['- DR-4-1: section:"  标题  " — x']).sections).toEqual([
      "标题",
    ]);
  });

  it("an unclosed half-width quote yields section_quote_unclosed", () => {
    const r = parseChangesMadeLocations(["- DR-4-1: section:\"未闭合 — x"]);
    expect(r.sections).toEqual([]);
    expect(r.diagnostics).toHaveLength(1);
    expect(r.diagnostics[0]!.code).toBe("section_quote_unclosed");
    expect(r.diagnostics[0]!.rawLine).toBe('- DR-4-1: section:"未闭合 — x');
  });

  it("an unclosed full-width quote yields section_quote_unclosed too", () => {
    const r = parseChangesMadeLocations(["- DR-4-1: section:“未闭合"]);
    expect(r.diagnostics).toHaveLength(1);
    expect(r.diagnostics[0]!.code).toBe("section_quote_unclosed");
  });

  it("a mixed pair (open \" close ”) is unclosed — no escaping is implemented", () => {
    const r = parseChangesMadeLocations(['- DR-4-1: section:"标题”']);
    expect(r.sections).toEqual([]);
    expect(r.diagnostics[0]!.code).toBe("section_quote_unclosed");
  });

  // 234 CR-1-1: a literal `section:` INSIDE a quoted title is quoted content,
  // never a new declaration start (the old whole-line matchAll produced a
  // phantom declared key that hard-failed the receipt).
  it("a literal `section:` inside a quoted title yields exactly ONE declaration (CR-1-1)", () => {
    expect(parseChangesMadeLocations(['- DR-4-1: section:"section: 语法说明" — x']).sections).toEqual([
      "section: 语法说明",
    ]);
    expect(parseChangesMadeLocations(['- DR-4-1: section:"存在 section: 的标题" — x'])).toEqual({
      phases: [],
      sections: ["存在 section: 的标题"],
      diagnostics: [],
    });
  });

  it("a literal `section:` inside a FULL-WIDTH quoted title too (CR-1-1)", () => {
    expect(parseChangesMadeLocations(["- DR-4-1: section:“冻结副本 section: 2”"]).sections).toEqual([
      "冻结副本 section: 2",
    ]);
  });

  it("scanning resumes AFTER the closing quote: a following declaration is still found", () => {
    expect(
      parseChangesMadeLocations(['- DR-4-1: section:"A section:B" , section:"风险登记"']).sections,
    ).toEqual(["A section:B", "风险登记"]);
  });
});

describe("234 Phase 0: one line, several declarations (4b-A)", () => {
  it("both declarations on one line enter the declared set in order", () => {
    const r = parseChangesMadeLocations(['- DR-4-1: section:"验收标准" , section:"风险登记"']);
    expect(r.sections).toEqual(["验收标准", "风险登记"]);
    expect(r.diagnostics).toEqual([]);
  });

  it("quoted and bare declarations can mix on one line", () => {
    expect(parseChangesMadeLocations(["- DR-4-1: section:“A，B” — x; section:尾注 — y"]).sections).toEqual([
      "A，B",
      "尾注",
    ]);
  });

  it("duplicate titles are deduped, keeping first-declaration order", () => {
    expect(parseChangesMadeLocations(['- section:"验收" — x', '- section:"验收" — y']).sections).toEqual([
      "验收",
    ]);
  });
});

describe("234 Phase 0: bare compat layer (，。 belong to the title)", () => {
  it("Chinese punctuation no longer breaks the bare form (G1 regression anchor)", () => {
    expect(parseChangesMadeLocations(["- DR-4-1: section:前置实测（A，B） — x"]).sections).toEqual([
      "前置实测（A，B）",
    ]);
  });

  it("the bare title still stops at ASCII separators (legacy truncation semantics)", () => {
    expect(parseChangesMadeLocations(["- DR-4-1: section:标题, 备注 — x"]).sections).toEqual(["标题"]);
    expect(parseChangesMadeLocations(["- DR-4-1: section:标题 | 备注"]).sections).toEqual(["标题"]);
    expect(parseChangesMadeLocations(["- DR-4-1: section:标题 — 备注"]).sections).toEqual(["标题"]);
    // Full-width `；` is NOT an ASCII separator (legacy semantics): it belongs
    // to the title just like `，。`.
    expect(parseChangesMadeLocations(["- DR-4-1: section:标题；备注"]).sections).toEqual(["标题；备注"]);
  });

  it("trailing CJK punctuation is stripped (legacy strip kept for the bare form)", () => {
    expect(parseChangesMadeLocations(["- DR-4-1: section:验收，"]).sections).toEqual(["验收"]);
  });

  it("an unparseable bare declaration yields the feedback-only diagnostic", () => {
    const r = parseChangesMadeLocations(["- DR-4-1: section:— x"]);
    expect(r.sections).toEqual([]);
    expect(r.diagnostics).toHaveLength(1);
    expect(r.diagnostics[0]!.code).toBe("section_title_unparsed");
    expect(r.diagnostics[0]!.suggestedDeclaration).toBe("section:“”");
  });

  it("the section_title_unparsed diagnostic echoes the raw line and a suggestion", () => {
    const r = parseChangesMadeLocations(["- DR-4-1: section:| broken"]);
    expect(r.diagnostics[0]).toMatchObject({
      code: "section_title_unparsed",
      rawLine: "- DR-4-1: section:| broken",
    });
  });
});

describe("234 Phase 0: quoted diagnostics do not fire for healthy input", () => {
  it("Phase parsing is untouched alongside section parsing", () => {
    const r = parseChangesMadeLocations(["- Phase 3 — a", "- 阶段 5 — b", '- section:"x"']);
    expect(r.phases).toEqual([3, 5]);
    expect(r.diagnostics).toEqual([]);
  });
});
