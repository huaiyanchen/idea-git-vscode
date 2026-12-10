#!/usr/bin/env python3
"""Package the extension VSIX via @vscode/vsce.

Usage:
    python scripts/package-vsix.py [--out <dir>] [--version <x.y.z>]

Requires npx/Node with @vscode/vsce available. Falls back to
`vsce publish` only when --publish is passed.
"""

import argparse
import subprocess
import sys
from pathlib import Path


def main() -> int:
    parser = argparse.ArgumentParser(description="Package the VSIX for idea-git.")
    parser.add_argument("--out", default="dist", help="output directory (default: dist)")
    parser.add_argument("--version", help="override extension version (default: package.json)")
    parser.add_argument("--publish", action="store_true", help="publish to Marketplace instead of packaging")
    args = parser.parse_args()

    root = Path(__file__).resolve().parent.parent
    out_dir = root / args.out
    out_dir.mkdir(parents=True, exist_ok=True)

    cmd = ["npx", "--yes", "@vscode/vsce"]
    if args.publish:
        cmd.append("publish")
    else:
        cmd += ["package", "--out", str(out_dir)]

    if args.version:
        cmd += ["--version", args.version]

    print("Running:", " ".join(cmd))
    return subprocess.call(cmd, cwd=root)


if __name__ == "__main__":
    sys.exit(main())
