from __future__ import annotations

import argparse
from pathlib import Path


BEGIN = "<!-- >>> project-memory protocol >>> -->"
END = "<!-- <<< project-memory protocol <<< -->"


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Ensure AGENTS.md contains the lightweight memory refresh protocol block.")
    parser.add_argument("--root", action="append", required=True, help="Project root. Repeat for multiple projects.")
    return parser.parse_args()


def protocol_block() -> str:
    return "\n".join(
        [
            BEGIN,
            "## Memory Refresh Protocol",
            "",
            "- This section is additive. Do not rewrite existing `/init` instructions, design system rules, style guidance, or architecture guidance above.",
            "- At task start, read `MEMORY.md` directly before broad exploration if the file exists.",
            "- For code structure, call paths, and impact analysis, use `codebase-memory-mcp` (`search_graph`, `trace_path`, `get_code_snippet`).",
            "- Before modifying high-risk or previously audited files, check `.agents/pitfalls.jsonl` via `pitfall-memory` (`check_pitfalls.py --root . <files...>`) to surface historical redlines and post-mortem rules.",
            "- If `MEMORY.md` is missing, stale, or the project structure changed, refresh it with `project-memory-refresh`.",
            "- At task end, update `MEMORY.md` when architecture, entry points, or durable constraints changed, and record high-value post-mortem lessons into `.agents/pitfalls.jsonl`.",
            "- Keep memory project-scoped: prefer one canonical `MEMORY.md`, archived reports under `docs/`, and `docs/INDEX.md`.",
            "- Never consult another project's `MEMORY.md`, `docs/INDEX.md`, or `.agents/pitfalls.jsonl` unless the user explicitly asks for cross-project analysis.",
            END,
        ]
    )


def update_managed_block(text: str, block: str) -> str:
    if BEGIN in text and END in text:
        before, remainder = text.split(BEGIN, 1)
        _, after = remainder.split(END, 1)
        updated = before.rstrip()
        if updated:
            updated += "\n\n"
        updated += block
        after = after.lstrip()
        if after:
            updated += "\n" + after
        else:
            updated += "\n"
        return updated

    updated = text.rstrip()
    if updated:
        updated += "\n\n"
    updated += block + "\n"
    return updated


def ensure_agents(root: Path) -> Path:
    agents_path = root / "AGENTS.md"
    if agents_path.exists():
        existing = agents_path.read_text(encoding="utf-8", errors="ignore")
    else:
        existing = "# Repository Guidelines\n"
    if BEGIN not in existing and "## Memory Refresh Protocol" in existing:
        return agents_path
    updated = update_managed_block(existing, protocol_block())
    agents_path.write_text(updated, encoding="utf-8", newline="\n")
    return agents_path


def main() -> int:
    args = parse_args()
    for raw_root in args.root:
        root = Path(raw_root).resolve()
        if not root.exists() or not root.is_dir():
            raise SystemExit(f"Root does not exist or is not a directory: {root}")
        print(f"Updated {ensure_agents(root)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
