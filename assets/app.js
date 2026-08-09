"use strict";

const state = {
  context: null,
  analysis: null,
  files: [],
  filters: new Set(),
  selected: new Set(),
  lastSelected: null,
  lineById: new Map(),
  annotationsByLine: new Map(),
  queue: [],
  reviewed: new Set(),
  reasoningEffort: "medium",
};

const categories = ["architecture", "maintainability", "correctness", "security", "performance", "operations", "tests", "explanation"];
const byId = (id) => document.getElementById(id);

async function boot() {
  const response = await fetch("/api/session");
  const payload = await response.json();
  state.context = payload.context;
  state.analysis = payload.analysis;
  state.files = parseDiff(state.context.diff || "");
  state.annotationsByLine = mapAnnotationsToChangedLines();
  restoreState();
  renderHeader();
  renderFilters();
  renderFiles();
  renderQueue();
  bindActions();
  requestAnimationFrame(scrollToLocationHash);
}

function parseDiff(diff) {
  const files = [];
  let file = null;
  let hunk = null;
  let oldLine = 0;
  let newLine = 0;
  let hunkNumber = 0;

  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      file = { path: "", oldPath: "", hunks: [] };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;
    if (raw.startsWith("--- ")) {
      file.oldPath = cleanDiffPath(raw.slice(4));
      continue;
    }
    if (raw.startsWith("+++ ")) {
      file.path = cleanDiffPath(raw.slice(4));
      if (file.path === "/dev/null") file.path = file.oldPath;
      continue;
    }
    const match = raw.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
    if (match) {
      hunkNumber += 1;
      oldLine = Number(match[1]);
      newLine = Number(match[3]);
      hunk = { id: `h${hunkNumber}`, header: raw, lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk || raw.startsWith("\\ No newline")) continue;

    let type = "context";
    let lineOld = oldLine;
    let lineNew = newLine;
    if (raw.startsWith("+")) {
      type = "add";
      lineOld = null;
      newLine += 1;
    } else if (raw.startsWith("-")) {
      type = "remove";
      lineNew = null;
      oldLine += 1;
    } else {
      oldLine += 1;
      newLine += 1;
    }
    const line = {
      id: `${hunk.id}:${hunk.lines.length}`,
      hunkId: hunk.id,
      path: file.path,
      type,
      oldLine: lineOld,
      newLine: lineNew,
      text: raw.slice(1),
      raw,
    };
    hunk.lines.push(line);
    state.lineById.set(line.id, line);
  }
  return files.filter((entry) => entry.path && entry.hunks.length);
}

function cleanDiffPath(path) {
  const value = path.trim();
  return value.startsWith("a/") || value.startsWith("b/") ? value.slice(2) : value;
}

function renderHeader() {
  const context = state.context;
  byId("branch-meta").textContent = `${context.branch} → ${context.base_ref} · ${context.files.length} changed files${context.has_uncommitted_changes ? " · uncommitted changes excluded" : ""}`;
  byId("overview-summary").textContent = state.analysis.overview?.summary || "No overview supplied.";
  byId("overview-intent").textContent = state.analysis.overview?.intent || "";
  byId("reasoning-effort").value = state.reasoningEffort;
  updateProgress();
}

function renderFilters() {
  const root = byId("filters");
  root.replaceChildren();
  for (const category of categories) {
    const count = annotations().filter((item) => item.category === category).length;
    if (!count) continue;
    const button = document.createElement("button");
    button.className = `filter${state.filters.has(category) ? " active" : ""}`;
    button.textContent = `${category} ${count}`;
    button.addEventListener("click", () => {
      state.filters.has(category) ? state.filters.delete(category) : state.filters.add(category);
      renderFilters();
      renderFiles();
    });
    root.append(button);
  }
}

function renderFiles() {
  const nav = byId("file-list");
  const root = byId("diff-root");
  nav.replaceChildren();
  root.replaceChildren();

  for (const file of state.files) {
    const fileId = `file-${slug(file.path)}`;
    const link = document.createElement("a");
    link.href = `#${fileId}`;
    link.textContent = file.path;
    nav.append(link);

    const card = element("section", "file-card");
    card.id = fileId;
    const header = element("header", "file-header");
    const label = document.createElement("div");
    const code = document.createElement("code");
    code.textContent = file.path;
    label.append(code);
    const summary = fileSummary(file.path);
    if (summary) {
      const summaryElement = element("span", "file-summary");
      summaryElement.textContent = summary;
      label.append(summaryElement);
    }
    header.append(label);
    const content = element("div", "file-content");

    for (const hunk of file.hunks) content.append(renderHunk(file, hunk));
    card.append(header, content);
    root.append(card);
  }
}

function renderHunk(file, hunk) {
  const container = element("section", "hunk");
  container.dataset.hunkId = hunk.id;
  const header = element("header", "hunk-header");
  const title = document.createElement("span");
  title.textContent = hunk.header;
  const toggle = element("button", `review-toggle${state.reviewed.has(hunk.id) ? " reviewed" : ""}`);
  toggle.textContent = state.reviewed.has(hunk.id) ? "Reviewed" : "Mark reviewed";
  toggle.addEventListener("click", () => {
    state.reviewed.has(hunk.id) ? state.reviewed.delete(hunk.id) : state.reviewed.add(hunk.id);
    persistState();
    renderFiles();
    updateProgress();
  });
  header.append(title, toggle);
  container.append(header);

  for (const line of hunk.lines) {
    const row = element("div", `diff-line ${line.type}`);
    row.id = `line-${slug(line.id)}`;
    row.dataset.lineId = line.id;
    if (state.selected.has(line.id)) row.classList.add("selected");

    const oldNumber = element("span", "line-number");
    oldNumber.textContent = line.oldLine ?? "";
    const newNumber = element("span", "line-number");
    newNumber.textContent = line.newLine ?? "";
    oldNumber.addEventListener("click", (event) => selectLine(line, event.shiftKey));
    newNumber.addEventListener("click", (event) => selectLine(line, event.shiftKey));

    const markerCell = element("span", "marker-cell");
    const matches = annotationsForLine(line);
    if (matches.length) markerCell.append(makeMarker(matches));

    const code = element("span", "code");
    code.textContent = line.raw;
    code.addEventListener("click", (event) => selectLine(line, event.shiftKey));
    row.append(oldNumber, newNumber, markerCell, code);
    container.append(row);
  }
  return container;
}

function makeMarker(matches) {
  const primary = matches.find((item) => item.kind === "finding") || matches[0];
  const marker = element("button", `marker ${primary.kind} ${primary.severity} ${primary.category}`);
  marker.setAttribute("aria-label", `${matches.length} annotation${matches.length === 1 ? "" : "s"}`);
  marker.addEventListener("click", () => showAnnotations(matches));
  marker.addEventListener("mouseenter", (event) => showHover(primary, event));
  marker.addEventListener("mousemove", positionHover);
  marker.addEventListener("mouseleave", hideHover);
  return marker;
}

function mapAnnotationsToChangedLines() {
  const mapped = new Map();
  for (const annotation of annotations()) {
    for (const anchor of annotation.anchors || []) {
      const line = markerLineForAnchor(anchor);
      if (!line) continue;
      const items = mapped.get(line.id) || [];
      if (!items.some((item) => item.id === annotation.id)) items.push(annotation);
      mapped.set(line.id, items);
    }
  }
  return mapped;
}

function markerLineForAnchor(anchor) {
  const file = state.files.find((item) => item.path === anchor.path);
  const hunk = file?.hunks.find((item) => item.id === anchor.hunk_id);
  if (!hunk) return null;
  const changed = hunk.lines.filter((line) => lineMatchesSide(line, anchor.side));
  const anchoredChanges = changed.filter((line) => lineMatchesRange(line, anchor));
  if (anchoredChanges.length) return anchoredChanges[0];
  if (changed.length) {
    return changed.reduce((nearest, line) => (
      distanceFromAnchor(line, anchor) < distanceFromAnchor(nearest, anchor) ? line : nearest
    ));
  }
  return hunk.lines.find((line) => lineMatchesRange(line, anchor)) || null;
}

function lineMatchesSide(line, side) {
  if (side === "new") return line.type === "add";
  if (side === "old") return line.type === "remove";
  return line.type === "add" || line.type === "remove";
}

function lineMatchesRange(line, anchor) {
  if (anchor.side === "new") return line.newLine !== null && inRange(line.newLine, anchor);
  if (anchor.side === "old") return line.oldLine !== null && inRange(line.oldLine, anchor);
  return (line.newLine !== null && inRange(line.newLine, anchor)) || (line.oldLine !== null && inRange(line.oldLine, anchor));
}

function distanceFromAnchor(line, anchor) {
  const lineNumber = anchor.side === "old" ? line.oldLine : anchor.side === "new" ? line.newLine : line.newLine ?? line.oldLine;
  if (lineNumber < anchor.start_line) return anchor.start_line - lineNumber;
  if (lineNumber > anchor.end_line) return lineNumber - anchor.end_line;
  return 0;
}

function annotationsForLine(line) {
  return (state.annotationsByLine.get(line.id) || []).filter((annotation) => (
    !state.filters.size || state.filters.has(annotation.category)
  ));
}

function inRange(line, anchor) {
  return line >= anchor.start_line && line <= anchor.end_line;
}

function showAnnotations(items) {
  const root = byId("details-content");
  root.replaceChildren();
  for (const item of items) {
    const card = element("article", `annotation-card ${item.kind} ${item.severity}`);
    const badges = element("div", "badges");
    for (const value of [item.kind, item.category, item.severity, `${item.confidence} confidence`]) {
      const badge = element("span", "badge");
      badge.textContent = value;
      badges.append(badge);
    }
    const title = document.createElement("h3");
    title.textContent = item.title;
    const location = element("div", "annotation-location");
    location.textContent = annotationLocation(item);
    const summaryLabel = element("strong", "annotation-label");
    summaryLabel.textContent = "What changed";
    const summary = element("p", "annotation-copy");
    summary.textContent = item.summary;
    const detailsLabel = element("strong", "annotation-label");
    detailsLabel.textContent = "Why it matters";
    const details = element("p", "annotation-copy muted");
    details.textContent = item.details;
    card.append(badges, title, location, summaryLabel, summary, detailsLabel, details);
    if (item.evidence?.length) {
      const evidenceLabel = element("strong", "annotation-label");
      evidenceLabel.textContent = "Evidence";
      const list = element("ul", "evidence");
      for (const evidence of item.evidence) {
        const entry = document.createElement("li");
        entry.textContent = evidence;
        list.append(entry);
      }
      card.append(evidenceLabel, list);
    }
    if (item.kind === "finding") {
      const add = element("button", "draft-button");
      add.textContent = "Add to review queue";
      add.addEventListener("click", () => addComment(commentLocation(item), item.suggested_comment || item.summary));
      card.append(add);
    }
    root.append(card);
  }
}

function showHover(item, event) {
  const card = byId("hover-card");
  card.replaceChildren();
  const title = document.createElement("strong");
  title.textContent = item.title;
  const summary = document.createElement("p");
  summary.textContent = item.summary;
  card.append(title, summary);
  card.hidden = false;
  positionHover(event);
}

function positionHover(event) {
  const card = byId("hover-card");
  card.style.left = `${Math.min(event.clientX + 14, window.innerWidth - 330)}px`;
  card.style.top = `${Math.min(event.clientY + 14, window.innerHeight - 150)}px`;
}

function hideHover() { byId("hover-card").hidden = true; }

function selectLine(line, extend) {
  if (!extend || !state.lastSelected) {
    state.selected.clear();
    state.selected.add(line.id);
  } else {
    const all = [...state.lineById.values()];
    const start = all.findIndex((entry) => entry.id === state.lastSelected);
    const end = all.findIndex((entry) => entry.id === line.id);
    if (start >= 0 && end >= 0 && all[start].path === line.path) {
      state.selected.clear();
      for (const entry of all.slice(Math.min(start, end), Math.max(start, end) + 1)) {
        if (entry.path === line.path) state.selected.add(entry.id);
      }
    }
  }
  state.lastSelected = line.id;
  renderFiles();
  updateSelection();
}

function updateSelection() {
  const lines = selectedLines();
  const hasText = Boolean(byId("question-input").value.trim());
  byId("selection-label").textContent = lines.length ? `${lines.length} line${lines.length === 1 ? "" : "s"} selected in ${lines[0].path}` : "No lines selected; the question or comment will apply to the whole MR.";
  byId("ask-button").disabled = !hasText;
  byId("add-comment-button").disabled = !hasText;
  byId("show-in-graph-button").disabled = !lines.length;
}

async function askQuestion() {
  const question = byId("question-input").value.trim();
  const selection = selectedLines().map((line) => ({
    hunk_id: line.hunkId,
    path: line.path,
    old_line: line.oldLine,
    new_line: line.newLine,
    type: line.type,
    text: line.raw,
  }));
  if (!question) return;
  const result = byId("question-result");
  result.className = "question-result spinner";
  renderThinkingIndicator(result);
  byId("ask-button").disabled = true;
  try {
    const response = await fetch("/api/question", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question, selection, reasoning_effort: state.reasoningEffort }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "Question failed");
    result.className = "question-result annotation-card";
    result.replaceChildren();
    const answer = document.createElement("p");
    answer.textContent = payload.answer;
    result.append(answer);
    if (payload.draft_comment) {
      const button = document.createElement("button");
      button.textContent = "Add answer to review queue";
      button.addEventListener("click", () => addComment(selectionLocation(selection), payload.draft_comment));
      result.append(button);
    }
  } catch (error) {
    result.className = "question-result annotation-card high";
    result.textContent = error.message;
  } finally {
    updateSelection();
  }
}

function renderThinkingIndicator(root) {
  root.replaceChildren();
  const indicator = element("div", "thinking-indicator");
  indicator.setAttribute("role", "status");
  indicator.setAttribute("aria-label", "Asking Codex");
  for (const [index, character] of [..."Asking Codex…"].entries()) {
    const span = element("span", "thinking-character");
    span.setAttribute("aria-hidden", "true");
    span.textContent = character === " " ? "\u00a0" : character;
    span.style.animationDelay = `${index * 65}ms`;
    indicator.append(span);
  }
  root.append(indicator);
}

function addManualComment() {
  const input = byId("question-input");
  const text = input.value.trim();
  if (!text) return;
  const selection = selectedLines().map((line) => ({
    path: line.path,
    old_line: line.oldLine,
    new_line: line.newLine,
  }));
  addComment(selectionLocation(selection), text);
  input.value = "";
  updateSelection();
}

function showSelectionInGraph() {
  const lines = selectedLines();
  if (!lines.length) return;
  const nodeId = `file:${lines[0].path}`;
  window.location.href = `/graph.html?focus=${encodeURIComponent(nodeId)}`;
}

function addComment(location, text) {
  state.queue.push({ id: crypto.randomUUID(), location, text });
  persistState();
  renderQueue();
  toast("Added to review queue");
}

function renderQueue() {
  const root = byId("review-queue");
  root.replaceChildren();
  root.className = `review-queue${state.queue.length ? "" : " empty"}`;
  if (!state.queue.length) {
    root.textContent = "No draft comments yet.";
    return;
  }
  for (const item of state.queue) {
    const card = element("article", "queue-item");
    const meta = element("div", "queue-meta");
    meta.textContent = item.location;
    const input = document.createElement("textarea");
    input.value = item.text;
    input.addEventListener("change", () => {
      item.text = input.value;
      persistState();
    });
    const actions = element("div", "queue-actions");
    const copy = element("button", "secondary");
    copy.textContent = "Copy";
    copy.addEventListener("click", () => copyText(formatComment(item)));
    const remove = element("button", "danger");
    remove.textContent = "Remove";
    remove.addEventListener("click", () => {
      state.queue = state.queue.filter((entry) => entry.id !== item.id);
      persistState();
      renderQueue();
    });
    actions.append(copy, remove);
    card.append(meta, input, actions);
    root.append(card);
  }
}

function bindActions() {
  byId("question-input").addEventListener("input", updateSelection);
  byId("reasoning-effort").addEventListener("change", (event) => {
    state.reasoningEffort = event.target.value;
    persistState();
  });
  byId("ask-button").addEventListener("click", askQuestion);
  byId("add-comment-button").addEventListener("click", addManualComment);
  byId("show-in-graph-button").addEventListener("click", showSelectionInGraph);
  byId("copy-all").addEventListener("click", () => {
    if (!state.queue.length) return toast("Review queue is empty");
    copyText(state.queue.map(formatComment).join("\n\n---\n\n"));
  });
  byId("stop-server").addEventListener("click", async () => {
    await fetch("/api/shutdown", { method: "POST" });
    document.body.replaceChildren(Object.assign(document.createElement("p"), { textContent: "Review server stopped. You may close this tab." }));
  });
  window.addEventListener("keydown", (event) => {
    if (event.key === "j" && !isTyping(event.target)) jumpHunk(1);
    if (event.key === "k" && !isTyping(event.target)) jumpHunk(-1);
  });
}

function jumpHunk(direction) {
  const hunks = [...document.querySelectorAll(".hunk")];
  if (!hunks.length) return;
  const current = hunks.findIndex((node) => node.getBoundingClientRect().top > 70);
  const index = Math.max(0, Math.min(hunks.length - 1, (current < 0 ? 0 : current) + direction));
  hunks[index].scrollIntoView({ behavior: "smooth", block: "start" });
}

function scrollToLocationHash() {
  if (!window.location.hash) return;
  const id = decodeURIComponent(window.location.hash.slice(1));
  const target = document.getElementById(id);
  if (!target) return;
  target.scrollIntoView({ block: "start" });
  const topbar = document.querySelector(".topbar");
  const offset = (topbar?.getBoundingClientRect().height || 66) + 10;
  window.scrollBy({ top: -offset, left: 0 });
}

function isTyping(target) { return target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement; }
function selectedLines() { return [...state.selected].map((id) => state.lineById.get(id)).filter(Boolean); }
function annotations() { return Array.isArray(state.analysis.annotations) ? state.analysis.annotations : []; }
function fileSummary(path) { return state.analysis.files?.find((file) => file.path === path)?.summary || ""; }
function commentLocation(item) { const anchor = item.anchors?.[0]; return anchor ? `${anchor.path}:${anchor.start_line}` : "MR overview"; }
function annotationLocation(item) {
  const anchors = item.anchors || [];
  if (!anchors.length) return "MR overview";
  const locations = anchors.map((anchor) => {
    const range = anchor.start_line === anchor.end_line ? `${anchor.start_line}` : `${anchor.start_line}–${anchor.end_line}`;
    return `${anchor.path}:${range}`;
  });
  return [...new Set(locations)].join(" · ");
}
function selectionLocation(selection) {
  if (!selection.length) return "MR overview";
  const first = selection[0];
  const last = selection[selection.length - 1];
  const firstLine = first.new_line ?? first.old_line;
  const lastLine = last.new_line ?? last.old_line;
  return first.path === last.path && firstLine !== lastLine ? `${first.path}:${firstLine}-${lastLine}` : `${first.path}:${firstLine}`;
}
function formatComment(item) { return `${item.location}\n\n${item.text.trim()}`; }
function slug(value) { return value.replace(/[^a-zA-Z0-9_-]/g, "-"); }
function element(tag, className) { const node = document.createElement(tag); node.className = className; return node; }

function storageKey() { return `hmrp:${state.context.repository}:${state.context.head_sha}`; }
function restoreState() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey()) || "{}");
    state.queue = Array.isArray(saved.queue) ? saved.queue : [];
    state.reviewed = new Set(Array.isArray(saved.reviewed) ? saved.reviewed : []);
    state.reasoningEffort = ["low", "medium", "high", "xhigh"].includes(saved.reasoningEffort) ? saved.reasoningEffort : "medium";
  } catch { state.queue = []; state.reviewed = new Set(); }
}
function persistState() { localStorage.setItem(storageKey(), JSON.stringify({ queue: state.queue, reviewed: [...state.reviewed], reasoningEffort: state.reasoningEffort })); }
function updateProgress() {
  const total = state.files.reduce((count, file) => count + file.hunks.length, 0);
  byId("progress-label").textContent = `${state.reviewed.size}/${total} hunks reviewed`;
}
async function copyText(text) {
  await navigator.clipboard.writeText(text);
  toast("Copied to clipboard");
}
function toast(message) {
  const node = byId("toast");
  node.textContent = message;
  node.hidden = false;
  window.setTimeout(() => { node.hidden = true; }, 1800);
}

boot().catch((error) => {
  byId("diff-root").textContent = `Unable to load review: ${error.message}`;
});
