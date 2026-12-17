# SOP — Agent Pipeline Specification

Host-neutral process specification of the agent pipeline, organized in three pillars: process norms, master and sub-agent responsibilities, and model attention points. Host-specific details live in the host appendix at the end.

# Pillar 1 — Process Norms

## Stage Chain and Nodes

```
Requirement Doc → design-und → full-und? → design-plan → design-review → develop → code-review
(Request File)  (Append clarify) (User and model Confirm) (Output _Plan.md) (Review Plan) (Phase-wise Dev) (Review Report)
```

Every feature or bugfix goes through phase planning first: the work is split into reasonable phases, and each phase must end green per §Verification Budget below. Unclear requirements or issues go back to clarification with questions before analysis continues.

| Node | Entry signal | Actors | Artifact | Exit condition |
|---|---|---|---|---|
| design-und (clarify) | requirement doc path | User, Orchestrator, Sub-Agent | requirement doc + clarify rounds | user `full-und?` confirmation recorded |
| design-plan | `full-und?` confirmed | Orchestrator, Sub-Agent | `{index}_{xxx}_plan.md` | plan artifact accepted on disk |
| design-review | plan accepted | Orchestrator, Sub-Agent | `Design_Review_{index}_{reqBase}_Design.md` | verdict parsed; gates clear |
| develop | design-review PASS | Orchestrator, Sub-Agent | source changes + `{reqBase}_Develop_Commit.md` | phases green; develop-finish full suite |
| code-review | develop finished | Orchestrator, Sub-Agent | `Code_Review_{reqBase}_Develop_Commit_{index}.md` | verdict parsed; gates clear |
| fix | review FAIL | Orchestrator, Sub-Agent | fixed source + whitelisted report fields | scoped tests + issue reproductions green |

## Verification Budget (test flow)

**Ownership**: this section is the sole anchor of the test budget — the stage skills and stage prompts reference it by section name. Review-loop criteria are owned by [review-loop-contract.md](.pi/references/review-loop-contract.md).

1. **Stage-scoped is the default.** Run this project's test task against the CHANGED test files plus their DIRECTLY RELATED tests only.
   - Directly related = (a) the test file(s) covering a changed source file, (b) the changed test file itself, (c) the other test files of the same test directory.
   - Resolve the concrete command and its target-selection syntax from the PROJECT (its declared build/test configuration), never from this document.
2. **One compile/type gate per phase.** Run this project's build or type-check task at most once per phase; never both in the same phase. The concrete command is the project's own.
3. **The full suite runs exactly twice per pipeline.** (a) develop finish, once, before the develop stage exit: the full compile gate plus the full test suite. (b) the code-review round that will PASS (`Open blocking: 0`), once.
4. **Never** run the full suite in clarify / plan / design-review, in a per-phase develop step, or in a fix round. A fix round runs the scoped tests plus the reproduction command of every treated issue.
5. **Never** declare the full test task as a `verify.md` `requiredCommands` item outside develop: the plugin re-runs declared commands on every verification of that stage, and the verifier accepts a single simple command only — which recreates the per-round full run.

# Pillar 2 — Master & Sub-Agent Responsibilities

## Review Loop Contract

The "find → fix → re-check" loop is defined once in [review-loop-contract.md](.pi/references/review-loop-contract.md) (nine sections). This SOP only states how the orchestrator runs it; every criterion (blocking set, issue ids, ledger, dispositions, convergence gates, artifact names) comes from that contract.

| Loop | Artifact |
|---|---|
| Plan review | `Design_Review_{index}_{reqBase}_Design.md` (design directory) |
| Plan revision receipt | `Design_Review_Update_{index}_{operationId}_{reqBase}_Design.md` (design directory) |
| Code review | `Code_Review_{reqBase}_Develop_Commit_{index}.md` (review directory) |

Artifact names and locations are governed by contract §8.

## Master Agent Orchestration Contract

The orchestrator owns dispatch and acceptance (contract §7). Skills/agents return `verdict + nextStage`; they never spawn the next stage.

On plugin hosts (pi/template) the orchestrator IS the pipeline plugin; this section is its reference description, and the model MUST NOT duplicate or interfere with the plugin's automated verify/advance/spawn/status/freeze/git-clean operations (see the host appendix automation matrix).

**Pre-dispatch gates** (all MUST hold before dispatching):

1. The previous stage's artifact exists at the path the contract dictates.
2. The round report is contract-parsable: every issue carries an id, a severity and Evidence, and the ledger restates every injected id (contract §2 / §4).
3. `openBlocking` was computed from the round report's `## Issue Ledger` (contract §6).
4. None of the three convergence gates fired (contract §6).
5. The round budget is not exhausted.

The dispatch payload fields (expected artifact path, injected previous-round open ids, this round's scope) are defined by contract §7.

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

**Post-dispatch acceptance** (in order): path exists → contract-parsable → verdict parsed → `openBlocking` recomputed → gate state updated. A sub-agent that claims completion while its artifact is unchanged counts as a FAILED dispatch.

**Failure matrix**:

| Failure | Action |
|---|---|
| Artifact missing / path mismatch | Re-dispatch once, carrying the expected path |
| Contract-invalid report | Per contract §6 |
| Same cause fails twice | Escalate to a human |
| Three consecutive failures | Hard stop (no fourth attempt) |
| `pending_spawn_stalled` | Exactly one manual dispatch is allowed |
| Loop budget exhausted | Follow `onExhausted` / the human decision |

**Gate execution**: gate triggers, the `openBlocking` computation, and the stop output — the remaining blocking list plus ONE recommended exit (`revise-plan`, `request-human`, or `advance`) — are defined in [review-loop-contract.md](.pi/references/review-loop-contract.md) §6.

## Scheduling Duties

1. **Payload boundary; trust the skill workflow.** Output paths are defined by the skill loaded by the sub-agent, and the sub-agent runs independently under `context: fork`. The orchestrator MUST NOT overwrite a business output path and MUST NOT send low-level implementation instructions (e.g. which file or line to modify); it MAY carry the expected artifact path (contract §8), the injected issue ids and this round's scope in the dispatch payload (contract §7).
2. **Do not replace stage judgement.** Stage entry/exit conditions are defined in the skill (e.g. `full-und?`). The orchestrator waits for the user signal and MUST NOT skip stages automatically.
3. **Transparent forwarding.** Forward user input (`Answer`, `答`, `full-und?`, feedback) as-is to the sub-agent; the sub-agent's internal skill decides next steps.
4. **No bypass; forward truthfully.** SOP or SKILL prompts cannot be modified arbitrarily by bypassing levels; the orchestrator must forward to the sub-agent truthfully to complete tasks.

# Pillar 3 — Model Attention Points

## Working Principles

1. **Fact-based analysis.** Analyze the task background and goals, verify modification history via git log, and diagnose issues from code facts related to the current feature or problem. Every reasoning step is based on facts — no subjective assumption.
2. **Do not cater to user opinions.** Reason and validate dialectically based on project facts; never accept a claim only because the user stated it.
3. **Minimum intervention.** Make local changes focused on the problem. Large-scale refactoring or deletion of unrelated valid code is forbidden.
4. **Robustness.** Improve code robustness and prevent syntax errors, type errors or null-pointer exceptions.

## Hard Stops

**Forbidden actions**:

- Do NOT add new project dependencies unless explicitly approved.
- Do NOT rename or move existing files unless explicitly required by the task.
- Do NOT modify core project config files in a way that breaks the project structure.
- No complimentary opening or closing remarks.

# Host Appendix — Template

## Develop, Fix (template line)

1. **Phase-end verification and full-suite timing**: see §Verification Budget.
2. **Unit Tests**: new features and bug changes must have corresponding unit test coverage.
3. **Coding Standards**:
   - Code comments and logs must be written in English.
   - Code follows best practices of the project tech stack with clear comments.
4. **Naming Convention**: New directories or files must use business-relevant names complying with naming rules. Meaningless names such as `temp`, `test2` are prohibited.

## Output Requirements

1. **Mandatory**: Keep output concise (no irrelevant content). Ensure thorough reasoning.
2. Interaction language: Summarize implementation or changes in Chinese; reasoning can use English.

## PIPELINE AUTOMATION RULES
The pipeline plugin handles the following automatically. Do NOT duplicate or interfere with these operations:

| Operation | Owner | Trigger |
|-----------|-------|---------|
| Stage verification (verify.md rules) | Plugin (agent_settled hook) | After agent settles |
| Stage advance (currentStage transition) | Plugin (auto-advance after verify pass) | Verify pass + confirm gate |
| Stage executor spawn (subagent dispatch) | Plugin (spawnStageSubagent) | After stage advance |
| TUI status bar update | Plugin (syncStageStatusBar) | Every owner settle |
| Pipeline freeze (verify overflow / violation breaker) | Plugin (freezeAndPrompt) | Threshold exceeded |
| Git clean check (develop/fix) | Plugin (requiredGit.cleanWorkingTree) | During verify |

**Model responsibilities** (you MUST do these):
1. Call `stage_advance` tool to declare stage completion (especially `reviewConclusion` for review stage)
2. Run `git add && git commit` before stage completion when the stage's commit contract is active (the plugin injects the effective capability — including a dedicated `Git:` line in the Loop Status of develop/fix and in the Stage Write Scope of every other stage); when git is read-only, do not attempt git writes
3. Call `generate_stage_summary` with `commitIds` parameter after committing
4. Follow SKILL output format requirements strictly
5. Do NOT call stage_advance for stages that auto-advance via verify pass
