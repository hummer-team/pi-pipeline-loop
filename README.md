# @liguobig/pi-pipeline

> A pipeline plugin for [pi agent](https://github.com/earendil-works/pi): an 8-stage quality loop, 7 commands, and two modes — human-machine collaboration and unattended autojob runs.

If you are looking for an engineering-grade pipeline-loop development plugin, this one is worth trying. It is built from real engineering practice and is deliberately demanding: it requires you to think through and explore solutions together with the model, instead of slipping into lazy thinking. The plugin provides an autojob mode for unattended runs — use it once you are confident enough in your solution. There is a prerequisite: a solid understanding of software engineering principles; without that background, working through problems with the plugin can be difficult.

---

## Workflow

```
┌─────────┐   ┌─────────┐   ┌──────┐   ┌───────────────┐   ┌─────────┐   ┌────────┐       ┌─────┐
│  user   │──▶│ clarify │──▶│ plan │──▶│ design-review │──▶│ develop │──▶│ review │──————▶│ fix │
└────┬────┘   └────┬────┘   └──┬───┘   └──────────┬────┘   └─────────┘   └────┬───┘       └──┬──┘
     │◀─────Loop───┤           │◀───────Loop──────┤                           │◀─────Loop────┤
                                                                                      │
                                                                                      ▼
                                                                                ┌───────────┐
                                                                                │ completed │
                                                                                └───────────┘

```

The quality loop is `review ⇄ fix`: `fix` always returns to `review` for re-verification (it never jumps straight to the terminal state), and `review` is the only stage that routes to `completed`.

`awaiting_human` is a fallback freeze state, not a normal step in the chain: a pipeline that hits a circuit breaker, an exhausted budget or a manual block is frozen there or in `blocked` state until a human decision is made.

| Stage | Responsibility |
|-------|----------------|
| **clarify** | Analyze the requirement, ask clarifying questions and lock the clarified requirement document. |
| **plan** | Design the solution and write the implementation plan, with a human confirmation gate before developing. |
| **design-review** | Optional architecture/plan review inserted between `plan` and `develop`; enabled per project configuration. |
| **develop** | Implement strictly against the plan, phase by phase; deliverable verification gates run before review. |
| **review** | Independent review of the implementation against the requirement and the plan. |
| **fix** | Resolve review findings; loops back to `review` until a pass verdict or the loop budget is exhausted. |
| **completed** | Terminal state — every stage passed its gates. |
| **awaiting_human** | Fallback freeze state — pipeline halted and waiting for a human decision through the decision menu. |

### How stages advance

- **Verification gates**: each stage ships a `verify.md` whose YAML frontmatter declares deliverable rules; when the agent settles, verification runs and a failure wakes the model with the specific failure details instead of advancing.
- **Confirmation gates**: stages with a confirm gate pause for human confirmation (auto / manual / smart policies) with rejection counting and overflow protection.
- **Declaration-driven routing**: the review stage declares pass or fail; fail routes to `fix`, pass enters the confirmation gate, and an undeclared verdict falls back to verification plus manual confirmation.
- **Bounded loops**: the `review ⇄ fix` cycle and every stage retry are bounded by loop budgets; exceeding a budget freezes the pipeline and invokes the decision menu.
- **Summary integrity**: each stage summary carries a content hash, so manual edits outside the pipeline block advancement until the stage is re-entered.

### Freeze and recovery

When a pipeline freezes (`blocked` or `awaiting_human`), tool calls are blocked and stages stop advancing; the decision menu takes over.

| Freeze trigger | Default threshold | Condition |
|----------------|-------------------|-----------|
| `maxLoops` | 3 | Consecutive test failures within one stage |
| `maxVerifyAttempts` | 3 | Verification failures within one stage |
| Write-scope violation bucket | 3 | Rejected writes into protected or out-of-scope paths. Notify-only by default: the bucket keeps counting and emitting hints without freezing. Set `protect.blockedWriteBreaker: "freeze"` to restore freezing; the `git_policy` / `legacy` buckets still freeze at 3, and the destructive-command bucket never freezes. |
| Fast-dismiss counter | 5 | Protect-ask dialogs auto-dismissed within 1.5s when streaming output cancels them |
| `maxLoopCycles` | 5 | Full `review ⇄ fix` round budget |

A frozen pipeline can be handed back to a human through four entry points:

- Automatic popup when a breaker trips (owner session only; child sessions never receive the menu).
- Menu replay when the session is restarted or loaded.
- `/pipeline-start` on a frozen pipeline opens the decision menu in place.
- `/pipeline-resume` opens the menu; `--force-resume` unfreezes directly.

---

## Two Modes

### Human-machine mode

- Start with `/pipeline-start <requirement-doc>` and iterate stage by stage with the model.
- Stage confirmation gates pause the pipeline for human sign-off; the `plan` stage requires explicit confirmation before `develop`.
- Every transition is verified: you see what failed and the model is asked to fix it before the pipeline continues.
- When a pipeline freezes (circuit breaker, verification overflow, budget exhaustion or manual block), the **six-item decision menu** is popped automatically (only in the owner session):
  1. **Resume** — continue from the current stage
  2. **Skip** — jump to the next stage
  3. **Rollback** — return to the previous stage
  4. **Restart & New** — start a new pipeline run, archiving the old one
  5. **Abort & Exit** — abort the pipeline and exit
  6. **Choose stage…** — resume from any stage via a second-level menu
- `/pipeline-resume [--force-resume]` hands a frozen pipeline back to you; `--force-resume` unfreezes directly as an escape hatch.
- Without a UI or in a child session, `/pipeline-resume` keeps the pipeline frozen and only reports the freeze reason — it never silently unfreezes.

### Autojob mode (unattended)

- `/pipeline-auto` picks a job from `docs/jobs/` (only that directory is scanned, not recursively); job files must be named `<name>_loop.yaml|yml`.
- The unattended chain runs `clarify → plan → design-review → develop → review → fix` for each document in the job.
- `tier: assisted` (the default) enforces a passing design-review plus a full comparison; `tier: rule` only runs the rule-driven flow.
- Round budgets and hard-stop conditions bound runs: clarify rounds, design-review and review⇄fix budgets, verification attempts, freeze limits, wall clock and hard-stop reasons are all configured in the job file.
- Job files are read-only inputs: progress is kept in a sidecar under `.pi/auto_pipeline/`, and the job never rewrites its own YAML.
- A job template is deployed at `.pi/auto_job_loop_template.yaml` by `/pipeline-init`.
- Use this mode when you are confident enough in your solution and want the loop to run without you.

---

## Commands

| Command | Description |
|---------|-------------|
| `/pipeline-start <doc>` | Start a new pipeline run. The requirement document `<doc>` is a required argument: it is read and injected into the `clarify` stage. If omitted in an interactive session, a candidate-document picker opens first; cancelling it (or running without a UI) falls back to the required-argument hint `run /pipeline-start <doc_file> start pipeline loop` without initializing any state. On a frozen pipeline, the decision menu opens in place. |
| `/pipeline-init [0\|1\|2]` | Deploy or refresh `.pi/` assets (guide, skills, references, autojob template) and generate per-stage `verify.md` files. `0` = directory setup only, `1` = verify generation only, `2` = template residue check and conflict detection; no argument runs both directory setup and verify generation. |
| `/pipeline-status` | Show the current pipeline state: stage, loop count, verification status, protected paths and write scope. |
| `/pipeline-quit` | Exit the current pipeline, release session-level resources and record the run as `aborted`. |
| `/pipeline-resume [--force-resume] [--human]` | Resume a frozen (`blocked` / `awaiting_human`) pipeline. Opens the decision menu; `--force-resume` bypasses the menu and unfreezes directly; `--human` continues a dead auto job as a human run. Without a UI it stays frozen and only reports the freeze reason. |
| `/pipeline-archive` | TUI-only. Archive or delete design documents and `.pi/audit` logs older than a chosen age (7/3/1 days): threshold → dry-run preview → action → second confirm. |
| `/pipeline-auto [--job <id>] [--next]` | Pick a job from `docs/jobs/<name>_loop.yaml\|yml` and run the unattended chain `clarify → plan → design-review → develop → review → fix`; `--job <id>` selects one job, `--next` continues with the next pending job. |

Notes:

- Commands are only active while a pipeline session exists; `/pipeline-start` is the entry point.
- `/pipeline-resume` only unfreezes `blocked` / `awaiting_human` pipelines. It does not revive completed or aborted runs — use `/pipeline-start` to start again.
- `/pipeline-archive` requires the TUI; it never deletes without a dry-run preview and a second confirmation.

### Start behavior

The `/pipeline-start` command supports three modes, configurable via `startStageMode` in `pipeline_loop.json`:

| Mode | Behavior |
|------|----------|
| `auto` | Default. A fresh document starts at `clarify`; an aborted pipeline resumes at its last stage |
| `confirm` | A resumable aborted pipeline asks whether to resume at the saved stage before proceeding |
| `ask` | Interactive TUI menu with new / resume / spec (stage jump) / cancel options |

---

## Quick Start

1. **Install the plugin package**

   ```bash
   pi install npm:@liguobig/pi-pipeline
   ```

2. **Open pi in your project directory**

   Launch pi agent at the project root where the pipeline assets should live.

3. **Initialize the project**

   ```text
   /pipeline-init
   ```

   This creates `.pi/` and deploys the plugin assets: the Chinese guide, skills, references, the autojob template and the per-stage `verify.md` files.

4. **Start your first pipeline**

   ```text
   /pipeline-start docs/design/<xxx>_Feat.md
   ```

   The requirement document is injected into the `clarify` stage and the pipeline begins.

> **One rule to remember**: without `/pipeline-start`, the plugin does not inject prompts, does not protect files, and does not advance any stage. A pipeline exists only once it is started.

### After the first run

- Inspect state any time with `/pipeline-status`.
- When frozen, answer the decision menu or run `/pipeline-resume`.
- To run unattended jobs, place `<name>_loop.yaml` files in `docs/jobs/` and start `/pipeline-auto`.
- Tune configuration and rules in `.pi/pipeline_loop.json` and the per-stage `verify.md` files; see the guide for all keys.

---

## Key Features

| Feature | Summary |
|---------|---------|
| **Verification rules** | Five rule node types — `requiredFile`, `fileContentPattern`, `requiredCommand`, `requiredGit`, `modelRuntimeResult` — declared in each stage's `verify.md` under `rules` / `groups`; groups are always AND-combined, while `ruleMode` (within a group) and a node's `mode` support `and` / `or`. |
| **Circuit breakers** | `maxLoops`, `maxVerifyAttempts`, `maxLoopCycles`, write-scope violation buckets and rapid-dismiss counters stop runaway loops and freeze the pipeline. |
| **File protection** | Three layers — hardcoded paths (`.pi/`, `.git/`), dynamic `.gitignore` patterns, allow-list exemptions — plus per-stage write whitelists and read-only stage write denials. |
| **Destructive command interception** | Bash commands matching destructive patterns (`rm -rf /`, `sudo`, system paths) are blocked by default or require confirmation when `protect.ask` is enabled. |
| **Git safety** | `git add` / `git commit` are checked against protection rules via dry-run and staged diff; protected paths cannot be staged or committed, even with `-a`. |
| **Crash recovery** | On process restart, an uncleanly terminated pipeline session is detected and automatically reset, covering SIGKILL and terminal force-kill paths. |
| **Audit and diffs** | Plain-text audit logs (one `YYYY-MM-DD HH:mm:ss - [INFO] <event>` line with `key=value` fields per event, rotated daily), per pipeline under `{auditDir}/{pipelineId}/log/` and system-wide under `{auditDir}/system/log/`; prompt snapshot archival; and per-file diff archiving at `{auditDir}/{pipelineId}/step-{n}/loop-{n}/`. |
| **Summary hash integrity** | Every stage summary carries a content hash; manual edits cause a mismatch that blocks advancement until the stage is re-entered. |

---

## Documentation

- **Full usage guide**: `.pi/guide.md` — deployed to your project by `/pipeline-init` (Chinese). Repository source: `src/template/guide.md`.
- The guide is the authoritative reference for configuration (`pipeline_loop.json`), verify rule syntax, protection policies, the decision menu and job YAML keys.
- This README is only a high-level overview; when the two disagree, the guide and the actual runtime behavior are authoritative.
- Source repository: `https://github.com/hummer-team/pi-pipeline-loop`.

### What `/pipeline-init` deploys

| Location | Content |
|----------|---------|
| `.pi/guide.md` | The full Chinese usage guide |
| `.pi/skills/`, `.pi/references/` | Stage skills and references, including one `verify.md` per stage |
| `.pi/auto_job_loop_template.yaml` | Autojob template |
| `.pi/pipeline_loop.json`, `.pi/pipeline_loop_job.json` | Project configuration anchors |

---

All features of this plugin are deeply used in real project development on the author's MacBook. Platforms other than macOS have not been tested.

## License

MIT
