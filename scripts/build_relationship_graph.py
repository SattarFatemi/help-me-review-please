#!/usr/bin/env python3
"""Build a lightweight relationship graph for changed MR files."""

from __future__ import annotations

import json
import re
from collections import defaultdict
from pathlib import Path
from typing import Any, Iterable


MAX_SOURCE_BYTES = 1_500_000
ASYNC_TERMS = re.compile(
    r"\b(await|async|go\s+|publish|emit|enqueue|dispatch|produce|consume|subscribe|"
    r"queue|topic|channel|goroutine)\b|\.then\s*\(",
    re.IGNORECASE,
)


def build_relationship_graph(
    context: dict[str, Any], analysis: dict[str, Any] | None = None
) -> dict[str, Any]:
    repository = Path(str(context["repository"])).resolve()
    changed_files = [item for item in context.get("files", []) if isinstance(item, dict)]
    changed_ranges = ranges_by_path(context.get("hunks", []))
    annotations = annotations_by_path((analysis or {}).get("annotations", []))
    file_summaries = {
        str(item.get("path")): str(item.get("summary", ""))
        for item in (analysis or {}).get("files", [])
        if isinstance(item, dict) and item.get("path")
    }
    sources: dict[str, str] = {}
    nodes: list[dict[str, Any]] = []

    for item in changed_files:
        path = str(item.get("path", ""))
        if not path:
            continue
        source = read_source(repository / path)
        sources[path] = source
        additions, deletions = change_counts(context.get("hunks", []), path)
        file_annotations = annotations.get(path, [])
        nodes.append(
            {
                "id": file_id(path),
                "type": "file",
                "path": path,
                "label": Path(path).name,
                "directory": str(Path(path).parent),
                "extension": Path(path).suffix.lower() or "none",
                "layer": infer_layer(path),
                "status": item.get("status", "M"),
                "additions": additions,
                "deletions": deletions,
                "annotation_count": len(file_annotations),
                "risk_count": sum(1 for entry in file_annotations if entry.get("kind") == "finding"),
                "summary": file_summaries.get(path, ""),
                "review_notes": [
                    review_note(entry)
                    for entry in sorted(
                        file_annotations,
                        key=lambda value: (
                            value.get("kind") != "finding",
                            {"high": 0, "medium": 1, "low": 2, "info": 3}.get(value.get("severity"), 4),
                        ),
                    )[:20]
                ],
                "modules": extract_modules(
                    path,
                    source,
                    changed_ranges.get(path, []),
                    file_annotations,
                ),
            }
        )

    edges = infer_edges(repository, nodes, sources)
    return {
        "schema_version": 1,
        "nodes": nodes,
        "edges": edges,
        "stats": {
            "files": len(nodes),
            "modules": sum(len(node["modules"]) for node in nodes),
            "relations": len(edges),
            "async_relations": sum(1 for edge in edges if edge["async"]),
        },
    }


def read_source(path: Path) -> str:
    try:
        if not path.is_file() or path.stat().st_size > MAX_SOURCE_BYTES:
            return ""
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


def ranges_by_path(hunks: Iterable[object]) -> dict[str, list[tuple[int, int]]]:
    result: dict[str, list[tuple[int, int]]] = defaultdict(list)
    for hunk in hunks:
        if not isinstance(hunk, dict):
            continue
        path = str(hunk.get("path", ""))
        start = hunk.get("new_start")
        end = hunk.get("new_end")
        if path and isinstance(start, int) and isinstance(end, int):
            result[path].append((start, end))
    return result


def annotations_by_path(annotations: Iterable[object]) -> dict[str, list[dict[str, Any]]]:
    result: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for annotation in annotations:
        if not isinstance(annotation, dict):
            continue
        paths = {
            str(anchor.get("path"))
            for anchor in annotation.get("anchors", [])
            if isinstance(anchor, dict) and anchor.get("path")
        }
        for path in paths:
            result[path].append(annotation)
    return result


def review_note(annotation: dict[str, Any]) -> dict[str, str]:
    return {
        "id": str(annotation.get("id", "")),
        "kind": str(annotation.get("kind", "explanation")),
        "category": str(annotation.get("category", "explanation")),
        "severity": str(annotation.get("severity", "info")),
        "title": str(annotation.get("title", "")),
        "summary": str(annotation.get("summary", "")),
        "details": str(annotation.get("details", "")),
    }


def change_counts(hunks: Iterable[object], path: str) -> tuple[int, int]:
    additions = 0
    deletions = 0
    for hunk in hunks:
        if not isinstance(hunk, dict) or hunk.get("path") != path:
            continue
        for line in hunk.get("patch", []):
            if not isinstance(line, str) or line.startswith("@@"):
                continue
            if line.startswith("+"):
                additions += 1
            elif line.startswith("-"):
                deletions += 1
    return additions, deletions


def infer_layer(path: str) -> str:
    lowered = path.lower()
    segments = set(Path(lowered).parts)
    if any(token in lowered for token in ("_test.", ".test.", ".spec.", "/tests/", "/test/")):
        return "tests"
    if segments & {"handler", "handlers", "controller", "controllers", "server", "http", "api", "ui", "views"}:
        return "interface"
    if segments & {"service", "services", "application", "usecase", "usecases", "commands", "queries"}:
        return "application"
    if segments & {"domain", "domains", "entity", "entities", "model", "models", "policy", "policies"}:
        return "domain"
    if segments & {"repository", "repositories", "database", "db", "storage", "adapter", "adapters", "client", "clients", "notification"}:
        return "infrastructure"
    if segments & {"config", "cfg", "charts", "helm", "deploy", "deployment"} or Path(lowered).suffix in {".yaml", ".yml", ".toml"}:
        return "configuration"
    return "support"


def extract_modules(
    path: str,
    source: str,
    ranges: list[tuple[int, int]],
    annotations: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    suffix = Path(path).suffix.lower()
    patterns: list[tuple[str, re.Pattern[str]]] = []
    if suffix == ".go":
        patterns = [
            ("type", re.compile(r"^\s*type\s+([A-Za-z_]\w*)\s+(?:struct|interface|=|\w+)")),
            ("function", re.compile(r"^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(")),
        ]
    elif suffix == ".py":
        patterns = [
            ("class", re.compile(r"^\s*class\s+([A-Za-z_]\w*)")),
            ("function", re.compile(r"^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(")),
        ]
    elif suffix in {".js", ".jsx", ".ts", ".tsx"}:
        patterns = [
            ("class", re.compile(r"^\s*(?:export\s+)?class\s+([A-Za-z_$][\w$]*)")),
            ("function", re.compile(r"^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)")),
            ("function", re.compile(r"^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>")),
        ]
    elif suffix == ".rs":
        patterns = [
            ("type", re.compile(r"^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)")),
            ("function", re.compile(r"^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)\s*\(")),
        ]
    elif suffix in {".java", ".kt", ".kts", ".cs"}:
        patterns = [
            ("type", re.compile(r"^\s*(?:(?:public|private|protected|internal|abstract|final|sealed|data)\s+)*(?:class|interface|record|enum|object)\s+([A-Za-z_]\w*)")),
            ("function", re.compile(r"^\s*(?:(?:public|private|protected|internal|static|async|suspend|override)\s+)*(?:fun\s+)?(?:[\w<>?,\[\]]+\s+)?([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:\{|=>)")),
        ]
    elif suffix in {".yaml", ".yml"}:
        patterns = [("section", re.compile(r"^([A-Za-z0-9_.-]+):(?:\s|$)"))]
    elif suffix in {".tpl", ".html", ".tmpl"}:
        patterns = [("template", re.compile(r"^\s*\{\{[- ]*define\s+[\"']([^\"']+)[\"']"))]

    declarations: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    source_lines = source.splitlines()
    for line_number, line in enumerate(source_lines, 1):
        for kind, pattern in patterns:
            match = pattern.search(line)
            if not match:
                continue
            name = match.group(1)
            key = (kind, name)
            if key in seen:
                break
            seen.add(key)
            declarations.append(
                {
                    "id": f"module:{path}:{line_number}:{name}",
                    "name": name,
                    "kind": kind,
                    "line": line_number,
                }
            )
            break

    modules: list[dict[str, Any]] = []
    for index, module in enumerate(declarations[:80]):
        end_line = (
            declarations[index + 1]["line"] - 1
            if index + 1 < len(declarations)
            else max(len(source_lines), module["line"])
        )
        changed = any(start <= end_line and end >= module["line"] for start, end in ranges)
        related = [
            annotation
            for annotation in annotations
            if annotation_overlaps_range(annotation, path, module["line"], end_line)
        ]
        module.update(
            {
                "end_line": end_line,
                "changed": changed,
                "summary": module_summary(module, changed, related),
                "review_notes": [review_note(annotation) for annotation in related[:8]],
            }
        )
        modules.append(module)
    return modules


def annotation_overlaps_range(
    annotation: dict[str, Any], path: str, start_line: int, end_line: int
) -> bool:
    for anchor in annotation.get("anchors", []):
        if not isinstance(anchor, dict) or anchor.get("path") != path:
            continue
        if anchor.get("side") == "old":
            continue
        anchor_start = anchor.get("start_line")
        anchor_end = anchor.get("end_line")
        if isinstance(anchor_start, int) and isinstance(anchor_end, int):
            if anchor_start <= end_line and anchor_end >= start_line:
                return True
    return False


def module_summary(
    module: dict[str, Any], changed: bool, annotations: list[dict[str, Any]]
) -> str:
    summaries = []
    for annotation in annotations:
        summary = str(annotation.get("summary", "")).strip()
        if summary and summary not in summaries:
            summaries.append(summary)
    subject = f"{module['kind']} {module['name']}"
    if summaries:
        return f"This MR changes {subject}. {' '.join(summaries[:2])}"
    if changed:
        return f"This MR changes code within {subject}. Open the diff to inspect the modified behavior and its surrounding context."
    return f"This unchanged {subject} provides structural context for nearby code modified by the MR."


def infer_edges(repository: Path, nodes: list[dict[str, Any]], sources: dict[str, str]) -> list[dict[str, Any]]:
    node_by_path = {node["path"]: node for node in nodes}
    paths_by_directory: dict[str, list[str]] = defaultdict(list)
    for path in node_by_path:
        paths_by_directory[str(Path(path).parent)].append(path)

    go_modules = discover_go_modules(repository, sources)
    edge_map: dict[tuple[str, str, str], dict[str, Any]] = {}
    for source_path, source in sources.items():
        if not source:
            continue
        suffix = Path(source_path).suffix.lower()
        targets: list[tuple[str, str, str]] = []
        if suffix == ".go":
            targets.extend(go_import_targets(source_path, source, paths_by_directory, node_by_path, go_modules))
        elif suffix in {".js", ".jsx", ".ts", ".tsx"}:
            targets.extend(relative_import_targets(source_path, source, node_by_path, javascript_imports(source)))
        elif suffix == ".py":
            targets.extend(python_import_targets(source_path, source, node_by_path))

        targets.extend(symbol_reference_targets(source_path, source, nodes))
        for target_path, relation_type, evidence in targets:
            if target_path == source_path or target_path not in node_by_path:
                continue
            is_async = relation_type != "test" and evidence_is_async(source, evidence)
            edge_type = "async" if is_async else relation_type
            key = (source_path, target_path, edge_type)
            existing = edge_map.get(key)
            if existing:
                if evidence not in existing["evidence"] and len(existing["evidence"]) < 4:
                    existing["evidence"].append(evidence)
                continue
            edge_map[key] = {
                "id": f"edge:{len(edge_map) + 1}",
                "source": file_id(source_path),
                "target": file_id(target_path),
                "type": edge_type,
                "label": relation_label(edge_type),
                "async": is_async,
                "confidence": "high" if relation_type in {"import", "test"} else "medium",
                "evidence": [evidence],
            }
    add_async_signal_edges(edge_map, sources)
    return list(edge_map.values())


def discover_go_modules(repository: Path, sources: dict[str, str]) -> list[tuple[Path, str]]:
    modules: list[tuple[Path, str]] = []
    seen: set[Path] = set()
    for relative_path in sources:
        if Path(relative_path).suffix != ".go":
            continue
        current = (repository / relative_path).parent
        while current == repository or repository in current.parents:
            candidate = current / "go.mod"
            if candidate.is_file() and candidate not in seen:
                seen.add(candidate)
                match = re.search(r"^module\s+(\S+)", read_source(candidate), re.MULTILINE)
                if match:
                    modules.append((candidate.parent, match.group(1)))
                break
            if current == repository:
                break
            current = current.parent
    return modules


def go_import_targets(
    source_path: str,
    source: str,
    paths_by_directory: dict[str, list[str]],
    node_by_path: dict[str, dict[str, Any]],
    modules: list[tuple[Path, str]],
) -> list[tuple[str, str, str]]:
    imports = extract_go_imports(source)
    results: list[tuple[str, str, str]] = []
    for module_root, module_name in modules:
        for imported in imports:
            if imported != module_name and not imported.startswith(module_name + "/"):
                continue
            suffix = imported[len(module_name):].lstrip("/")
            root_name = module_root.name
            candidate_directories = [suffix, str(Path(root_name) / suffix)]
            for directory in candidate_directories:
                candidates = [
                    target
                    for target in paths_by_directory.get(directory, [])
                    if Path(target).suffix == ".go" and not is_test_path(target)
                ]
                if not candidates:
                    continue
                matches: list[tuple[str, list[str]]] = []
                for target in candidates:
                    names = [
                        module["name"]
                        for module in node_by_path[target].get("modules", [])
                        if len(module.get("name", "")) >= 4
                    ]
                    referenced = ordered_references(source, names)
                    if referenced:
                        matches.append((target, referenced))
                if matches:
                    for target, referenced in matches:
                        relation = "test" if is_test_path(source_path) else "call"
                        results.append((target, relation, f"references {', '.join(referenced[:5])}"))
                else:
                    target = sorted(candidates)[0]
                    relation = "test" if is_test_path(source_path) else "import"
                    results.append((target, relation, f"imports {imported}"))
                break
    return results


def extract_go_imports(source: str) -> list[str]:
    imports = re.findall(
        r"^\s*import\s+(?:[A-Za-z_]\w*\s+)?\"([^\"]+)\"",
        source,
        re.MULTILINE,
    )
    for block in re.findall(r"^\s*import\s*\((.*?)^\s*\)", source, re.MULTILINE | re.DOTALL):
        imports.extend(re.findall(r"(?:^|\n)\s*(?:[A-Za-z_]\w*\s+)?\"([^\"]+)\"", block))
    return imports


def javascript_imports(source: str) -> list[str]:
    return re.findall(r"(?:from\s+|require\s*\(|import\s*\()\s*[\"']([^\"']+)", source)


def relative_import_targets(
    source_path: str,
    source: str,
    node_by_path: dict[str, dict[str, Any]],
    imports: list[str],
) -> list[tuple[str, str, str]]:
    del source
    results = []
    source_directory = Path(source_path).parent
    for imported in imports:
        if not imported.startswith("."):
            continue
        base = (source_directory / imported).as_posix()
        candidates = [base, *[base + suffix for suffix in (".js", ".jsx", ".ts", ".tsx", ".json")]]
        candidates.extend((Path(base) / f"index{suffix}").as_posix() for suffix in (".js", ".jsx", ".ts", ".tsx"))
        for candidate in candidates:
            normalized = str(Path(candidate))
            if normalized in node_by_path:
                relation = "test" if is_test_path(source_path) and not is_test_path(normalized) else "import"
                results.append((normalized, relation, f"imports {imported}"))
                break
    return results


def python_import_targets(source_path: str, source: str, node_by_path: dict[str, dict[str, Any]]) -> list[tuple[str, str, str]]:
    modules = re.findall(r"^\s*(?:from|import)\s+([.A-Za-z0-9_]+)", source, re.MULTILINE)
    results = []
    for imported in modules:
        normalized = imported.lstrip(".").replace(".", "/")
        for candidate in (normalized + ".py", normalized + "/__init__.py"):
            if candidate in node_by_path:
                relation = "test" if is_test_path(source_path) and not is_test_path(candidate) else "import"
                results.append((candidate, relation, f"imports {imported}"))
    return results


def symbol_reference_targets(source_path: str, source: str, nodes: list[dict[str, Any]]) -> list[tuple[str, str, str]]:
    source_directory = str(Path(source_path).parent)
    source_suffix = Path(source_path).suffix.lower()
    if source_suffix not in {".go", ".py", ".js", ".jsx", ".ts", ".tsx", ".rs", ".java", ".kt", ".kts", ".cs"}:
        return []
    results: list[tuple[str, str, str]] = []
    for target in nodes:
        target_path = str(target["path"])
        if (
            target_path == source_path
            or str(Path(target_path).parent) != source_directory
            or Path(target_path).suffix.lower() != source_suffix
            or (not is_test_path(source_path) and is_test_path(target_path))
        ):
            continue
        names = [module["name"] for module in target.get("modules", []) if len(module.get("name", "")) >= 4]
        references = ordered_references(source, names)
        if references:
            relation = "test" if is_test_path(source_path) and not is_test_path(target_path) else "call"
            results.append((target_path, relation, f"references {', '.join(references[:5])}"))
    return results


def ordered_references(source: str, names: list[str]) -> list[str]:
    references = [name for name in names if re.search(rf"\b{re.escape(name)}\b", source)]
    return sorted(
        references,
        key=lambda name: (not evidence_is_async(source, f"references {name}"), names.index(name)),
    )


def evidence_is_async(source: str, evidence: str) -> bool:
    tokens = re.findall(r"[A-Za-z_]\w*", evidence)
    if not tokens:
        return False
    lines = source.splitlines()
    for index, line in enumerate(lines):
        if any(re.search(rf"\b{re.escape(token)}\b", line) for token in tokens):
            window = " ".join(lines[max(0, index - 1): index + 2])
            if ASYNC_TERMS.search(window):
                return True
    return False


def add_async_signal_edges(
    edge_map: dict[tuple[str, str, str], dict[str, Any]], sources: dict[str, str]
) -> None:
    producer_pattern = re.compile(
        r"\b(?:Publish|Emit|Enqueue|Dispatch|Produce)\w*\s*\([^\n\"']*[\"']([^\"']+)[\"']",
        re.IGNORECASE,
    )
    consumer_pattern = re.compile(
        r"\b(?:Subscribe|Consume|On|RegisterHandler)\w*\s*\([^\n\"']*[\"']([^\"']+)[\"']",
        re.IGNORECASE,
    )
    producers: dict[str, set[str]] = defaultdict(set)
    consumers: dict[str, set[str]] = defaultdict(set)
    for path, source in sources.items():
        for signal in producer_pattern.findall(source):
            producers[signal].add(path)
        for signal in consumer_pattern.findall(source):
            consumers[signal].add(path)
    for signal in sorted(set(producers) & set(consumers)):
        for source_path in producers[signal]:
            for target_path in consumers[signal]:
                if source_path == target_path:
                    continue
                key = (source_path, target_path, "async")
                if key in edge_map:
                    continue
                edge_map[key] = {
                    "id": f"edge:{len(edge_map) + 1}",
                    "source": file_id(source_path),
                    "target": file_id(target_path),
                    "type": "async",
                    "label": f"event {signal}",
                    "async": True,
                    "confidence": "high",
                    "evidence": [f"publishes and consumes {signal}"],
                }


def relation_label(relation_type: str) -> str:
    return {
        "import": "depends on",
        "call": "uses symbol from",
        "test": "tests",
        "async": "async relation",
    }.get(relation_type, relation_type)


def is_test_path(path: str) -> bool:
    lowered = path.lower()
    return any(token in lowered for token in ("_test.", ".test.", ".spec.", "/tests/", "/test/"))


def file_id(path: str) -> str:
    return "file:" + path


def main() -> int:
    import argparse

    parser = argparse.ArgumentParser()
    parser.add_argument("--context", required=True)
    parser.add_argument("--analysis")
    parser.add_argument("--output")
    args = parser.parse_args()
    context = json.loads(Path(args.context).read_text(encoding="utf-8"))
    analysis = json.loads(Path(args.analysis).read_text(encoding="utf-8")) if args.analysis else None
    graph = build_relationship_graph(context, analysis)
    rendered = json.dumps(graph, indent=2)
    if args.output:
        Path(args.output).write_text(rendered, encoding="utf-8")
    else:
        print(rendered)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
