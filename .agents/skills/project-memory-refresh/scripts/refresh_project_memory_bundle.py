from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path


SCRIPTS_DIR = Path(__file__).resolve().parent


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run the lightweight zero-MCP project-memory refresh workflow.")
    parser.add_argument("--root", action="append", required=True, help="Project root. Repeat for multiple projects.")
    return parser.parse_args()


def run_script(script_name: str, *args: str) -> None:
    script_path = SCRIPTS_DIR / script_name
    command = [sys.executable, str(script_path), *args]
    subprocess.run(command, check=True)


def process_root(root: Path) -> None:
    resolved = root.resolve()
    if not resolved.exists() or not resolved.is_dir():
        raise SystemExit(f"Root does not exist or is not a directory: {resolved}")

    run_script("organize_project_reports.py", "--root", str(resolved), "--write")
    run_script("refresh_memory_map.py", "--root", str(resolved), "--memory-file", str(resolved / "MEMORY.md"), "--write")
    run_script("ensure_agents_memory_protocol.py", "--root", str(resolved))


def main() -> int:
    args = parse_args()
    for raw_root in args.root:
        print(f"=== Refreshing {raw_root} ===")
        process_root(Path(raw_root))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
