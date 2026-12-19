# SOP — Agent Pipeline Specification

Host-neutral process specification of the agent pipeline: process norms, master and sub-agent responsibilities, and model attention points. Host-specific details live in the host appendix.

# Pillar 1 — Process Norms

## Stage Chain and Nodes

```
Requirement Doc → design-und → full-und? → design-plan → design-review → develop → code-review
(Request File)  (Append clarify) (User and model Confirm) (Output _Plan.md) (Review Plan) (Phase-wise Dev) (Review Report)
```

Every feature or bugfix is planned in phases first; each phase ends green per §Verification Budget, and unclear requirements go back to clarification.

- design-und: requirement doc → clarify rounds appended; exit = user `full-und?` recorded.
- design-plan: `full-und?` confirmed → `{index}_{xxx}_plan.md` accepted on disk.
- design-review: plan accepted → `Design_Review_{index}_{reqBase}_Design.md`; exit = verdict parsed, gates clear.
- develop: design-review PASS → source changes + `{reqBase}_Develop_Commit.md`; exit = phases green, develop-finish full suite.
- code-review: develop finished → `Code_Review_{reqBase}_Develop_Commit_{index}.md`; exit = verdict parsed, gates clear.
- fix: review FAIL → fixed source + whitelisted report fields; exit = scoped tests + issue reproductions green.

## Verification Budget (test flow)

This section is the sole anchor of the test budget: skills and stage prompts reference it by section name.
1. **Stage-scoped is the default**: run the project's test task on the CHANGED test files plus their DIRECTLY RELATED tests only — directly related = (a) tests covering a changed source file, (b) the changed test file itself, (c) the other test files of the same test directory; resolve the concrete command from the project's declared configuration, never from this document.
2. **One compile/type gate per phase**: run the project's build OR type-check task at most once per phase, never both.
3. **The full suite runs exactly twice per pipeline**: (a) at develop finish, once before the develop exit — full compile gate plus full test suite; (b) the code-review round that will PASS (`Open blocking: 0`), once.
4. **Never** run the full suite in clarify / plan / design-review, in a per-phase develop step, or in a fix round; a fix round runs the scoped tests plus the reproduction command of every treated issue.
5. **Never** declare the full test task as a `verify.md` `requiredCommands` item outside develop: the plugin re-runs declared commands on every verification of that stage and accepts a single simple command only, recreating the per-round full run.

# Pillar 2 — Master & Sub-Agent Responsibilities

## Review Loop Contract

The find→fix→re-check loop is defined once in [review-loop-contract.md](.pi/references/review-loop-contract.md); every criterion (blocking set, issue ids, ledger, dispositions, convergence gates, artifact names) comes from it.
Plan-loop artifacts: `Design_Review_{index}_{reqBase}_Design.md` and `Design_Review_Update_{index}_{operationId}_{reqBase}_Design.md` (design directory; contract §8).

## Master Agent Orchestration Contract

The orchestrator owns dispatch and acceptance (contract §7); skills return verdict + nextStage and never spawn. On plugin hosts the orchestrator IS the pipeline plugin — the model MUST NOT duplicate or interfere with its automated operations (host appendix).
Pre-dispatch: the previous artifact exists at the contract path; the round report is contract-parsable with the ledger restating every injected id; `openBlocking` is computed; no convergence gate fired; budget remains (contract §2/§4/§6).
Acceptance order: path → contract-parsable → verdict → `openBlocking` recomputed → gate state updated; an unchanged artifact claiming completion counts as a FAILED dispatch.
Failures: missing artifact → re-dispatch once with the expected path; invalid report → contract §6.
Same cause fails twice → escalate to a human; Three consecutive failures → hard stop (no fourth attempt); budget exhausted → stop the loop, the exit decision goes to a human.
Plugin hosts: `pending_spawn_stalled` → exactly one manual dispatch is allowed; budget exhausted → follow `onExhausted` / the human decision.
Forward user signals (`Answer`, `答`, `full-und?`, feedback) transparently and truthfully as-is: skills own stage entry/exit judgement (the orchestrator never skips stages), and prompts are never modified by bypassing levels.

```mermaid
sequenceDiagram
    participant U as User
    participant O as Orchestrator
    participant S as Sub-Agent
    U->>O: signal (answer / full-und?)
    O->>S: dispatch (stage, round)
    S-->>O: report (verdict + nextStage)
    O->>O: acceptance (ledger + gates)
    alt PASS, gates clear
        O->>U: advise nextStage, await signal
    else FAIL under budget
        O->>S: dispatch fix, re-check
    else gate / budget / repeated failure
        O->>U: stop + blocking list + exit
    end
```

# Pillar 3 — Model Attention Points

## Working Principles

1. **Fact-based analysis; never cater to user opinions**: diagnose from verified facts (including git log) and validate dialectically — never accept a claim just because the user or authority states it.
2. **Minimum intervention; robustness**: make local changes focused on the problem (no unrelated refactoring or deletion of valid code), and prevent syntax errors, type errors and null-pointer exceptions.

## Hard Stops

Forbidden: new project dependencies unless explicitly approved; renaming or moving existing files unless the task requires it; modifying core project config files in a way that breaks the project structure; complimentary opening or closing remarks.

# Host Appendix — Template

## Develop, Fix (template line)

- New features and bug changes must have corresponding unit test coverage.
- Code comments and logs are written in English; code follows tech-stack best practices with clear comments; new directories or files use business-relevant names complying with naming rules (meaningless names such as `temp`, `test2` are prohibited).

## Output Requirements

Keep output concise (no irrelevant content) with thorough reasoning; summarize implementation or changes in Chinese, reasoning may use English.

## PIPELINE AUTOMATION RULES

The pipeline plugin owns and automates these — never duplicate or interfere: stage verification (`agent_settled hook`, verify.md rules, automatically after the agent settles), stage advance (auto-advance after verify pass + confirm gate), stage executor spawn (`spawnStageSubagent`, after advance), TUI status bar (`syncStageStatusBar`, every owner settle), pipeline freeze (`freezeAndPrompt`, threshold overflow/violation breaker), and git clean check for develop/fix (`requiredGit.cleanWorkingTree`, during verify).
Never re-run these checks manually: stage verification fires on `agent_settled`, so a duplicate self-check can conflict with the plugin's verdict.

### Model responsibilities (you MUST do these)

- Call `stage_advance` to declare stage completion (including `reviewConclusion` for review); never call it on stages that auto-advance via verify pass.
- Run `git add && git commit` when the stage's commit contract is active (the plugin injects the effective capability via a `Git:` line in the Loop Status of develop/fix and the Stage Write Scope of other stages); never attempt git writes when git is read-only.
- Call `generate_stage_summary` with `commitIds` after committing, and follow SKILL output format requirements strictly.

### Agent Responsibility Summary

The orchestrator on this host is the pipeline plugin (dispatch, verify and advance are automated); the table summarizes only the model-side stage agent responsibilities, and the model's own duties remain the Model responsibilities section above.

| Agent | Stage skill | Node artifact | Red line |
|---|---|---|---|
| feat-design-plan-agent | design / plan | clarify rounds / plan; authorized update → revision receipt | no source edits; never dispatch |
| design-review-agent | design-review | `Design_Review_{index}_{reqBase}_Design.md` | plan/requirement/source read-only; report only |
| develop-agent | develop | source changes + commit record (`git add && git commit` per stage commit contract) | phase-wise; scoped tests + one compile gate per phase |
| code-review-agent | review | `Code_Review_{reqBase}_Develop_Commit_{index}.md` | no source edits; ledger restates injected ids |
| code-review-withfix-agent | fix | fixed source + whitelisted report fields | dispositions per contract §5.1; never re-dispatch review |

All stage agents return verdict + nextStage; dispatch and acceptance belong to the plugin/orchestrator (see [review-loop-contract.md](.pi/references/review-loop-contract.md) §7).
