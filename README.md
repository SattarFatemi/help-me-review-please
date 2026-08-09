# Help Me Review Please

`help-me-review-please` is a Codex skill for reviewing a checked-out merge-request branch in a local browser UI.

![Help Me Review Please interface](assets/footages/help-me-review-please-banner.png)

## Install

Requirements: Git, Python 3.10+, and an authenticated Codex CLI.

```bash
git clone https://github.com/SattarFatemi/help-me-review-please.git \
  ~/.codex/skills/help-me-review-please
```

Start a new Codex session so the skill is discovered.

## Review a Branch

1. Check out the branch you want to review and open Codex from that repository.
2. Ask Codex:

```text
Use $help-me-review-please to review the current branch.
```

To choose a specific base branch:

```text
Use $help-me-review-please to review the current branch against origin/develop.
```

3. Open the local URL returned by Codex. The review server runs only on `127.0.0.1`.

By default, the skill reviews committed changes only. Ask explicitly if you also want uncommitted changes considered.

## Use the Review UI

### Diff View

- Read the MR overview and file summaries first.
- Open line markers to see **what changed**, **why it matters**, supporting evidence, and any reviewer finding.
- Select one or more lines to ask Codex a focused question or locate the file in the graph.
- Mark hunks as reviewed and use `j` / `k` to move between hunks.
- Add useful findings to the review queue, edit them, and copy them into GitLab.

### Graph View

- Explore changed files and their inferred imports, calls, tests, events, queues, and async relationships.
- Click a file to expand its functions, types, classes, or configuration sections.
- Select a file or module to read its change description, code range, and related review notes.
- Drag nodes, filter relationship types, search, zoom, and return to the corresponding diff.

Layout, filters, selection, expansion, and review progress persist locally while you move between views.

## Review Focus

The skill prioritizes architecture and repository fit, then checks correctness, security, performance, operations, maintainability, and tests. It explains every substantive diff hunk and only raises findings when there is concrete reviewer-relevant evidence.

## Safety

- The reviewed repository is not modified.
- Follow-up Codex questions run read-only in ephemeral sessions.
- The server is loopback-only and temporary.
- The skill does not authenticate with GitLab or post comments automatically.
- Use **Stop server** in the UI when finished.

## Development

Run the basic checks from the repository root:

```bash
python3 -m py_compile scripts/*.py
node --check assets/app.js
node --check assets/graph.js
python3 -m json.tool references/analysis-schema.json >/dev/null
python3 -m json.tool references/question-answer-schema.json >/dev/null
```
