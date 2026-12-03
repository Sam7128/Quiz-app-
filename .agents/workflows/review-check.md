---
description: 審查 OpenSpec 變更計畫（提案、規格、設計、任務）的關鍵問題與風險。使用 2 位獨立審查子代理進行多輪迭代收斂。
---

Iteratively review an OpenSpec change plan before implementation using two independent reviewer subagents.

**Input**: Optionally specify a change name after `/review-check` (e.g., `/review-check add-auth`).

**IMPORTANT**: This workflow invokes the `review-check` skill. You MUST read `.agents\skills\review-check\SKILL.md` completely BEFORE proceeding. The `SKILL.md` is the single source of truth for the review protocol, subagent isolation rules, and convergence criteria.

**Steps**

1. **Read the skill definition**
   - Read `.agents\skills\review-check\SKILL.md` completely.

2. **Execute the Review Check pipeline**
   - **Phase 0**: Locate target OpenSpec change (or most recently updated active change) and collect `proposal.md`, `specs/`, `design.md`, `tasks.md`, plus optional `stress-test-report.md` and `benchmark-harness.md`.
   - **Phase 1–N**: Dispatch 2 independent reviewer subagents with the complete review packet, synthesize consensus vs conflicts, and iterate until convergence or max rounds per `SKILL.md`.
   - **Output**: Deliver the consolidated review verdict and actionable fix list; never skip blocking issues.
