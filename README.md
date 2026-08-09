# Help Me Review Please

`help-me-review-please` is a Codex skill that turns a checked-out merge-request branch into a local, annotated review experience.

It helps reviewers understand changes faster, focus on architecture and repository fit, track which hunks they have reviewed, ask questions about selected lines, and prepare comments for GitLab without granting the tool permission to post them.

![Help Me Review Please interface](assets/footages/help-me-review-please-banner.png)

## Features

- Unified diff served on `127.0.0.1`
- Explanations for every substantive diff hunk
- Architecture-focused findings with evidence and confidence
- Correctness, security, performance, operations, and test checks
- Hover previews and pinned finding details
- Per-hunk review progress
- Selected-line questions through read-only, ephemeral `codex exec` calls
- Per-question reasoning effort selection with a `medium` default
- Animated character-wave feedback while Codex is answering
- Editable review queue with clipboard export
- Interactive MR relationship graph with expandable file modules
- Dependency, call, test, event, queue, and other async relationship visualization
- Persistent graph positions, expansion, selection, filters, and viewport across page navigation
- Selected diff lines can focus their corresponding file node in the graph
- No GitLab token or hosted service required

## Requirements

- Git
- Python 3.10 or newer
- Codex CLI installed and authenticated
- A local checkout of the branch you want to review

## Installation

Copy or clone this repository into your Codex skills directory:

```bash
git clone https://github.com/SattarFatemi/help-me-review-please.git \
  ~/.codex/skills/help-me-review-please
```

Start a new Codex session after installation so the skill is discovered.

## Usage

Check out and fetch the branch you want to review, then ask Codex:

```text
Use $help-me-review-please to review the current branch.
```

To select a different base:

```text
Use $help-me-review-please to review the current branch against origin/develop.
```

Codex collects the committed branch diff, creates structured review annotations, starts the local UI, and returns its URL.

## Review Workflow

1. Read the MR overview and review focus.
2. Move through the unified diff and inspect annotation markers.
3. Mark hunks as reviewed to avoid skipping changes.
4. Select unclear lines and ask Codex a focused question.
5. Add useful findings or answers to the review queue.
6. Edit and copy comments into the GitLab MR.
7. Stop the local server from the UI when finished.

## Safety

- The review server binds only to `127.0.0.1`.
- Follow-up Codex calls use read-only sandboxing and ephemeral sessions.
- The skill does not modify the reviewed repository.
- The skill does not authenticate with GitLab or post comments automatically.
- Uncommitted changes are excluded unless the user explicitly requests them.

## Project Structure

```text
help-me-review-please/
├── SKILL.md
├── agents/openai.yaml
├── assets/
│   ├── app.js
│   ├── footages/
│   │   └── help-me-review-please-banner.png
│   ├── graph.css
│   ├── graph.html
│   ├── graph.js
│   ├── index.html
│   └── styles.css
├── references/
│   ├── analysis-schema.json
│   └── question-answer-schema.json
└── scripts/
    ├── build_relationship_graph.py
    ├── collect_review_context.py
    ├── launch_review.py
    └── review_server.py
```

## Development

Run the basic checks from the repository root:

```bash
python3 -m py_compile scripts/*.py
node --check assets/app.js
node --check assets/graph.js
python3 -m json.tool references/analysis-schema.json >/dev/null
python3 -m json.tool references/question-answer-schema.json >/dev/null
```

Validate the skill with the `quick_validate.py` script bundled with Codex's `skill-creator` skill.

## Status

This is an intentionally small first version. GitLab API posting, browser extensions, hosted collaboration, and multiple AI providers are out of scope for now.
