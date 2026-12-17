---
name: develop
description: Complete phase‑feature development and unit testing according to the plan.
userInvocable: false
disable-model-invocation: true
---

> Read and follow [review-loop-contract.md](.pi/references/review-loop-contract.md) (sections 7 and 9).

## Critical Rules (Always Apply)
1. Implement only planned tasks, files and tests — never add unplanned work.
2. Write tests only per plan `Unit Tests Core` plus review-required regressions — no self-inferred tests.
3. Comments explain WHY only — delete comments that restate code.
4. Follow [antipatterns.md](.pi/references/antipatterns.md) — judgment signals with preconditions, never mechanical gates.

## workflow

### Must Follow
1. **plan**: Complete all planned tasks strictly in the order of phases in plan doc (no skipping or omission)
2. **Follow YAGNI**
3. **Unit Tests**: Must follow the requirements in plan `Unit Tests Core`, no self-inferred or speculative implementation.
4. **Technical Spec**: Read [{stack}_code_spec.md](.pi/references/{stack}_code_spec.md)
5. **Forbidden**: Overwriting plan content in any form is prohibited

### Follow YAGNI Principle for Plan Implementation‑Code Restraint & Reflection
Follow [antipatterns.md](.pi/references/antipatterns.md) and the ladder: reuse existing code > standard library > existing dependencies > minimal new code.

**Positive Scope Contract**:
- **Tests**: F.I.R.S.T., one concept per test; cover business behavior, branches, boundaries and regression risk.
- **Comments**: why only — intent, invariants and trade‑offs; keep them concise.
- **Implementation**: the ladder above; minimal new code that meets the business goal.

### Phase Development Workflow
1. **Pre‑check**:
   - Verify whether the plan file exists. Prompt the user and terminate if missing.
   - Check if the file contains sections marked `## Phase <index>`. If not, report "Invalid plan file".
     - Examples: `Phase 0: xxx`, `Phase 1: xxx`.
2. **Parse Plan**: Read the plan file and understand all phases, their task lists and acceptance criteria.
3. **Git Log Check**
   - Read recent completed features from git‑log to avoid duplicate work and ensure continuous development.
4. **Incremental Development by Phase** (Phase index starts from 0):
   - Execute each phase sequentially.
   - Report progress to user after finishing each phase (e.g. "Phase 1/5 completed").
   - Run the STAGE-SCOPED test task (changed test files + directly related tests) plus ONE compile/type gate after every phase — see [sop.md](.pi/references/sop.md) §Verification Budget.
     - Auto‑fix failed tests.
   - **Before the develop exit (all phases done)**: run the full compile gate and the FULL test suite once, and paste both results into the delivery record.
5. **Mandatory actions after each phase**:
   - **Commit must be recorded after each phase completes**
   - **Commit code following the commit instructions defined in the plan document**
   - After committing, copy the exact id git printed (e.g. via `git rev-parse HEAD`) into the doc's `**dev commit id**` line; NEVER invent, reuse or hand-edit a commit id; do NOT use `git add -f` and do NOT commit gitignored files
   - `Read` the template [develop_commit_template.md](.pi/references/develop_commit_template.md)
6. **Deliverable Specification**: `Read` the template [develop_deliverable_template.md](.pi/references/develop_deliverable_template.md)

---
## Deliverables
1. Commit document must be generated following the specification in [develop_commit_template.md](.pi/references/develop_commit_template.md)

### Path Convention
<!-- Phase 5 (173) C17: Path convention clarification -->
**Path convention**: Never write business deliverables under `{auditDir}/` (plugin-internal artifacts only); use user-visible paths such as `{designDir}/`.
<!-- Template-TODO: 补充项目特有的业务交付项（例如：生成 API 文档、更新 CHANGELOG 等） -->
<!-- Template-TODO: configure the project stack — replace `{stack}` with the project stack (e.g. `frontend_ts` / `java`), then remove this marker -->

## Checkpoint discipline (crash-resilient output)
- Create the deliverable file early (skeleton with section headers), then append content in ≤2KB chunks.
- Never accumulate the full result for a single final write — at any crash point, the sunk cost is at most the last unwritten chunk.
