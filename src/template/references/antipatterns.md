# Antipatterns — Over-Generation Restraint Doctrine

> Shared smell vocabulary: develop avoids these, review detects them.
> Grounded in Clean Code / Refactoring. Every threshold below is a JUDGMENT
> SIGNAL with preconditions, never a mechanical gate. Over-splitting is
> itself over-engineering.

## 0. Prohibition list (output)
| Prohibition | Named smell |
| ---- | ---- |
| Avoid empty polite remarks | Generic pleasantries |
| Avoid excessive embellishment | Flowery verbiage |
| Avoid meaningless compliments | Forced praise |
| Avoid lengthy preambles | Unnecessary lead-in |
| Avoid rigid templated output | Template tone |
| Avoid vague and impractical answers | Ambiguous wording |
| Avoid forced concluding elaboration | Forced grandstanding |
| Avoid obscure jargon without context | Cryptic niche terms,e.g: 门禁,张力,心智,孤儿资产等|

## 1. Prohibition list (named smells)

| Prohibition | Named smell |
|---|---|
| Abstraction layer / interface / "future use" hook with no current caller | Speculative Generality |
| Unit tests for behavior-less PO/DTO/pure data carriers | Data Class / Lazy Element (tests target behavior) |
| Comments restating code; comments compensating for bad code | Comments-as-deodorant |
| Adding logic to an oversized unit WHEN responsibilities are mixed | Large Class / Long Function accretion |
| Copy variants; near-duplicate unit tests | Duplicated Code |
| Retained unused generated code | Dead Code |

## 2. Error mapping (symptom → correction, with preconditions)

| Symptom | Correction |
|---|---|
| Tests generated for a PO | Delete the tests; if the PO carries rules, move rules into behavior, then test the behavior |
| Comment restates code | Delete it; if code is unclear, rename / extract function |
| Single-implementation abstraction, no second caller | Inline it |
| Unit growing with MIXED responsibilities | Extract Class / Extract Function |
| Cohesive long unit (no responsibility mixing) | Keep it; do NOT suggest splitting |
| Near-duplicate tests | Merge; one concept per test |
| Unplanned but "seems useful" increment | Raise via review suggestion / plan amendment; never keep silently |

## 3. Quantitative detection anchors (judgment signals, not gates)

- Method > 500 lines; code document (single source file / generated code-class document) > 1000 lines
- Similar/duplicate unit tests; unnecessary unit tests (no behavior under test); verbose/unnecessary comments
Precondition: length alone is never sufficient — flag only when accompanied by
mixed responsibilities / absent necessity. A split suggestion backed only by
line count is an UNQUALIFIED suggestion. The project's existing general
quality tiers (e.g. the long-function rule in the project code spec, with its
strong-coupling precondition) remain in force; these anchors layer on top,
they do not replace them.
Layering: stage-level hard prohibitions in a line's own stage skill keep
their own wording and scope; the anchors here are review DETECTION SIGNALS
layered on top of them — the two tiers are complementary, never conflicting
instructions.
