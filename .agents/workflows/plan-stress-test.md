---
description: 對 OpenSpec 變更計畫執行深度壓力測試 v2.1（8 階段管線、Code Grounding、Scope Firewall、11 審計維度、量化 RPN 與解耦 Release Verdict）。
---

Deep stress test an OpenSpec change plan (v2.1) — grounded, deployment-profile-adaptive 8-phase analysis engine.

**Input**: Optionally specify a change name after `/plan-stress-test` (e.g., `/plan-stress-test add-auth`).

**IMPORTANT**: This workflow invokes the `plan-stress-test` skill. You MUST read `.agents\skills\plan-stress-test\SKILL.md` completely BEFORE proceeding. The `SKILL.md` is the single source of truth for all 12 Absolute Rules, gates, and output formats.

**Steps**

1. **Read the skill & reference definitions**
   - Read `.agents\skills\plan-stress-test\SKILL.md` completely.
   - Read reference files in `.agents\skills\plan-stress-test\references\` as required by each phase:
     - `probing-questions.md` (Phase 3–4: Change Scale `S/M/L` + Deployment Profile `Profile A/B` filtering)
     - `severity-matrix.md` (Phase 4 & Phase 8: RPN scoring, non-saturating Health Score, Release Verdict)
     - `stress-test-template.md` (Phase 4–8: report structure & `STRESS_HANDOFF_ITEMS`)
     - `benchmark-template.md` (Phase 7: `Mode 1 Compact Micro-Benchmark` vs `Mode 2 Full Harness`)

2. **Execute the 8-Phase Pipeline & Gates**
   - **Phase 1: LOCATE** — Locate `openspec\changes\<name>` (GATE 1).
   - **Phase 2: INGEST, CODE-GROUND & CROSS-VALIDATE** — Read `proposal.md`, `design.md`, `tasks.md`, `specs/`; extract Non-Goals; run read-only Code Grounding (`[CODE-VERIFIED]` vs `[PLAN-INFERRED]`) (GATE 2).
   - **Phase 3: SCALE, PROFILE & DEPENDENCY GRAPH** — Classify Scale (`S/M/L`) and Deployment Profile (`Profile A` vs `Profile B`); build dependency graph (GATE 3).
   - **Phase 4: DEEP STRESS TEST** — Audit all 11 dimensions (`D1`–`D11`), apply Scope Firewall (`Out-of-Scope Backlog`, 0 deduction), compute RPN, and write 5-Why for systemic root causes (GATE 4).
   - **Phase 5: CASCADING FAILURE ANALYSIS** — Profile A Lean Mode (Top-2 concise chains) or Profile B (top-3 cascades + Mermaid) (GATE 5).
   - **Phase 6: ADVERSARIAL REVIEW** — Document scenarios across all adversarial roles (GATE 6).
   - **Phase 7: PROFILE-ADAPTIVE BENCHMARK ENGINEERING** — Write `openspec\changes\<name>\benchmark-harness.md` using Mode 1 or Mode 2 (GATE 7).
   - **Phase 8: DELIVER, VERDICT & STAGE-2 HANDOFF** — Compute Health Score (`round(100 * exp(-W / 80))`), Release Verdict (`GO` / `FIX-SPEC-FIRST` / `REDESIGN`), `STRESS_HANDOFF_ITEMS`, and write `openspec\changes\<name>\stress-test-report.md` (GATE 8).

**Guardrails**
- Follow every Absolute Rule in `.agents\skills\plan-stress-test\SKILL.md` without exception.
- Do NOT modify original plan files (`proposal.md`, `design.md`, `tasks.md`, `specs/`).
- Use Windows PowerShell (`pwsh`) syntax only; never use bash/zsh syntax.
