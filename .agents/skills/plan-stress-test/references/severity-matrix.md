# Severity Scoring Matrix (v2.1)

> Use this matrix to score every finding in the stress test report.
> Every finding MUST have an RPN score, an Evidence Tag, and a Scope Classification.

## Scoring Formula

```
RPN = Impact × Likelihood × Detectability
```

- **RPN** = Risk Priority Number (range: 1–125)
- Higher RPN = higher priority for mitigation

---

## Evidence & Scope Tags (Mandatory)

| Tag | Meaning | Health Score Impact |
|-----|---------|---------------------|
| `[CODE-VERIFIED]` | Confirmed by directly reading workspace source or tests (must cite `file:line`) | Included if `In-Scope` |
| `[PLAN-INFERRED]` | Inferred solely from `proposal.md` / `design.md` / `tasks.md` / `specs/` (no fabricated line numbers) | Included if `In-Scope` |
| `In-Scope` | Directly within this change's requirements, modified files, and Deployment Profile | **Counts toward `W` & Verdict** |
| `Out-of-Scope` | Explicitly excluded by `proposal.md` Non-Goals, deferred to later phases, or incompatible with Deployment Profile | **0 deduction** (list in Section 8.2 Backlog) |

---

## Impact Scale (1–5)

| Score | Level | Definition | Examples |
|-------|-------|------------|----------|
| **5** | 🔴 Catastrophic | Data loss, security breach, complete system outage, financial ledger corruption | 用戶資金／持倉帳本永久損毀；未授權存取；系統全面崩潰 |
| **4** | 🟠 Major | Significant feature failure, recoverable data corruption, extended downtime (>1hr) | 核心功能失效、鎖死鎖或雙寫不一致需從備份/CLI修復 |
| **3** | 🟡 Moderate | Feature degradation, partial data issues, brief downtime (<1hr) | 效能退化、部分邊界情境失敗 |
| **2** | 🔵 Minor | Cosmetic issues, workaround available, minor UX degradation | 顯示異常但帳務與狀態正確 |
| **1** | ⚪ Negligible | No user-visible impact, code quality concern only | 僅影響可讀性或測試衛生 |

---

## Likelihood Scale (1–5)

| Score | Level | Definition | Trigger Conditions |
|-------|-------|------------|--------------------|
| **5** | 🔴 Almost Certain | >90% probability in normal operation | 正常流程必然觸發 |
| **4** | 🟠 Likely | 60–90% under typical conditions | 常見操作或並發下高頻觸發 |
| **3** | 🟡 Possible | 30–60% under specific conditions | 特定順序或邊界組合下觸發 |
| **2** | 🔵 Unlikely | 10–30% under unusual circumstances | 罕見時序或異常輸入下觸發 |
| **1** | ⚪ Rare | <10% extreme edge cases | 極端罕見條件下觸發 |

---

## Detectability Scale (1–5, INVERTED — higher = harder to detect)

| Score | Level | Definition | Detection Method |
|-------|-------|------------|------------------|
| **5** | 🔴 Undetectable | No mechanism to detect before user impact | 靜默資料損壞、無日誌無告警 |
| **4** | 🟠 Low Detectability | Requires manual investigation or user report | 僅透過人工查帳或客訴發現 |
| **3** | 🟡 Moderate Detectability | Detected by monitoring/logs with delay | 有錯誤日誌或監控但延遲發現 |
| **2** | 🔵 High Detectability | Quickly detected (<5min) | 明確報錯、顯性異常日誌 |
| **1** | ⚪ Immediately Detectable | Caught by compile-time checks, lint, or CI tests | 型別檢查、靜態分析或既有 CI 立即攔截 |

---

## RPN Classification Thresholds

| RPN Range | Classification | Color | Required Action |
|-----------|---------------|-------|-----------------|
| **75–125** | 🔴 **CRITICAL** | Red | 必須在實作前修補規格／設計；列入 `STRESS_HANDOFF_ITEMS`。 |
| **50–74** | 🟠 **HIGH** | Orange | 應在實作前或施工期明確緩解並補測；列入 `STRESS_HANDOFF_ITEMS`。 |
| **25–49** | 🟡 **MEDIUM** | Yellow | 建議於施工期順手處理或記錄追蹤。 |
| **1–24** | 🔵 **LOW** | Blue | 可接受之低風險，記錄備查。 |

---

## Non-Saturating Aggregate Health Score (In-Scope Only)

To avoid linear floor saturation (where every thorough Large-change review hits `0 / 100`), calculate weighted risk `W` from **In-Scope findings only**, then apply exponential decay:

```text
W = (CRITICAL × 15) + (HIGH × 8) + (MEDIUM × 3) + (LOW × 1)
Health Score = 100  (if W == 0)
             = max(1, round(100 × e^(-W / 80)))  (if W > 0)
```

### Quick Lookup Table (for Exact Calculation)

| `W` | `Health Score` | `W` | `Health Score` | `W` | `Health Score` |
|---:|---:|---:|---:|---:|---:|
| 0 | **100** | 45 | **57** | 100 | **29** |
| 10 | **88** | 50 | **54** | 120 | **22** |
| 15 | **83** | 60 | **47** | 132 | **19** |
| 20 | **78** | 70 | **42** | 150 | **15** |
| 30 | **69** | 80 | **37** | 160 | **14** |
| 40 | **61** | 90 | **33** | 200 | **8** |

---

## Decoupled Release Verdict (Decision Gate)

Do NOT confuse risk density (Health Score) with the release decision. Always state both:

| Verdict | Criteria (In-Scope Only) | Meaning |
|---------|--------------------------|---------|
| 🟢 **GO** | `CRITICAL == 0` AND no unmitigated data-corruption, deadlock, or security `HIGH` findings | 計畫可直接進入施工（僅需追蹤少量 MEDIUM/LOW）。 |
| 🟡 **FIX-SPEC-FIRST** | `CRITICAL >= 1` OR unmitigated `HIGH` findings exist, **but all are solvable via targeted spec/design/task patches** | 需先於 Stage 2 逐條處理 `STRESS_HANDOFF_ITEMS` 再動工，不需推翻架構。 |
| 🔴 **REDESIGN** | Fundamental architectural contradiction, irreversible data-loss path, or invalidated core premise that local patches cannot fix | 必須退回 Stage 1 重新設計架構。 |
