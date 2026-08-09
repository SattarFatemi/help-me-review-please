---
name: help-me-review-please
description: Review a coworker's merge-request branch in a local browser interface with a unified diff, architecture-focused findings, explanations for every substantive hunk, selected-line questions, review progress, and copyable GitLab comments. Use when the user asks to review the current branch or an MR branch, wants help understanding a diff, wants to reduce missed review issues, or explicitly requests an interactive local review UI.
---

# Help Me Review Please

Review the checked-out branch, produce evidence-backed annotations, and launch the bundled local UI with diff and relationship-graph views. Keep the repository unchanged.

## Workflow

1. Work from the repository root. Treat the current checked-out branch as the MR branch.
2. Locate this skill directory and create a temporary session directory outside the repository.
3. Collect committed diff context:

```bash
python3 <skill-dir>/scripts/collect_review_context.py --output <temp-dir>/context.json
```

Pass `--base <ref>` when the user specifies a base branch. Do not include uncommitted changes unless explicitly requested.

4. Read `<temp-dir>/context.json`, relevant changed files, nearby repository patterns, repository instructions, and tests. Use commits as evidence for intent.
   If `hunks` is empty, report that there are no committed changes against the selected base and do not launch the UI.
5. Write `<temp-dir>/analysis.json` conforming to `references/analysis-schema.json`.
6. Cover every substantive hunk with at least one `explanation` annotation. Add `finding` annotations only for concrete reviewer-relevant concerns.
7. Launch the local UI:

```bash
python3 <skill-dir>/scripts/launch_review.py \
  --context <temp-dir>/context.json \
  --analysis <temp-dir>/analysis.json
```

8. Return the printed local URL prominently. Mention that the server is loopback-only and temporary. Keep the response short; the detailed review belongs in the UI.

The UI includes `/graph.html`, which maps changed files, lets reviewers expand files into symbols or configuration sections, and highlights direct and asynchronous relationships inferred from repository evidence.

## Review Priorities

Emphasize architectural fit while still covering conventional review risks:

1. Wrong layer, file, module, or responsibility.
2. Existing abstraction or repository pattern ignored.
3. Redundant implementation or duplicated domain rule.
4. Unnecessary abstraction, indirection, or scope expansion.
5. Dependency-direction or module-boundary violation.
6. Correctness, edge cases, security, performance, and operations.
7. Missing, weak, or implementation-mirroring tests.

Distinguish severity from confidence. Do not invent concerns to fill categories. Explain why each finding matters and cite repository evidence such as analogous code, dependency direction, call sites, tests, or project instructions.

## Annotation Rules

- Use hunk IDs exactly as provided in `context.json`.
- Anchor modified or added behavior directly to actual `+` lines on the new side and deleted behavior directly to actual `-` lines on the old side. Do not anchor annotations to nearby unchanged context lines; refer to that context in `details` or `evidence` instead.
- For each file, write a concise two-sentence summary covering what changed and the file's role in the MR.
- For each annotation, use `summary` to explain the observable behavior change in one or two sentences. Use `details` for two or three concise sentences covering how the code participates in the wider flow, why the implementation matters, and what the reviewer should verify.
- Describe behavior and intent rather than merely restating syntax. Keep hover summaries short; put supporting reasoning in `details` and concrete repository references in `evidence`.
- Use `explanation` for understanding and `finding` for a concern requiring reviewer attention.
- Mark informational explanations with severity `info`.
- Avoid style-only comments unless they reveal a repository convention or maintenance risk.
- Phrase uncertain conclusions as questions and lower the confidence.

## Safety

- Never edit the reviewed repository.
- Launch follow-up Codex calls in read-only, ephemeral mode.
- Bind the server only to `127.0.0.1`.
- Do not post to GitLab. The reviewer chooses and copies comments manually.
