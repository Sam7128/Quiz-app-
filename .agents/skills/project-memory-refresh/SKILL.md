---
name: project-memory-refresh
description: >
  零 MCP 純 Markdown 專案記憶維護技能（v4）。負責將根目錄散落的報告歸檔至 docs/ 並更新 docs/INDEX.md、
  自動刷新 MEMORY.md 的專案地圖，以及在 AGENTS.md 注入輕量記憶協定。
  不再安裝或啟動任何 pm-* / project-memory MCP 伺服器。
---

# Project Memory Refresh (v4 — 零 MCP 純 Markdown 版)

此技能為純本地 CLI 腳本工具，專注於維護專案內的靜態高階脈絡（`MEMORY.md`）與報告歸檔（`docs/`），不產生 `.project-memory/`、`.memory-index/`，也不修改任何 MCP 設定檔。

## 職責分工

| 層級 | 負責工具 | 回答的問題 |
| :--- | :--- | :--- |
| **高階脈絡 / 入口 / 歸檔** | `project-memory-refresh` (`MEMORY.md` + `docs/`) | 專案有哪些模組、入口在哪、歷史報告放哪？ |
| **程式碼結構 / 呼叫鏈** | `codebase-memory-mcp` | **What**：函式、類別、呼叫鏈與影響範圍是什麼？ |
| **踩坑與決策紅線** | `pitfall-memory` (`.agents/pitfalls.jsonl`) | **Why**：為什麼不這樣改、過去踩過什麼雷？ |

---

## 使用方式

在目標專案根目錄執行（冪等，安全重跑）：

```powershell
python .agents\skills\project-memory-refresh\scripts\refresh_project_memory_bundle.py --root .
```

此指令會依序完成 3 件事：
1. **歸檔報告**：`organize_project_reports.py` 將根目錄散落的報告/交接/進度 Markdown 移至 `docs/reports/`、`docs/checkpoints/`、`docs/handoffs/`，並更新 `docs/INDEX.md`。
2. **刷新記憶地圖**：`refresh_memory_map.py` 建立或更新 `MEMORY.md` 內的 Auto-Generated Memory Map。
3. **注入記憶協定**：`ensure_agents_memory_protocol.py` 在 `AGENTS.md` 注入或更新輕量 `## Memory Refresh Protocol`（引導 Agent 直接 `read_file` 讀取 `MEMORY.md`、用 `codebase-memory-mcp` 查結構、用 `pitfall-memory` 查改檔紅線）。

---

## 保留腳本清單

- `scripts/refresh_project_memory_bundle.py` — 主入口（串接以下 3 個步驟）
- `scripts/organize_project_reports.py` — 歸檔散落報告至 `docs/`
- `scripts/build_docs_index.py` — 產生/更新 `docs/INDEX.md`（由 `organize_project_reports.py` 呼叫）
- `scripts/refresh_memory_map.py` — 更新 `MEMORY.md` 專案地圖
- `scripts/ensure_agents_memory_protocol.py` — 更新 `AGENTS.md` 記憶協定區塊

> 所有舊版 `pm-*` MCP 伺服器、`.memory-index/` 全文索引與雙 MCP 橋接腳本已於 v4 移除。
