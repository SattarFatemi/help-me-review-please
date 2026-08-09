#!/usr/bin/env python3
"""Serve a temporary, loopback-only MR review session."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
import threading
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from build_relationship_graph import build_relationship_graph


MAX_REQUEST_BYTES = 1_000_000


class ReviewServer(ThreadingHTTPServer):
    context: dict[str, Any]
    analysis: dict[str, Any]
    assets_dir: Path
    answer_schema: Path
    graph: dict[str, Any]


class ReviewHandler(SimpleHTTPRequestHandler):
    server: ReviewServer

    def log_message(self, format: str, *args: object) -> None:
        sys.stderr.write(f"[review-ui] {format % args}\n")

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:")
        super().end_headers()

    def do_GET(self) -> None:
        path = urlparse(self.path).path
        if path == "/api/session":
            self.send_json({"context": self.server.context, "analysis": self.server.analysis})
            return
        if path == "/api/graph":
            self.send_json(self.server.graph)
            return
        if path == "/health":
            self.send_json({"ok": True})
            return
        if path == "/":
            self.path = "/index.html"
        super().do_GET()

    def do_POST(self) -> None:
        path = urlparse(self.path).path
        if path == "/api/question":
            self.handle_question()
            return
        if path == "/api/shutdown":
            self.send_json({"ok": True})
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return
        self.send_error(HTTPStatus.NOT_FOUND)

    def translate_path(self, path: str) -> str:
        relative = urlparse(path).path.lstrip("/") or "index.html"
        candidate = (self.server.assets_dir / relative).resolve()
        if self.server.assets_dir not in candidate.parents and candidate != self.server.assets_dir:
            return str(self.server.assets_dir / "missing")
        return str(candidate)

    def read_json(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > MAX_REQUEST_BYTES:
            raise ValueError("invalid request size")
        raw = self.rfile.read(length)
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            raise ValueError("request body must be an object")
        return payload

    def send_json(self, payload: object, status: HTTPStatus = HTTPStatus.OK) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def handle_question(self) -> None:
        try:
            payload = self.read_json()
            question = str(payload.get("question", "")).strip()
            selection = payload.get("selection", [])
            reasoning_effort = str(payload.get("reasoning_effort", "medium")).strip().lower()
            if not question:
                raise ValueError("question is required")
            if not isinstance(selection, list):
                raise ValueError("selection must be an array")
            if reasoning_effort not in {"low", "medium", "high", "xhigh"}:
                raise ValueError("reasoning_effort must be low, medium, high, or xhigh")
            answer = ask_codex(
                context=self.server.context,
                analysis=self.server.analysis,
                selection=selection,
                question=question,
                reasoning_effort=reasoning_effort,
                answer_schema=self.server.answer_schema,
            )
            self.send_json(answer)
        except ValueError as exc:
            self.send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
        except subprocess.TimeoutExpired:
            self.send_json({"error": "Codex did not answer within 180 seconds."}, HTTPStatus.GATEWAY_TIMEOUT)
        except Exception as exc:
            self.send_json({"error": f"Question failed: {exc}"}, HTTPStatus.INTERNAL_SERVER_ERROR)


def related_annotations(analysis: dict[str, Any], selection: list[object]) -> list[dict[str, Any]]:
    hunk_ids = {
        str(line.get("hunk_id"))
        for line in selection
        if isinstance(line, dict) and line.get("hunk_id")
    }
    related = []
    for annotation in analysis.get("annotations", []):
        if not isinstance(annotation, dict):
            continue
        anchors = annotation.get("anchors", [])
        if any(isinstance(anchor, dict) and anchor.get("hunk_id") in hunk_ids for anchor in anchors):
            related.append(annotation)
    return related


def ask_codex(
    context: dict[str, Any],
    analysis: dict[str, Any],
    selection: list[object],
    question: str,
    reasoning_effort: str,
    answer_schema: Path,
) -> dict[str, Any]:
    repository = Path(str(context["repository"])).resolve()
    prompt_payload = {
        "repository": str(repository),
        "base_ref": context.get("base_ref"),
        "merge_base": context.get("merge_base"),
        "head_sha": context.get("head_sha"),
        "selected_diff_lines": selection,
        "related_initial_annotations": related_annotations(analysis, selection),
        "question": question,
    }
    prompt = (
        "You are helping a human review a merge request. Inspect the repository and answer the "
        "question about the selected diff lines. Emphasize architectural fit, ownership, existing "
        "patterns, correctness, and tests. Do not modify files. Be concise and evidence-based. "
        "Return JSON matching the provided output schema. If a GitLab inline comment would be useful, "
        "put a polite standalone comment in draft_comment; otherwise use an empty string.\n\n"
        + json.dumps(prompt_payload, indent=2)
    )

    with tempfile.TemporaryDirectory(prefix="help-me-review-question-") as temp_dir:
        answer_file = Path(temp_dir) / "answer.json"
        process = subprocess.run(
            [
                "codex",
                "--ask-for-approval",
                "never",
                "--sandbox",
                "read-only",
                "--cd",
                str(repository),
                "--config",
                f'model_reasoning_effort="{reasoning_effort}"',
                "exec",
                "--ephemeral",
                "--output-schema",
                str(answer_schema),
                "--output-last-message",
                str(answer_file),
                prompt,
            ],
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=180,
        )
        if process.returncode != 0:
            message = process.stderr.strip() or process.stdout.strip() or "codex exec failed"
            raise RuntimeError(message[-2000:])
        try:
            answer = json.loads(answer_file.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise RuntimeError("Codex returned an invalid structured answer") from exc
        if not isinstance(answer, dict) or not isinstance(answer.get("answer"), str):
            raise RuntimeError("Codex answer did not match the expected structure")
        return answer


def load_json(path: Path) -> dict[str, Any]:
    payload = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(payload, dict):
        raise RuntimeError(f"expected a JSON object in {path}")
    return payload


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--context", required=True)
    parser.add_argument("--analysis", required=True)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--ready-file")
    args = parser.parse_args()

    skill_dir = Path(__file__).resolve().parent.parent
    server = ReviewServer((args.host, args.port), ReviewHandler)
    server.context = load_json(Path(args.context).resolve())
    server.analysis = load_json(Path(args.analysis).resolve())
    server.graph = build_relationship_graph(server.context, server.analysis)
    server.assets_dir = skill_dir / "assets"
    server.answer_schema = skill_dir / "references" / "question-answer-schema.json"

    url = f"http://{args.host}:{server.server_address[1]}"
    if args.ready_file:
        Path(args.ready_file).write_text(url, encoding="utf-8")
    print(url, flush=True)
    try:
        server.serve_forever(poll_interval=0.25)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
