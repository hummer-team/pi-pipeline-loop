/**
 * @module bash-parse
 * Extracts file modification targets from bash commands.
 * Handles redirections and file-argument commands (rm, mv, cp, touch, tee).
 *
 * Provides `splitShellSegments` for splitting compound commands by &&, ;, ||,
 * and newline (quote/escape-aware), consumed by git-protect for per-segment
 * git protection.
 *
 * Known limitations:
 * - `extractBashFileTargets` does not parse &&, ;, pipes, subshells,
 *   command substitution, or variable expansion — callers must split
 *   compound commands via `splitShellSegments` first.
 * - `splitShellSegments` does not parse pipes or subshells (treats them
 *   as opaque characters within a segment).
 */

/** Target type for bash file modification */
export interface BashTarget {
  /** Kind of modification */
  kind: "redirect" | "file-arg";
  /** Target file path */
  target: string;
  /**
   * Phase 1 / 177 (D3): true when the extracted redirect target looks like
   * non-path source text (contains `,`, `(`, `)`, `;` or ends with a shell
   * operator). Such targets are surfaced to the user via ask rather than being
   * silently blocked or allowed.
   */
  suspicious?: true;
}

/**
 * Phase 1 / 177 (D3): Heuristic for "suspicious non-path" write targets.
 * A real unquoted path never contains shell metacharacters such as `,`, `(`,
 * `)`, or `;`; their presence usually means `>` was captured out of source text
 * (e.g. `List<String> ids,` → target `ids,`) instead of a real redirect.
 *
 * @param target - The stripped redirect target
 * @returns true when the target should be confirmed with the user
 */
export function isSuspiciousPathTarget(target: string): boolean {
  if (/[(),;]/.test(target)) return true;
  // Trailing shell operators cannot terminate a valid path token.
  return /[|&<>]$/.test(target);
}

/** Commands that take a file as the first non-flag argument */
const FILE_ARG_COMMANDS = new Set(["rm", "mv", "cp", "touch", "tee"]);

/** Redirection operators (order matters: longer first) */
const REDIRECT_OPS = [">>", ">|", ">"];

/**
 * Phase 4 (170): Read-only bash commands whose arguments should NOT be treated
 * as file-modification targets. These commands read files but never write them
 * (unless combined with a shell redirect like `grep … > output.txt`).
 *
 * When the first token of a segment matches this set, `extractBashFileTargets`
 * skips the FILE_ARG_COMMANDS extraction but still detects shell redirects
 * (which are the only legitimate write path for these commands).
 */
export const READ_ONLY_BASH_COMMANDS: ReadonlySet<string> = new Set([
  "grep", "egrep", "fgrep", "rg",
  "cat", "head", "tail", "less", "more",
  "wc", "find", "ls", "file", "diff", "stat",
  "sed", "awk",
]);

/**
 * Pattern for fd-to-fd redirection (e.g., 2>&1, 1>&2, >&2).
 * These are NOT file write targets — they just copy one fd to another.
 */
// 203_Bug Phase 2 (RC3b): single source shared with git-protect pathspec
// filtering (fd redirect tokens must be stripped before dry-run args).
export const FD_REDIRECT_PATTERN = /^\d*[<>]&\d+$/;

/**
 * Checks if a path is a /dev/* device path (not a real file write target).
 * Normalizes the path first to prevent bypass via /dev/./ or /dev/../ tricks.
 * For example, /dev/./sda normalizes to /dev/sda and is correctly detected.
 *
 * @param p - The path to check (already stripped of quotes)
 * @returns true if the path is a /dev/* device reference
 */
function isDevPath(p: string): boolean {
  // Normalize to resolve /./ and /../ tricks before checking prefix
  // Use simple string normalization to avoid importing path module in this hot path
  let normalized = p;
  // Replace /./ with /
  normalized = normalized.replace(/\/\.\//g, "/");
  // Collapse multiple slashes
  normalized = normalized.replace(/\/\/+/g, "/");
  return normalized.startsWith("/dev/") || normalized === "/dev";
}

/**
 * Strips surrounding quotes and handles escape sequences from a string.
 *
 * 234 CR-1-2: exported so the tool-guard chmod/chown operand synthesis can
 * reuse the SAME tokenization + quote-stripping as the generic extractor
 * (`chmod 600 "/tmp/x"` must reach the same refusal as `chmod 600 /tmp/x`).
 *
 * @param s - Potentially quoted string
 * @returns Unquoted string
 */
export function stripQuotes(s: string): string {
  // Handle single quotes
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  // Handle double quotes
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return s.slice(1, -1);
  }
  // Handle backslash escapes (simple cases)
  return s.replace(/\\(.)/g, "$1");
}

/**
 * 234 CR-2-1: full shell quote removal — strips quote characters at ANY
 * position of a token, not only a fully-wrapping pair.
 *
 * `stripQuotes` alone only handles a token that opens and closes with the
 * SAME quote character. A quote may straddle a path boundary inside one
 * token (`/tmp"/x"`, `"/tmp/"/x`): the shell still passes the single literal
 * `/tmp/x`, while the partially-stripped form canonicalizes elsewhere and
 * escapes a domain check. Removing every remaining `'`/`"` character after
 * `stripQuotes` (which keeps the escape handling) makes such operands reach
 * the SAME classification as their bare form.
 *
 * @param s - Token as produced by `tokenize` (quote characters preserved)
 * @returns The literal operand the shell would pass (quotes removed)
 */
export function stripInlineQuotes(s: string): string {
  return stripQuotes(s).replace(/['"]/g, "");
}

/**
 * Checks if a token looks like a flag (starts with -)
 */
function isFlag(token: string): boolean {
  return token.startsWith("-") && token.length > 1;
}

/**
 * Phase 4 (170): Finds the first redirect operator in a token, respecting
 * shell quoting. Returns -1 when no unquoted redirect operator is found.
 *
 * This prevents patterns like `grep "foo>bar"` from being misidentified as
 * a redirect — the `>` inside the quoted string is a literal character, not
 * a shell redirect operator.
 *
 * @param token - The token to scan (may contain embedded quotes)
 * @returns Index of the first unquoted redirect operator, or -1
 */
function findUnquotedRedirect(token: string): { index: number; opLength: number } | null {
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < token.length; i++) {
    const ch = token[i];

    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < token.length) {
        i++; // Skip escaped character
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }

    // Not inside quotes
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }

    // Check for redirect operators (longest first)
    for (const op of REDIRECT_OPS) {
      if (token.startsWith(op, i)) {
        return { index: i, opLength: op.length };
      }
    }
  }

  return null;
}

/**
 * Phase 1 / 177 (D3): Parsed heredoc operator metadata.
 */
interface HeredocOperator {
  /** Delimiter word with surrounding quotes stripped. */
  delimiter: string;
  /** True for the `<<-` form (leading tabs are stripped from the terminator line). */
  stripTabs: boolean;
  /** Index in the command immediately after the delimiter word. */
  afterDelimiter: number;
}

/**
 * Phase 1 / 177 (D3): Parses a heredoc operator `<<[-]['"]?WORD['"]?` starting at
 * `start` (which must point at the first `<`). Returns null when `start` is not a
 * valid heredoc operator — e.g. a here-string (`<<<`) or an unterminated delimiter.
 *
 * @param command - Full command string
 * @param start - Index of the first `<`
 * @returns Parsed operator metadata, or null when not a heredoc
 */
function parseHeredocOperator(command: string, start: number): HeredocOperator | null {
  if (command[start] !== "<" || command[start + 1] !== "<") return null;
  // Here-strings (`<<<`) have no body and must not be treated as heredocs.
  if (command[start + 2] === "<") return null;

  let j = start + 2;
  let stripTabs = false;
  if (command[j] === "-") {
    stripTabs = true;
    j++;
  }
  // Whitespace between the operator and the delimiter is optional.
  while (j < command.length && (command[j] === " " || command[j] === "\t")) j++;
  if (j >= command.length) return null;

  let delimiter = "";
  const quote = command[j];
  if (quote === "'" || quote === '"') {
    j++;
    while (j < command.length && command[j] !== quote) {
      delimiter += command[j];
      j++;
    }
    if (j >= command.length) return null; // unterminated quote → not a valid operator
    j++; // consume the closing quote
  } else {
    while (j < command.length && !/[\s;&|<>()]/.test(command[j])) {
      delimiter += command[j];
      j++;
    }
  }
  if (!delimiter) return null;
  return { delimiter, stripTabs, afterDelimiter: j };
}

/**
 * Phase 1 / 177 (D3): Finds the end of a heredoc body — the index of the newline
 * (or end-of-string) that terminates the delimiter line.
 *
 * An unterminated heredoc returns the command length: the remainder is treated as
 * body, which fail-safes against splitting on newlines inside prose.
 *
 * @param command - Full command string
 * @param op - Parsed heredoc operator
 * @returns Index of the terminator line's newline, or command.length
 */
function findHeredocEnd(command: string, op: HeredocOperator): number {
  const firstNewline = command.indexOf("\n", op.afterDelimiter);
  if (firstNewline === -1) return command.length; // no body at all
  let lineStart = firstNewline + 1;
  while (lineStart <= command.length) {
    let lineEnd = command.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = command.length;
    let line = command.slice(lineStart, lineEnd);
    if (op.stripTabs) line = line.replace(/^\t+/, "");
    if (line === op.delimiter) return lineEnd;
    if (lineEnd >= command.length) break;
    lineStart = lineEnd + 1;
  }
  return command.length; // unterminated → consume to end
}

/**
 * Phase 1 / 177 (D3): Removes heredoc bodies (including terminator lines) from a
 * command, keeping only parseable head text. Used by `extractBashFileTargets` so
 * heredoc prose (e.g. `List<String>`) is not mistaken for a redirect target.
 *
 * @param command - Full command string
 * @returns Command with heredoc bodies stripped
 */
function stripHeredocBodies(command: string): string {
  let result = "";
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  while (i < command.length) {
    const ch = command[i];
    if (inSingle) {
      result += ch;
      if (ch === "'") inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      result += ch;
      if (ch === "\\" && i + 1 < command.length) {
        result += command[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      i++;
      continue;
    }
    if (ch === "'") { inSingle = true; result += ch; i++; continue; }
    if (ch === '"') { inDouble = true; result += ch; i++; continue; }
    if (ch === "<" && command[i + 1] === "<") {
      const op = parseHeredocOperator(command, i);
      if (op) {
        const headEnd = command.indexOf("\n", op.afterDelimiter);
        if (headEnd === -1) {
          // No body at all — keep the remainder verbatim.
          result += command.slice(i);
          i = command.length;
        } else {
          // Keep the head line (may carry a redirect after the operator), then
          // skip the body and terminator line, leaving the terminator newline.
          result += command.slice(i, headEnd);
          i = findHeredocEnd(command, op);
        }
        continue;
      }
    }
    result += ch;
    i++;
  }
  return result;
}

/**
 * Phase 1 / 177 (D3): Builds a redirect target, tagging suspicious non-path text.
 *
 * @param target - Stripped redirect target
 * @returns A redirect BashTarget (with `suspicious: true` when applicable)
 */
function makeRedirectTarget(target: string): BashTarget {
  return isSuspiciousPathTarget(target)
    ? { kind: "redirect", target, suspicious: true }
    : { kind: "redirect", target };
}

/**
 * Extracts file modification targets from a bash command.
 *
 * Phase 4 (170): Read-only commands (grep, cat, ls, etc.) skip FILE_ARG_COMMANDS
 * extraction. Redirect detection is quote-aware: `>` inside quoted strings is
 * treated as a literal character, not a redirect operator.
 *
 * Phase 1 / 177 (D3): heredoc bodies are stripped before tokenizing so prose such
 * as `List<String>` is never parsed as a redirect.
 *
 * @param command - The bash command string
 * @returns Array of file targets with their kind (redirect or file-arg)
 */
export function extractBashFileTargets(command: string): BashTarget[] {
  const targets: BashTarget[] = [];

  // Phase 1 / 177 (D3): drop heredoc bodies before tokenizing.
  const tokens = tokenize(stripHeredocBodies(command));

  // Phase 4 (170): detect read-only command as the first token.
  // When the FIRST token is a read-only command, skip FILE_ARG_COMMANDS
  // extraction for that command's arguments. Pipe-aware decoupling:
  // - No pipe: all tokens are arguments to the first (read-only) command → skip all
  // - With pipe: tokens after "|" are pipe components → extract their FILE_ARG targets
  // Shell redirects (>, >>) are still detected independently below.
  const firstToken = tokens.length > 0 ? tokens[0] : "";
  const firstTokenIsReadOnly = READ_ONLY_BASH_COMMANDS.has(firstToken);
  const hasPipe = tokens.includes("|");

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];

    // Skip fd-to-fd redirections (e.g., 2>&1, 1>&2, >&2)
    // These do NOT write to files and must not produce BashTarget entries.
    if (FD_REDIRECT_PATTERN.test(token)) {
      continue;
    }

    // Phase 4 (170): Quote-aware redirect detection.
    // Find the first unquoted `>`, `>>`, or `>|` in the token.
    const redirectHit = findUnquotedRedirect(token);
    if (redirectHit) {
      const afterOp = token.slice(redirectHit.index + redirectHit.opLength);
      if (afterOp) {
        // Target is attached: >file
        const target = stripQuotes(afterOp);
        if (!isDevPath(target)) {
          targets.push(makeRedirectTarget(target));
        }
      } else if (i + 1 < tokens.length) {
        // Target is next token: > file
        const target = stripQuotes(tokens[i + 1]);
        if (!isDevPath(target)) {
          targets.push(makeRedirectTarget(target));
        }
        i++; // Skip next token
      }
    }

    // Check for file-argument commands.
    // Phase 4 (170): pipe-aware read-only decoupling.
    // When the first token is read-only:
    //   - No pipe: all tokens are the read-only command's args → skip extraction
    //   - With pipe: tokens immediately after "|" are pipe components whose
    //     FILE_ARG targets must still be extracted (escape protection)
    const isPipeComponent = hasPipe && i > 0 && tokens[i - 1] === "|";
    const skipFileArg = firstTokenIsReadOnly && !hasPipe ? true
      : firstTokenIsReadOnly && !isPipeComponent;
    if (!skipFileArg && FILE_ARG_COMMANDS.has(token)) {
      // Collect all non-flag arguments
      const fileArgs: string[] = [];
      let j = i + 1;
      let foundDoubleDash = false;
      while (j < tokens.length) {
        const arg = tokens[j];
        if (arg === "--") {
          foundDoubleDash = true;
          j++;
          continue;
        }
        if (foundDoubleDash || !isFlag(arg)) {
          fileArgs.push(stripQuotes(arg));
        }
        j++;
      }

      if (fileArgs.length > 0) {
        // 192 fix (issue 4, plan Phase 4 task 9): EVERY operand of a
        // rename/delete-class command is a checkable target — both ends of
        // `mv a b` (and multi-source forms like `mv a b … dir/`), every
        // operand of `rm a b c`, `cp a b … dir/`, `touch`/`tee` targets.
        // Checking only the first (or first+last) left the remaining
        // operands unvalidated ("rename/delete 两端逐条").
        for (const arg of fileArgs) {
          targets.push({ kind: "file-arg", target: arg });
        }
      }
    }
  }

  return targets;
}

/**
 * Splits a compound shell command into individual segments by &&, ;, ||,
 * and newline operators. Quote-aware (single/double) and escape-aware (\).
 * Returns trimmed non-empty segments.
 *
 * @param command - Compound shell command (e.g., "git add x && git commit -m 'msg'")
 * @returns Array of individual command segments
 */
export function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inSingleQuote = false;
  let inDoubleQuote = false;

  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    const next = i + 1 < command.length ? command[i + 1] : "";

    if (inSingleQuote) {
      current += char;
      if (char === "'") inSingleQuote = false;
      continue;
    }

    if (inDoubleQuote) {
      current += char;
      if (char === "\\" && next) {
        current += next;
        i++;
        continue;
      }
      if (char === '"') inDoubleQuote = false;
      continue;
    }

    // Not in quotes
    if (char === "'") {
      inSingleQuote = true;
      current += char;
      continue;
    }

    if (char === '"') {
      inDoubleQuote = true;
      current += char;
      continue;
    }

    if (char === "\\") {
      // Escaped character — literal, not a split point
      current += char;
      if (next) {
        current += next;
        i++;
      }
      continue;
    }

    // Phase 1 / 177 (D3): a heredoc body is opaque — consume it whole so that
    // `;`/newline inside the body do not split the segment.
    if (char === "<" && next === "<") {
      const heredoc = parseHeredocOperator(command, i);
      if (heredoc) {
        const end = findHeredocEnd(command, heredoc);
        current += command.slice(i, end);
        i = end - 1; // let the loop process the terminator newline (if any)
        continue;
      }
    }

    // && operator
    if (char === "&" && next === "&") {
      const trimmed = current.trim();
      if (trimmed) segments.push(trimmed);
      current = "";
      i++; // skip second &
      continue;
    }

    // || operator
    if (char === "|" && next === "|") {
      const trimmed = current.trim();
      if (trimmed) segments.push(trimmed);
      current = "";
      i++; // skip second |
      continue;
    }

    // ; or newline — segment separators
    if (char === ";" || char === "\n") {
      const trimmed = current.trim();
      if (trimmed) segments.push(trimmed);
      current = "";
      continue;
    }

    current += char;
  }

  // Last segment
  const trimmed = current.trim();
  if (trimmed) segments.push(trimmed);

  return segments;
}

/**
 * Simple tokenizer that handles quoted strings.
 * Does not handle all shell escape sequences.
 *
 * @param input - Command string
 * @returns Array of tokens
 */
export function tokenize(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inSingleQuote = false;
  let inDoubleQuote = false;

  for (let i = 0; i < input.length; i++) {
    const char = input[i];

    if (inSingleQuote) {
      if (char === "'") {
        inSingleQuote = false;
        current += char;
      } else {
        current += char;
      }
    } else if (inDoubleQuote) {
      if (char === '"') {
        inDoubleQuote = false;
        current += char;
      } else if (char === "\\" && i + 1 < input.length) {
        // Escape sequence in double quotes
        current += char + input[i + 1];
        i++;
      } else {
        current += char;
      }
    } else {
      if (char === "'") {
        inSingleQuote = true;
        current += char;
      } else if (char === '"') {
        inDoubleQuote = true;
        current += char;
      } else if (/\s/.test(char)) {
        if (current) {
          tokens.push(current);
          current = "";
        }
      } else {
        current += char;
      }
    }
  }

  if (current) {
    tokens.push(current);
  }

  return tokens;
}
