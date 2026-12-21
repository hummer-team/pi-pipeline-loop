# SOP — Agent Pipeline Specification

Host-neutral process specification of the agent pipeline: process norms, master and sub-agent responsibilities, and model attention points. Host-specific details live in the host appendix.

# Pillar 1 — Process Norms

## Stage Chain and Nodes
```
Requirement Doc → design-und → full-und? → design-plan → design-review → develop → code-review
(Request File)  (Append clarify) (User and model Confirm) (Output _Plan.md) (Review Plan) (Phase-wise Dev) (Review Report)
```

Every feature or bugfix is planned in phases first; each phase ends green per §Verification Budget, and unclear requirements go back to clarification. Node artifact names live in the Agent Responsibility Summary table (host appendix) and in the Review Loop Contract section.

- design-und: requirement doc → clarify rounds appended; exit = user `full-und?` recorded.
- design-plan: `full-und?` confirmed → plan accepted on disk.
- design-review: plan accepted → review report; exit = verdict parsed, gates clear.
- develop: design-review PASS → source changes + develop commit record; exit = phases green, develop-finish full suite.
- code-review: develop finished → review report; exit = verdict parsed, gates clear.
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
The orchestrator owns dispatch and acceptance (contract §7); skills return verdict + nextStage and never spawn. On plugin hosts the orchestrator IS the pipeline plugin — the model MUST NOT duplicate or interfere with its automated operations (host appendix). The failure table and the acceptance checklist below are orchestrator-owned: on plugin hosts a missing or invalid artifact triggers plugin corrective feedback that wakes the SAME stage agent, so the model MUST NOT re-dispatch, escalate or re-run acceptance itself — the one-shot manual dispatch authorized by the stalled-spawn row below is the only exception.
Pre-dispatch: the previous artifact exists at the contract path; the round report is contract-parsable with the ledger restating every injected id; `openBlocking` is computed; no convergence gate fired; budget remains (contract §2/§4/§6).
Acceptance checklist (orchestrator-owned; plugin-executed on plugin hosts):
- A1 path is the expected contract path
- A2 artifact is contract-parsable with the ledger restating every injected id
- A3 verdict is present
- A4 `openBlocking` recomputed from the issue ledger
- A5 gate/budget state updated
- A6 an unchanged artifact claiming completion is a FAILED dispatch

| Failure | Action | Human |
|---|---|---|
| Missing artifact | Re-dispatch once with the expected path | No |
| Invalid report | Contract §6 | Per contract |
| Same cause fails twice | Escalate | Yes |
| Three consecutive failures | Freeze at the configured consecutive-failure budget (`maxLoops` / `maxVerifyAttempts`, factory default 3) and open the human decision menu (resume / skip / rollback / restart / abort / choose stage); a passing test resets the counter — not an irreversible stop | Yes (decision menu) |
| Budget exhausted or convergence gate fired | End the loop + blocking list + exit per the configured exit policy (auto-job `onExhausted`: advance / await-human / stop / drain, auto-job loop default advance; the manual track has no configured exit policy and always freezes to the human decision menu) | Auto-job: No for advance, Yes for other exits; manual track: Yes |
| Plugin hosts: `pending_spawn_stalled` | Exactly one manual dispatch is allowed | No |

Forward user signals (`Answer`, `答`, `full-und?`, feedback) transparently and truthfully as-is: skills own stage entry/exit judgement (the orchestrator never skips stages), and prompts are never modified by bypassing levels.

# Pillar 3 — Model Attention Points
**Hard Rules** (forbidden): new project dependencies unless explicitly approved; renaming or moving existing files unless the task requires it; modifying core project config files in a way that breaks the project structure; skipping a gate or acceptance step; any stage agent dispatching the next stage (contract §7).
**Guidelines**:
- Fact-based analysis; never cater to user opinions: diagnose from verified facts (including git log) and validate dialectically — never accept a claim just because the user or authority states it.
- Minimum intervention; robustness: make local changes focused on the problem (no unrelated refactoring or deletion of valid code), and prevent syntax errors, type errors and null-pointer exceptions.
- Style: no complimentary opening or closing remarks.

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
| feat-design-plan-agent | design / plan | clarify rounds / `{index}_{xxx}_plan.md`; authorized update → revision receipt | no source edits; never dispatch |
| design-review-agent | design-review | `Design_Review_{index}_{reqBase}_Design.md` | plan/requirement/source read-only; report only |
| develop-agent | develop | source changes + `{reqBase}_Develop_Commit.md` (`git add && git commit` per stage commit contract) | phase-wise; scoped tests + one compile gate per phase |
| code-review-agent | review | `Code_Review_{reqBase}_Develop_Commit_{index}.md` | no source edits; ledger restates injected ids |
| code-review-withfix-agent | fix | fixed source + whitelisted report fields | dispositions per contract §5.1; never re-dispatch review |

All stage agents return verdict + nextStage; dispatch and acceptance belong to the plugin/orchestrator (see [review-loop-contract.md](.pi/references/review-loop-contract.md) §7).
