---
name: review
description: Code‑Review Expert‑Review the implementation against the plan
userInvocable: false
disable-model-invocation: true
---

> Read and follow [review-loop-contract.md](.pi/references/review-loop-contract.md) (sections 2-4 and 8).

## workflow
1. **Parse Input**: The task description carries the target commit document path (`docs/design/{reqBase}_Develop_Commit.md`); read that exact file. Your report MUST be written to the `Expected report` path given in the prompt.
2. Read `{file}_Develop_Commit.md`. Terminate review and output "Missing plan document, please supplement" if `plan doc` is absent; terminate review and report error if `commit id` is missing.
3. Read references inside `{file}_Develop_Commit.md`
   - `plan doc`: Read and understand the plan
   - `commit id`: Perform review based on dev commit id or fix commit id
4. Complete review per steps below
5. **Verification budget**: run the stage-scoped tests of the reviewed commit range every round; when the round's findings leave `Open blocking: 0` (the round that will PASS), run the FULL test suite once before finalizing the report and cite the project's command and result as `Evidence` — [sop.md](.pi/references/sop.md) §Verification Budget.

### 0. Follow YAGNI Principle for Plan Implementation‑Code Restraint & Reflection
Follow [antipatterns.md](.pi/references/antipatterns.md) and the ladder: reuse existing code > standard library > existing dependencies > minimal new code.
Detect over‑generation via the smell table and anchors there; report findings as **Medium sincere suggestions per §7, never blocking**.

### 1. Scope Compliance
‑ Check whether changes from dev/fix commit id in `{file}_Develop_Commit.md` contain unexpected modifications to files unrelated to plan; mark severity as `High` if found.
‑ Note: Ignore historical incremental changes not included in commit diff during review.
‑ Check whether new files are explicitly specified in plan document; mark as `Medium` if not defined in plan.

### 2. Type & Null‑Safety
<!-- Template-TODO: replace with project review rules — replace `{stack}` with the project stack (e.g. `frontend_ts` / `java`), then remove this marker -->
‑ Project‑specific type rules: refer to [{stack}_code_spec.md](.pi/references/{stack}_code_spec.md).
‑ Rules below are general template defaults with no spec counterpart and stay inline:
‑ **No raw types**: Type parameters must be specified for generic classes.
‑ **Proper nullable handling**: Explicit null handling (early return, default value, assertion) is required for potentially‑null return values; direct unchecked usage is forbidden.
‑ **NonNull check for public‑method arguments**: Critical input arguments of core public entry methods shall be checked for `null` / empty values.

### 3. Regression & Side‑Effect Detection
‑ **Method signature compatibility**: Modified public/protected method signatures must be compatible with all call‑sites.
<!-- Template-TODO: 替换为项目特有的回归检测规则（如 ORM 实体变更、定时任务调度影响等） -->

### 4. Code Quality
‑ **Overlong function**: Mark `Medium` when single method exceeds 100 lines without strong coupling justification.
‑ **Poor naming**: Mark `Low` for neutral variable/method names without clear business semantics.
‑ Single‑item failure in batch processing shall not abort the whole batch.
‑ Remaining quality rules (boundary checks, `catch` error‑level logging with explicit inputs and stack trace, DRY): see [{stack}_code_spec.md](.pi/references/{stack}_code_spec.md); classify severity per §7.
<!-- Template-TODO: replace with project-specific code-quality rules — replace `{stack}` with the project stack (e.g. `frontend_ts` / `java`), then remove this marker -->

### 5. Logging Specification
<!-- Template-TODO: replace with project review rules — replace `{stack}` with the project stack (e.g. `frontend_ts` / `java`), then remove this marker -->
‑ Project logging rules: see [{stack}_code_spec.md](.pi/references/{stack}_code_spec.md); classify severity per §7.

### 6. Configuration Security
<!-- Template-TODO: replace with project-specific configuration-security rules — replace `{stack}` with the project stack (e.g. `frontend_ts` / `java`), then remove this marker -->
‑ Project configuration-security rules: see [{stack}_code_spec.md](.pi/references/{stack}_code_spec.md); classify severity per §7.

### 7. Output Format Issue / Severity / Improvement Suggestion
1. Severity definition
   - **Blocker**:
     - Missing phase defined in plan
     - Memory leak, OOM
   - **High**:
     - Tasks defined in plan document are not fully implemented
   - **Medium**:
     - Incomplete logic coverage against plan
     - Unclear implementation boundary, complex hard‑to‑maintain code
     - Potential functional impact under partial scenarios
     - Over‑generation smell (see [antipatterns.md](.pi/references/antipatterns.md)): a finding MUST carry the named smell + Evidence (file/line) + a concrete refactoring technique + expected benefit; anchors are judgment signals — a split suggestion backed only by line count without mixed‑responsibility evidence is unqualified
   - **LOW**:
     - Non‑functional issues
     - Format, naming, style, readability concerns only
2. Mark **Blocker**, **High**, **Medium** items as `To‑Fix` or `待修复`; LOW items require no fixes.
3. Report contract: the issue schema, the verdict gate and the cross-round
   ledger are defined by [review-loop-contract.md](.pi/references/review-loop-contract.md) §2–§4 (issue
   fields, stable `CR-<round>-<n>` ids, `## Issue Ledger` restatement, blocking
   set) — do not restate them here. Project-specific additions only:
   - Every issue that RE-APPEARS from the previous round's report is marked `new`/`regression` in its 改进建议 (a regression MUST carry Evidence: the exact failing command/assertion the earlier round already accepted)
   - Declare your review SCOPE in the report: `Scope for this round: <commit range + files reviewed>`; out-of-scope edits you notice are reported as `scope_violation` (severity High with section/line Evidence)

### 8.1 Review Output Directory: `{reviewDir}`
0. **Path convention**: Never write business deliverables under `{auditDir}/` (plugin-internal artifacts only); use user-visible paths such as `{designDir}/`.
1. File naming rule: `Code_Review_{reqBase}_Develop_Commit_{index}.md` (contract §8)
   - `{reqBase}`: requirement base name — the requirement document's base name, i.e. the plan file name with the trailing `_Plan` marker stripped
   - `{index}`: Review round number, starting from 1; it MUST equal the `<round>` value inside the issue ids (`CR-<round>-<n>`)
   - Example: plan `{designDir}/230_Feat_Plan.md` → `{reviewDir}/Code_Review_230_Feat_Develop_Commit_1.md`
   - The `Expected report` path given in the prompt takes precedence when the orchestrator carries an explicit path
2. Strictly follow the content template. Output type‑safety, regression‑side‑effect detection issues via template if found. If no issues exist, briefly summarize review scope inside `Summary`.
3. Read [review_report_template.md](.pi/references/review_report_template.md) and follow its report format.
4. End the report with these two fixed lines so the orchestrator can evaluate gates 1 and 2 (contract §6):
   - `Open blocking: <n>` — the number of ledger rows with status `open` and severity Blocker/High
   - `Open ids: <id,...|None>`

### 9. not commit review doc
1. All review‑related documents and templates shall be stored locally; no commit required.
