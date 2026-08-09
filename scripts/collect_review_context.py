#!/usr/bin/env python3
"""Collect committed branch diff context as structured JSON."""

from __future__ import annotations

import argparse
import json
import re
import subprocess
from pathlib import Path


HUNK_RE = re.compile(
    r"^@@ -(?P<old_start>\d+)(?:,(?P<old_count>\d+))? "
    r"\+(?P<new_start>\d+)(?:,(?P<new_count>\d+))? @@(?P<label>.*)$"
)


def git(root: Path, *args: str, check: bool = True) -> str:
    process = subprocess.run(
        ["git", *args],
        cwd=root,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    if check and process.returncode != 0:
        message = process.stderr.strip() or process.stdout.strip()
        raise RuntimeError(f"git {' '.join(args)} failed: {message}")
    return process.stdout.rstrip("\n")


def repository_root() -> Path:
    process = subprocess.run(
        ["git", "rev-parse", "--show-toplevel"],
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    if process.returncode != 0:
        raise RuntimeError("not inside a Git repository")
    return Path(process.stdout.strip()).resolve()


def ref_exists(root: Path, ref: str) -> bool:
    return subprocess.run(
        ["git", "rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}"],
        cwd=root,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    ).returncode == 0


def resolve_base(root: Path, explicit: str | None) -> str:
    if explicit:
        if not ref_exists(root, explicit):
            raise RuntimeError(f"base ref does not resolve to a commit: {explicit}")
        return explicit

    candidates: list[str] = []
    origin_head = git(
        root,
        "symbolic-ref",
        "--quiet",
        "--short",
        "refs/remotes/origin/HEAD",
        check=False,
    )
    if origin_head and origin_head.rsplit("/", 1)[-1] in {"main", "master"}:
        candidates.append(origin_head)
    candidates.extend(["origin/main", "main", "origin/master", "master"])

    for candidate in dict.fromkeys(candidates):
        if ref_exists(root, candidate):
            return candidate
    raise RuntimeError("could not find a base ref; pass one with --base")


def clean_path(value: str) -> str:
    value = value.strip()
    if value in {"/dev/null", ""}:
        return value
    return value[2:] if value.startswith(("a/", "b/")) else value


def parse_files(raw: str) -> list[dict[str, str]]:
    files: list[dict[str, str]] = []
    for line in raw.splitlines():
        parts = line.split("\t")
        if len(parts) < 2:
            continue
        status = parts[0]
        if status.startswith(("R", "C")) and len(parts) >= 3:
            files.append({"status": status, "old_path": parts[1], "path": parts[2]})
        else:
            files.append({"status": status, "path": parts[1]})
    return files


def parse_hunks(diff: str) -> list[dict[str, object]]:
    hunks: list[dict[str, object]] = []
    old_path = ""
    new_path = ""
    current: dict[str, object] | None = None
    hunk_number = 0

    for line in diff.splitlines():
        if line.startswith("diff --git "):
            current = None
            continue
        if line.startswith("--- "):
            old_path = clean_path(line[4:])
            continue
        if line.startswith("+++ "):
            new_path = clean_path(line[4:])
            continue

        match = HUNK_RE.match(line)
        if match:
            hunk_number += 1
            old_start = int(match.group("old_start"))
            old_count = int(match.group("old_count") or "1")
            new_start = int(match.group("new_start"))
            new_count = int(match.group("new_count") or "1")
            path = new_path if new_path != "/dev/null" else old_path
            current = {
                "id": f"h{hunk_number}",
                "path": path,
                "old_path": old_path,
                "new_path": new_path,
                "header": line,
                "label": match.group("label").strip(),
                "old_start": old_start,
                "old_end": old_start + max(old_count - 1, 0),
                "new_start": new_start,
                "new_end": new_start + max(new_count - 1, 0),
                "patch": [line],
            }
            hunks.append(current)
            continue

        if current is not None:
            if line.startswith(("diff --git ", "--- ", "+++ ")):
                current = None
            else:
                patch = current["patch"]
                assert isinstance(patch, list)
                patch.append(line)
    return hunks


def parse_commits(raw: str) -> list[dict[str, str]]:
    commits: list[dict[str, str]] = []
    for record in raw.split("\x1e"):
        if not record.strip():
            continue
        parts = record.strip().split("\x1f", 2)
        while len(parts) < 3:
            parts.append("")
        commits.append({"hash": parts[0], "subject": parts[1], "body": parts[2]})
    return commits


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base")
    parser.add_argument("--context", type=int, default=6)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()

    root = repository_root()
    base = resolve_base(root, args.base)
    merge_base = git(root, "merge-base", base, "HEAD")
    head_sha = git(root, "rev-parse", "HEAD")
    branch = git(root, "branch", "--show-current", check=False) or "HEAD"
    context = max(args.context, 0)
    diff_args = (
        "diff",
        f"--unified={context}",
        "--no-ext-diff",
        "--no-color",
        "--find-renames",
        "--find-copies",
        merge_base,
        "HEAD",
    )
    diff = git(root, *diff_args)
    status = git(root, "status", "--short", check=False)
    name_status = git(
        root,
        "diff",
        "--name-status",
        "--find-renames",
        "--find-copies",
        merge_base,
        "HEAD",
    )
    commits = git(
        root,
        "log",
        "--reverse",
        "--format=%x1e%H%x1f%s%x1f%b",
        f"{merge_base}..HEAD",
    )

    payload = {
        "schema_version": 1,
        "repository": str(root),
        "branch": branch,
        "base_ref": base,
        "merge_base": merge_base,
        "head_sha": head_sha,
        "has_uncommitted_changes": bool(status.strip()),
        "files": parse_files(name_status),
        "commits": parse_commits(commits),
        "hunks": parse_hunks(diff),
        "diff": diff,
    }

    output = Path(args.output).expanduser().resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(output)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except RuntimeError as exc:
        raise SystemExit(f"error: {exc}")
