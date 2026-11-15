import { describe, it, expect } from "bun:test";
import { extractBashFileTargets, splitShellSegments, tokenize, stripInlineQuotes } from "../../utils/bash-parse";

describe("extractBashFileTargets", () => {
  describe("redirect targets", () => {
    it("extracts > target (separate token)", () => {
      const targets = extractBashFileTargets("echo hi > docs/x.md");
      expect(targets).toEqual([{ kind: "redirect", target: "docs/x.md" }]);
    });

    it("extracts >> target (append)", () => {
      const targets = extractBashFileTargets("echo hi >> logs/app.log");
      expect(targets).toEqual([{ kind: "redirect", target: "logs/app.log" }]);
    });

    it("extracts >| target (force)", () => {
      const targets = extractBashFileTargets("echo hi >| output.txt");
      expect(targets).toEqual([{ kind: "redirect", target: "output.txt" }]);
    });

    it("extracts >target (attached)", () => {
      const targets = extractBashFileTargets("echo hi >docs/x.md");
      expect(targets).toEqual([{ kind: "redirect", target: "docs/x.md" }]);
    });

    it("handles quoted targets", () => {
      const targets = extractBashFileTargets('echo hi > "docs/x.md"');
      expect(targets).toEqual([{ kind: "redirect", target: "docs/x.md" }]);
    });

    it("handles single-quoted targets", () => {
      const targets = extractBashFileTargets("echo hi > 'docs/x.md'");
      expect(targets).toEqual([{ kind: "redirect", target: "docs/x.md" }]);
    });
  });

  describe("file-argument commands", () => {
    it("extracts rm target", () => {
      const targets = extractBashFileTargets("rm docs/x.md");
      expect(targets).toEqual([{ kind: "file-arg", target: "docs/x.md" }]);
    });

    it("extracts rm target with flags", () => {
      const targets = extractBashFileTargets("rm -rf docs");
      expect(targets).toEqual([{ kind: "file-arg", target: "docs" }]);
    });

    it("extracts rm target after --", () => {
      const targets = extractBashFileTargets("rm -- docs/x.md");
      expect(targets).toEqual([{ kind: "file-arg", target: "docs/x.md" }]);
    });

    it("extracts mv target (first file arg)", () => {
      const targets = extractBashFileTargets("mv src/file.ts dest/");
      expect(targets).toContainEqual({ kind: "file-arg", target: "src/file.ts" });
      expect(targets).toContainEqual({ kind: "file-arg", target: "dest/" });
    });

    it("extracts cp target", () => {
      const targets = extractBashFileTargets("cp src/file.ts backup/");
      expect(targets).toContainEqual({ kind: "file-arg", target: "src/file.ts" });
      expect(targets).toContainEqual({ kind: "file-arg", target: "backup/" });
    });

    it("extracts touch target", () => {
      const targets = extractBashFileTargets("touch new-file.txt");
      expect(targets).toEqual([{ kind: "file-arg", target: "new-file.txt" }]);
    });

    it("extracts tee target", () => {
      const targets = extractBashFileTargets("tee output.log");
      expect(targets).toEqual([{ kind: "file-arg", target: "output.log" }]);
    });

    it("handles quoted file arguments", () => {
      const targets = extractBashFileTargets('rm "docs/x.md"');
      expect(targets).toEqual([{ kind: "file-arg", target: "docs/x.md" }]);
    });
  });

  describe("non-targets (should not extract)", () => {
    it("does not extract from ls command", () => {
      const targets = extractBashFileTargets("ls -la docs/");
      expect(targets).toEqual([]);
    });

    it("does not extract from grep in pipe", () => {
      const targets = extractBashFileTargets("ls | grep rm");
      expect(targets).toEqual([]);
    });

    it("does not extract rm inside string", () => {
      // The string "rm foo" is an argument to echo, not a command
      const targets = extractBashFileTargets('echo "rm foo" > note.md');
      // Should only extract the redirect target, not "rm foo"
      expect(targets).toEqual([{ kind: "redirect", target: "note.md" }]);
    });

    it("handles command with no file arguments", () => {
      const targets = extractBashFileTargets("npm test");
      expect(targets).toEqual([]);
    });

    it("handles cat (not in file-arg commands)", () => {
      const targets = extractBashFileTargets("cat file.txt");
      expect(targets).toEqual([]);
    });

    it("does not extract redirect from double-quoted argument (Problem 6 fix)", () => {
      // "a > b" is a quoted argument — the > is literal, not a redirect
      const targets = extractBashFileTargets('echo "a > b"');
      expect(targets).toEqual([]);
    });

    it("does not extract redirect from single-quoted argument (Problem 6 fix)", () => {
      const targets = extractBashFileTargets("echo 'a > b'");
      expect(targets).toEqual([]);
    });

    it("does not extract redirect targeting protected path inside quotes (Problem 6 fix)", () => {
      // Even if quoted content looks like a protected path, it should not be extracted
      const targets = extractBashFileTargets('echo "x > AGENTS.md"');
      expect(targets).toEqual([]);
    });
  });

  describe("complex cases", () => {
    it("extracts multiple targets from redirect chain", () => {
      const targets = extractBashFileTargets("cat a.txt > b.txt >> c.txt");
      expect(targets).toContainEqual({ kind: "redirect", target: "b.txt" });
      expect(targets).toContainEqual({ kind: "redirect", target: "c.txt" });
    });

    it("extracts both redirect and file-arg", () => {
      const targets = extractBashFileTargets("rm old.txt > log.txt");
      expect(targets).toContainEqual({ kind: "file-arg", target: "old.txt" });
      expect(targets).toContainEqual({ kind: "redirect", target: "log.txt" });
    });

    it("handles rm with multiple flags before file", () => {
      const targets = extractBashFileTargets("rm -r -f -v docs/");
      expect(targets).toEqual([{ kind: "file-arg", target: "docs/" }]);
    });

    it("extracts both source and destination for mv (Problem 8 fix)", () => {
      const targets = extractBashFileTargets("mv src/x AGENTS.md");
      expect(targets).toContainEqual({ kind: "file-arg", target: "src/x" });
      expect(targets).toContainEqual({ kind: "file-arg", target: "AGENTS.md" });
    });

    it("extracts both source and destination for cp (Problem 8 fix)", () => {
      const targets = extractBashFileTargets("cp src/x docs/y.md");
      expect(targets).toContainEqual({ kind: "file-arg", target: "src/x" });
      expect(targets).toContainEqual({ kind: "file-arg", target: "docs/y.md" });
    });

    it("extracts only source for rm (not destination-like)", () => {
      // rm only takes one target conceptually
      const targets = extractBashFileTargets("rm src/file.txt");
      expect(targets).toEqual([{ kind: "file-arg", target: "src/file.txt" }]);
    });
  });

  describe("Phase 2: fd redirect and /dev/* exclusion", () => {
    it("does NOT produce target for 2>&1 fd redirect", () => {
      const targets = extractBashFileTargets("echo hi 2>&1");
      expect(targets).toEqual([]);
    });

    it("does NOT produce target for 1>&2 fd redirect", () => {
      const targets = extractBashFileTargets("echo hi 1>&2");
      expect(targets).toEqual([]);
    });

    it("does NOT produce target for >&2 fd redirect", () => {
      const targets = extractBashFileTargets("echo hi >&2");
      expect(targets).toEqual([]);
    });

    it("does NOT produce target for > /dev/null redirect", () => {
      const targets = extractBashFileTargets("echo hi > /dev/null");
      expect(targets).toEqual([]);
    });

    it("does NOT produce target for > /dev/stderr redirect", () => {
      const targets = extractBashFileTargets("echo hi > /dev/stderr");
      expect(targets).toEqual([]);
    });

    it("does NOT produce target for >/dev/null (attached) redirect", () => {
      const targets = extractBashFileTargets("echo hi >/dev/null");
      expect(targets).toEqual([]);
    });

    it("does NOT produce target for > /dev/./null (normalization prevents bypass)", () => {
      // Phase 2 (139) fix: /dev/./ is now normalized before checking, so /dev/./null
      // is treated same as /dev/null (no target produced — device path recognized)
      const targets = extractBashFileTargets("echo hi > /dev/./null");
      expect(targets).toEqual([]);
    });

    it("does NOT produce target for > /dev/./sda (normalization prevents device bypass)", () => {
      // /dev/./sda normalizes to /dev/sda → recognized as device path
      const targets = extractBashFileTargets("echo hi > /dev/./sda");
      expect(targets).toEqual([]);
    });

    it("still produces target for regular file redirect mixed with fd redirect", () => {
      const targets = extractBashFileTargets("echo hi > out.txt 2>&1");
      expect(targets).toEqual([{ kind: "redirect", target: "out.txt" }]);
    });
  });

  // ─── Phase 4 (170): read-only command exemption + quote-aware redirects ──

  describe("Phase 4 (170): read-only command exemption", () => {
    it("grep with Java signature pattern (contains >) → no targets", () => {
      // Reproduces the 20:22:22 false positive: grep pattern contains ">" inside quotes
      const targets = extractBashFileTargets('grep -r "findByEmail(@Param(\\"email\\")" src/');
      expect(targets).toEqual([]);
    });

    it("grep with redirect → only redirect target detected", () => {
      const targets = extractBashFileTargets("grep pattern src/ > results.txt");
      expect(targets).toEqual([{ kind: "redirect", target: "results.txt" }]);
    });

    it("cat with redirect → only redirect target (not cat's file arg)", () => {
      const targets = extractBashFileTargets("cat file.txt > output.txt");
      // cat is read-only, so "file.txt" (cat's arg) should NOT appear as target
      // Only the redirect "output.txt" should be extracted
      expect(targets).toEqual([{ kind: "redirect", target: "output.txt" }]);
    });

    it("rm (file-arg command) → file-arg target extracted", () => {
      const targets = extractBashFileTargets("rm docs/x.md");
      expect(targets.length).toBe(1);
      expect(targets[0].kind).toBe("file-arg");
      expect(targets[0].target).toBe("docs/x.md");
    });

    it("> inside double-quoted string → not treated as redirect", () => {
      const targets = extractBashFileTargets('echo "a > b"');
      expect(targets).toEqual([]);
    });

    it("> inside single-quoted string → not treated as redirect", () => {
      const targets = extractBashFileTargets("echo 'a > b'");
      expect(targets).toEqual([]);
    });

    it("cat with redirect to src/ → still blocks (escape protection)", () => {
      const targets = extractBashFileTargets("cat x > src/Main.java");
      expect(targets.length).toBe(1);
      expect(targets[0].kind).toBe("redirect");
      expect(targets[0].target).toBe("src/Main.java");
    });

    it("cat x | tee src/Main.java → tee write target detected (escape protection fix)", () => {
      // Phase 4 (170) regression fix: read-only first token must NOT suppress
      // FILE_ARG_COMMANDS extraction for subsequent tokens in the segment.
      // `tee` is in FILE_ARG_COMMANDS and must produce a write target even
      // when preceded by a read-only command like `cat`.
      const targets = extractBashFileTargets("cat x | tee src/Main.java");
      expect(targets.length).toBeGreaterThanOrEqual(1);
      expect(targets).toContainEqual({ kind: "file-arg", target: "src/Main.java" });
    });

    it("grep pattern | tee output.log → tee target detected", () => {
      const targets = extractBashFileTargets("grep pattern src/ | tee results.txt");
      expect(targets).toContainEqual({ kind: "file-arg", target: "results.txt" });
    });

    it("cat file.txt → no targets (read-only first token skips cat's own args)", () => {
      // cat is read-only, so its file argument should NOT appear
      const targets = extractBashFileTargets("cat file.txt");
      expect(targets).toEqual([]);
    });

    it("grep -rn tee src/ → no targets (tee is grep pattern, not a command)", () => {
      // Pipe-aware regression fix: when first token is read-only and there's
      // no pipe, ALL tokens are the read-only command's arguments — including
      // tokens that happen to match FILE_ARG_COMMANDS names.
      const targets = extractBashFileTargets("grep -rn tee src/");
      expect(targets).toEqual([]);
    });

    it("grep -rn tee .pi/config.json → no targets (read-only command args)", () => {
      // Same regression: grep is read-only, no pipe → all args skipped
      const targets = extractBashFileTargets("grep -rn tee .pi/config.json");
      expect(targets).toEqual([]);
    });

    it("head -5 tee bar.txt → no targets (head is read-only, no pipe)", () => {
      const targets = extractBashFileTargets("head -5 tee bar.txt");
      expect(targets).toEqual([]);
    });

    it("ls | grep rm src/ → no targets (grep is not FILE_ARG_COMMAND)", () => {
      // ls is read-only, pipe present, but grep is not in FILE_ARG_COMMANDS
      // so no extraction occurs regardless of pipe semantics
      const targets = extractBashFileTargets("ls | grep rm src/");
      expect(targets).toEqual([]);
    });

    it("sed pattern file → no targets (sed is read-only without -i redirect)", () => {
      const targets = extractBashFileTargets("sed 's/foo/bar/g' src/file.txt");
      expect(targets).toEqual([]);
    });

    it("awk pattern file → no targets (awk is read-only without redirect)", () => {
      const targets = extractBashFileTargets("awk '{print $1}' data.csv");
      expect(targets).toEqual([]);
    });
  });
});

describe("splitShellSegments", () => {
  it("splits by &&", () => {
    expect(splitShellSegments("git add x && git commit -m 'msg'")).toEqual([
      "git add x",
      "git commit -m 'msg'",
    ]);
  });

  it("splits by ;", () => {
    expect(splitShellSegments("echo hi; echo bye")).toEqual(["echo hi", "echo bye"]);
  });

  it("splits by ||", () => {
    expect(splitShellSegments("cmd1 || cmd2")).toEqual(["cmd1", "cmd2"]);
  });

  it("splits by newline", () => {
    expect(splitShellSegments("cmd1\ncmd2")).toEqual(["cmd1", "cmd2"]);
  });

  it("does NOT split inside double quotes", () => {
    expect(splitShellSegments('git commit -m "a && b"')).toEqual([
      'git commit -m "a && b"',
    ]);
  });

  it("does NOT split inside single quotes", () => {
    expect(splitShellSegments("echo 'a;b;c'")).toEqual(["echo 'a;b;c'"]);
  });

  it("does NOT split escaped operators", () => {
    expect(splitShellSegments("echo a\\&&b")).toEqual(["echo a\\&&b"]);
  });

  it("drops empty segments", () => {
    expect(splitShellSegments("a && ; b")).toEqual(["a", "b"]);
  });

  it("trims whitespace", () => {
    expect(splitShellSegments("  a  &&  b  ")).toEqual(["a", "b"]);
  });

  it("splits git add x && git commit -q -m 'feat: x; y' correctly", () => {
    expect(splitShellSegments("git add x && git commit -q -m 'feat: x; y'")).toEqual([
      "git add x",
      "git commit -q -m 'feat: x; y'",
    ]);
  });

  it("handles complex compound: git add x && git commit -q -m 'msg' && git log --oneline -1", () => {
    expect(splitShellSegments("git add x && git commit -q -m 'msg' && git log --oneline -1")).toEqual([
      "git add x",
      "git commit -q -m 'msg'",
      "git log --oneline -1",
    ]);
  });

  it("returns single segment for simple command", () => {
    expect(splitShellSegments("echo hello")).toEqual(["echo hello"]);
  });

  it("returns empty array for empty string", () => {
    expect(splitShellSegments("")).toEqual([]);
  });

  it("handles escaped double-quote inside double-quotes", () => {
    expect(splitShellSegments('echo "a\\"b" && echo c')).toEqual([
      'echo "a\\"b"',
      "echo c",
    ]);
  });
});

describe("tokenize (exported)", () => {
  it("tokenizes simple command", () => {
    expect(tokenize("git add src/file.ts")).toEqual(["git", "add", "src/file.ts"]);
  });

  it("handles double-quoted strings with spaces", () => {
    expect(tokenize('echo "hello world"')).toEqual(["echo", '"hello world"']);
  });
});

// ─── 234 CR-2-1: full shell quote removal for governed operands ──────────────

describe("stripInlineQuotes (234 CR-2-1)", () => {
  it("keeps the bare form untouched", () => {
    expect(stripInlineQuotes("/tmp/x")).toBe("/tmp/x");
    expect(stripInlineQuotes("/etc/pi-outside.txt")).toBe("/etc/pi-outside.txt");
  });

  it("still strips a fully-wrapping pair (stripQuotes semantics preserved)", () => {
    expect(stripInlineQuotes('"/tmp/x"')).toBe("/tmp/x");
    expect(stripInlineQuotes("'/tmp/x'")).toBe("/tmp/x");
  });

  it("removes quotes straddling the root boundary inside ONE token", () => {
    // Both shapes are shell-equivalent to /tmp/x; a wrapping-pair-only strip
    // left them canonicalizing outside the governance domain (a 7-A bypass).
    // `//` is NOT collapsed here on purpose: path canonicalization is the
    // matcher's single-point job (DR-1-4), and `path.resolve` collapses it.
    expect(stripInlineQuotes('/tmp"/x"')).toBe("/tmp/x");
    expect(stripInlineQuotes('"/tmp/"/x')).toBe("/tmp//x");
    expect(stripInlineQuotes("/tmp/'x")).toBe("/tmp/x");
    expect(stripInlineQuotes("'/tmp'/x")).toBe("/tmp/x");
  });

  it("removes quotes on out-of-domain operands too (pass-through unchanged)", () => {
    expect(stripInlineQuotes('/etc"/x"')).toBe("/etc/x");
    expect(stripInlineQuotes('"/etc/"x')).toBe("/etc/x");
  });
  it("keeps backslash escape handling from stripQuotes", () => {
    expect(stripInlineQuotes("/tmp/a\\ b")).toBe("/tmp/a b");
  });
});

// ─── Phase 1 / 177 (D3): heredoc awareness + suspicious-target filter ───────

describe("Phase 1 / 177 (D3): heredoc-aware parsing", () => {
  const heredoc = "cat >> docs/design/94_Bug.md <<'EOF'\n ...List<String> ids,...\nEOF";

  it("keeps a heredoc construct in a single segment (no ; / newline split)", () => {
    const segments = splitShellSegments(heredoc);
    expect(segments).toHaveLength(1);
    expect(segments[0]).toContain("<<'EOF'");
    expect(segments[0]).toContain("List<String> ids,");
  });

  it("does not extract the heredoc body as a redirect target", () => {
    const targets = extractBashFileTargets(heredoc);
    expect(targets).toEqual([{ kind: "redirect", target: "docs/design/94_Bug.md" }]);
    expect(targets.some((t) => t.target === "ids,")).toBe(false);
  });

  it("handles SQL heredoc text without false positives", () => {
    const sql = "psql <<SQL\nSELECT id FROM t WHERE x IN (1,2,3);\nSQL";
    const segments = splitShellSegments(sql);
    expect(segments).toHaveLength(1);
    expect(extractBashFileTargets(sql)).toEqual([]);
  });

  it("handles <<- tab-indented terminators", () => {
    const cmd = "cat <<-EOF\n\tbody; with; semicolons\n\tEOF";
    expect(splitShellSegments(cmd)).toHaveLength(1);
    expect(extractBashFileTargets(cmd)).toEqual([]);
  });

  it("keeps the segment after the terminator separate", () => {
    const cmd = "cat <<EOF\nbody\nEOF\necho done";
    expect(splitShellSegments(cmd)).toEqual(["cat <<EOF\nbody\nEOF", "echo done"]);
  });

  it("still protects a real redirect written next to a heredoc", () => {
    const cmd = "cat <<EOF > docs/out.md\nbody\nEOF";
    const targets = extractBashFileTargets(cmd);
    expect(targets).toContainEqual({ kind: "redirect", target: "docs/out.md" });
  });

  it("still extracts real writes (regression)", () => {
    expect(extractBashFileTargets("echo x > docs/a.md")).toEqual([
      { kind: "redirect", target: "docs/a.md" },
    ]);
    expect(extractBashFileTargets("cat a > b")).toEqual([
      { kind: "redirect", target: "b" },
    ]);
    expect(extractBashFileTargets("rm docs/x.md")).toEqual([
      { kind: "file-arg", target: "docs/x.md" },
    ]);
  });

  it("marks suspicious non-path redirect targets", () => {
    const comma = extractBashFileTargets("echo x > ids,");
    expect(comma[0]?.suspicious).toBe(true);

    const paren = extractBashFileTargets("echo x > (foo)");
    expect(paren[0]?.suspicious).toBe(true);

    const semi = extractBashFileTargets("echo x > a;b");
    expect(semi[0]?.target).toBe("a;b");
    expect(semi[0]?.suspicious).toBe(true);
  });

  it("does not mark ordinary paths as suspicious", () => {
    expect(extractBashFileTargets("echo x > docs/a.md")[0]?.suspicious).toBeUndefined();
    expect(extractBashFileTargets("echo x > src/dir/")[0]?.suspicious).toBeUndefined();
  });
});

// ─── 192 fix (issue 4): rename/delete BOTH-END per-arg extraction ───────────
describe("192 issue-4: rename/delete every operand is extracted (plan Phase 4 task 9)", () => {
  it("rm with multiple operands extracts ALL targets (not just the first)", () => {
    const targets = extractBashFileTargets("rm keep1.txt keep2.txt keep3.txt").map((t) => t.target);
    expect(targets).toEqual(["keep1.txt", "keep2.txt", "keep3.txt"]);
  });

  it("rm with flags still extracts every non-flag operand", () => {
    const targets = extractBashFileTargets("rm -f docs/a.md -r docs/b.md").map((t) => t.target);
    expect(targets).toEqual(["docs/a.md", "docs/b.md"]);
  });

  it("mv two-end form extracts source AND destination", () => {
    const targets = extractBashFileTargets("mv src.md dst.md").map((t) => t.target);
    expect(targets).toEqual(["src.md", "dst.md"]);
  });

  it("mv multi-source form extracts every source plus the destination", () => {
    const targets = extractBashFileTargets("mv a.md b.md c.md outdir/").map((t) => t.target);
    expect(targets).toEqual(["a.md", "b.md", "c.md", "outdir/"]);
  });

  it("cp multi-source form extracts every source plus the destination", () => {
    const targets = extractBashFileTargets("cp x.txt y.txt backup/").map((t) => t.target);
    expect(targets).toEqual(["x.txt", "y.txt", "backup/"]);
  });

  it("operands after -- are all extracted", () => {
    const targets = extractBashFileTargets("rm -- -weird.md other.md").map((t) => t.target);
    expect(targets).toEqual(["-weird.md", "other.md"]);
  });
});
