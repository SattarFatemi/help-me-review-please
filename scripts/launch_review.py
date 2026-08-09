#!/usr/bin/env python3
"""Launch the local MR review server in a detached process."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def validate_inputs(context_path: Path, analysis_path: Path) -> None:
    context = json.loads(context_path.read_text(encoding="utf-8"))
    analysis = json.loads(analysis_path.read_text(encoding="utf-8"))
    if context.get("schema_version") != 1:
        raise RuntimeError("unsupported context schema version")
    if analysis.get("schema_version") != 1:
        raise RuntimeError("unsupported analysis schema version")
    hunks = context.get("hunks")
    annotations = analysis.get("annotations")
    if not isinstance(hunks, list) or not hunks:
        raise RuntimeError("context.json contains no committed diff hunks")
    if not isinstance(annotations, list):
        raise RuntimeError("analysis.json must contain an annotations array")

    hunk_paths = {
        str(hunk.get("id")): str(hunk.get("path"))
        for hunk in hunks
        if isinstance(hunk, dict) and hunk.get("id") and hunk.get("path")
    }
    changed_lines = changed_lines_by_hunk(hunks)
    explained_hunks: set[str] = set()
    annotation_ids: set[str] = set()
    for annotation in annotations:
        if not isinstance(annotation, dict):
            raise RuntimeError("each annotation must be a JSON object")
        annotation_id = str(annotation.get("id", ""))
        if not annotation_id or annotation_id in annotation_ids:
            raise RuntimeError("annotation IDs must be non-empty and unique")
        annotation_ids.add(annotation_id)
        kind = annotation.get("kind")
        if kind not in {"explanation", "finding"}:
            raise RuntimeError(f"annotation {annotation_id} has an invalid kind")
        anchors = annotation.get("anchors")
        if not isinstance(anchors, list) or not anchors:
            raise RuntimeError(f"annotation {annotation_id} must have at least one anchor")
        for anchor in anchors:
            if not isinstance(anchor, dict):
                raise RuntimeError(f"annotation {annotation_id} has an invalid anchor")
            hunk_id = str(anchor.get("hunk_id", ""))
            if hunk_id not in hunk_paths:
                raise RuntimeError(f"annotation {annotation_id} references unknown hunk {hunk_id}")
            if anchor.get("path") != hunk_paths[hunk_id]:
                raise RuntimeError(f"annotation {annotation_id} path does not match {hunk_id}")
            if anchor.get("side") not in {"old", "new", "both"}:
                raise RuntimeError(f"annotation {annotation_id} has an invalid anchor side")
            start_line = anchor.get("start_line")
            end_line = anchor.get("end_line")
            if not isinstance(start_line, int) or not isinstance(end_line, int) or start_line < 0 or end_line < start_line:
                raise RuntimeError(f"annotation {annotation_id} has an invalid line range")
            if not anchor_overlaps_changed_line(anchor, changed_lines.get(hunk_id, {})):
                raise RuntimeError(
                    f"annotation {annotation_id} anchor in {hunk_id} does not overlap an added or deleted line"
                )
            if kind == "explanation":
                explained_hunks.add(hunk_id)

    missing = sorted(set(hunk_paths) - explained_hunks)
    if missing:
        raise RuntimeError(f"analysis is missing explanation coverage for hunks: {', '.join(missing)}")


def changed_lines_by_hunk(hunks: list[object]) -> dict[str, dict[str, set[int]]]:
    result: dict[str, dict[str, set[int]]] = {}
    for hunk in hunks:
        if not isinstance(hunk, dict) or not hunk.get("id"):
            continue
        old_line = hunk.get("old_start")
        new_line = hunk.get("new_start")
        if not isinstance(old_line, int) or not isinstance(new_line, int):
            continue
        changed = {"old": set(), "new": set()}
        patch = hunk.get("patch", [])
        for raw in patch[1:] if isinstance(patch, list) else []:
            if not isinstance(raw, str) or raw.startswith("\\ No newline"):
                continue
            if raw.startswith("+"):
                changed["new"].add(new_line)
                new_line += 1
            elif raw.startswith("-"):
                changed["old"].add(old_line)
                old_line += 1
            else:
                old_line += 1
                new_line += 1
        result[str(hunk["id"])] = changed
    return result


def anchor_overlaps_changed_line(
    anchor: dict[str, object], changed: dict[str, set[int]]
) -> bool:
    start_line = anchor.get("start_line")
    end_line = anchor.get("end_line")
    side = anchor.get("side")
    if not isinstance(start_line, int) or not isinstance(end_line, int):
        return False
    sides = ("old", "new") if side == "both" else (str(side),)
    return any(
        any(start_line <= line <= end_line for line in changed.get(candidate, set()))
        for candidate in sides
    )


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--context", required=True)
    parser.add_argument("--analysis", required=True)
    parser.add_argument("--port", type=int, default=0)
    args = parser.parse_args()

    context_path = Path(args.context).expanduser().resolve()
    analysis_path = Path(args.analysis).expanduser().resolve()
    validate_inputs(context_path, analysis_path)

    runtime_dir = Path(tempfile.mkdtemp(prefix="help-me-review-please-"))
    ready_file = runtime_dir / "url"
    log_file = (runtime_dir / "server.log").open("a", encoding="utf-8")
    server_script = Path(__file__).resolve().parent / "review_server.py"
    process = subprocess.Popen(
        [
            sys.executable,
            str(server_script),
            "--context",
            str(context_path),
            "--analysis",
            str(analysis_path),
            "--port",
            str(args.port),
            "--ready-file",
            str(ready_file),
        ],
        stdin=subprocess.DEVNULL,
        stdout=log_file,
        stderr=log_file,
        start_new_session=True,
    )
    log_file.close()

    for _ in range(100):
        if ready_file.exists():
            url = ready_file.read_text(encoding="utf-8").strip()
            print(url)
            print(f"pid={process.pid}")
            print(f"log={runtime_dir / 'server.log'}")
            return 0
        if process.poll() is not None:
            log = (runtime_dir / "server.log").read_text(encoding="utf-8")
            raise RuntimeError(f"review server exited early:\n{log}")
        time.sleep(0.05)
    process.terminate()
    raise RuntimeError("review server did not become ready")


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, RuntimeError, json.JSONDecodeError) as exc:
        raise SystemExit(f"error: {exc}")
