"use strict";

const SVG_NS = "http://www.w3.org/2000/svg";
const layerColors = {
  interface: "#61a8ff",
  application: "#a985ff",
  domain: "#f5d76e",
  infrastructure: "#ff76b8",
  configuration: "#f3ad63",
  tests: "#67d391",
  support: "#8d99b4",
};
const edgeColors = { import: "#71809d", call: "#61a8ff", test: "#67d391", async: "#ff76b8" };
const layerOrder = ["configuration", "interface", "application", "domain", "infrastructure", "support", "tests"];

const state = {
  graph: null,
  context: null,
  positions: new Map(),
  expanded: new Set(),
  pinned: new Set(),
  hiddenEdgeTypes: new Set(),
  selected: null,
  query: "",
  transform: { x: 0, y: 0, scale: 1 },
  dragging: null,
  panning: null,
  simulationFrame: null,
  restoredPositions: {},
};

const canvas = document.getElementById("graph-canvas");
const viewport = document.getElementById("viewport");
const edgeLayer = document.getElementById("edge-layer");
const internalEdgeLayer = document.getElementById("internal-edge-layer");
const nodeLayer = document.getElementById("node-layer");

async function boot() {
  const [sessionResponse, graphResponse] = await Promise.all([fetch("/api/session"), fetch("/api/graph")]);
  const session = await sessionResponse.json();
  state.context = session.context;
  state.graph = await graphResponse.json();
  const saved = loadLayout();
  initializePositions(saved);
  renderMeta();
  renderStats();
  renderFilters();
  renderLegend();
  bindControls();
  renderGraph();
  restoreWorkspace(saved);
  if (!Object.keys(saved.positions || {}).length) {
    startSimulation(230);
    requestAnimationFrame(fitGraph);
  }
  const focusId = new URLSearchParams(window.location.search).get("focus");
  if (focusId) requestAnimationFrame(() => focusFileNode(focusId));
}

function initializePositions(saved = {}) {
  const width = Math.max(canvas.clientWidth, 800);
  const height = Math.max(canvas.clientHeight, 600);
  state.pinned = new Set(saved.pinned || []);
  state.expanded = new Set(saved.expanded || []);
  state.hiddenEdgeTypes = new Set(saved.hiddenEdgeTypes || []);
  state.query = saved.query || "";
  state.restoredPositions = saved.positions || {};
  const grouped = new Map();
  for (const node of state.graph.nodes) {
    if (!grouped.has(node.layer)) grouped.set(node.layer, []);
    grouped.get(node.layer).push(node);
  }
  const activeLayers = layerOrder.filter((layer) => grouped.has(layer));
  activeLayers.forEach((layer, layerIndex) => {
    const nodes = grouped.get(layer).sort((a, b) => a.path.localeCompare(b.path));
    const targetX = 150 + (width - 300) * (activeLayers.length === 1 ? .5 : layerIndex / (activeLayers.length - 1));
    nodes.forEach((node, index) => {
      const spread = Math.min(height - 180, Math.max(140, nodes.length * 90));
      const targetY = height / 2 - spread / 2 + (index + .5) * (spread / nodes.length);
      const savedPosition = saved.positions?.[node.id];
      state.positions.set(node.id, {
        id: node.id,
        type: "file",
        x: savedPosition?.x ?? targetX + seededJitter(node.path, 32),
        y: savedPosition?.y ?? targetY + seededJitter(node.path + "y", 24),
        vx: 0,
        vy: 0,
        layer,
        fixed: state.pinned.has(node.id),
      });
    });
  });
}

function renderMeta() {
  document.getElementById("branch-meta").textContent = `${state.context.branch} → ${state.context.base_ref} · ${state.graph.stats.files} changed files`;
}

function renderStats() {
  const root = document.getElementById("stats");
  root.replaceChildren();
  for (const [value, label] of [
    [state.graph.stats.files, "files"],
    [state.graph.stats.modules, "modules"],
    [state.graph.stats.relations, "relations"],
    [state.graph.stats.async_relations, "async"],
  ]) {
    const card = html("div", "stat");
    const strong = document.createElement("strong");
    strong.textContent = value;
    const span = document.createElement("span");
    span.textContent = label;
    card.append(strong, span);
    root.append(card);
  }
}

function renderFilters() {
  const root = document.getElementById("edge-filters");
  root.replaceChildren();
  const counts = new Map();
  for (const edge of state.graph.edges) counts.set(edge.type, (counts.get(edge.type) || 0) + 1);
  for (const type of ["call", "import", "test", "async"]) {
    if (!counts.has(type)) continue;
    const row = html("div", `filter-row${state.hiddenEdgeTypes.has(type) ? " disabled" : ""}`);
    const label = html("span", "filter-label");
    const swatch = html("span", `line-swatch${type === "async" ? " async" : ""}`);
    swatch.style.color = edgeColors[type];
    const text = document.createElement("span");
    text.textContent = type === "call" ? "Symbol / call" : capitalize(type);
    label.append(swatch, text);
    const count = document.createElement("span");
    count.textContent = counts.get(type);
    row.append(label, count);
    row.addEventListener("click", () => {
      state.hiddenEdgeTypes.has(type) ? state.hiddenEdgeTypes.delete(type) : state.hiddenEdgeTypes.add(type);
      renderFilters();
      renderGraph();
      persistLayout();
    });
    root.append(row);
  }
}

function renderLegend() {
  const root = document.getElementById("layer-legend");
  root.replaceChildren();
  const counts = new Map();
  for (const node of state.graph.nodes) counts.set(node.layer, (counts.get(node.layer) || 0) + 1);
  for (const layer of layerOrder) {
    if (!counts.has(layer)) continue;
    const row = html("div", "legend-row");
    const label = html("span", "legend-label");
    const swatch = html("span", "swatch");
    swatch.style.color = layerColors[layer];
    swatch.style.background = layerColors[layer];
    const text = document.createElement("span");
    text.textContent = capitalize(layer);
    label.append(swatch, text);
    const count = document.createElement("span");
    count.textContent = counts.get(layer);
    row.append(label, count);
    root.append(row);
  }
}

function visibleNodes() {
  const nodes = state.graph.nodes.map((node) => ({ ...node, graphType: "file" }));
  for (const file of state.graph.nodes) {
    if (!state.expanded.has(file.id)) continue;
    for (const module of file.modules) nodes.push({ ...module, graphType: "module", parentId: file.id, path: file.path, layer: file.layer });
  }
  return nodes;
}

function visibleEdges() {
  return state.graph.edges.filter((edge) => !state.hiddenEdgeTypes.has(edge.type));
}

function startSimulation(iterations = 120) {
  if (state.simulationFrame) cancelAnimationFrame(state.simulationFrame);
  let remaining = iterations;
  const tick = () => {
    simulate();
    renderGraph();
    remaining -= 1;
    if (remaining > 0) state.simulationFrame = requestAnimationFrame(tick);
    else {
      state.simulationFrame = null;
      persistLayout();
    }
  };
  tick();
}

function simulate() {
  const nodes = visibleNodes();
  ensureModulePositions(nodes);
  const positions = nodes.map((node) => state.positions.get(node.id)).filter(Boolean);
  const width = Math.max(canvas.clientWidth, 800);
  const height = Math.max(canvas.clientHeight, 600);
  const activeLayers = layerOrder.filter((layer) => state.graph.nodes.some((node) => node.layer === layer));

  for (let left = 0; left < positions.length; left += 1) {
    for (let right = left + 1; right < positions.length; right += 1) {
      const a = positions[left];
      const b = positions[right];
      let dx = b.x - a.x;
      let dy = b.y - a.y;
      const distanceSquared = Math.max(dx * dx + dy * dy, 80);
      const distance = Math.sqrt(distanceSquared);
      const strength = (a.type === "file" && b.type === "file" ? 2600 : 620) / distanceSquared;
      dx /= distance;
      dy /= distance;
      a.vx -= dx * strength;
      a.vy -= dy * strength;
      b.vx += dx * strength;
      b.vy += dy * strength;
    }
  }

  for (const edge of visibleEdges()) applySpring(edge.source, edge.target, 190, .012);
  for (const node of nodes) {
    if (node.graphType === "module") applySpring(node.parentId, node.id, 105, .045);
  }

  for (const node of nodes) {
    const position = state.positions.get(node.id);
    if (!position || position.fixed) continue;
    if (node.graphType === "file") {
      const layerIndex = Math.max(0, activeLayers.indexOf(node.layer));
      const targetX = 140 + (width - 280) * (activeLayers.length === 1 ? .5 : layerIndex / (activeLayers.length - 1));
      position.vx += (targetX - position.x) * .0008;
      position.vy += (height / 2 - position.y) * .00025;
    }
    position.vx *= .88;
    position.vy *= .88;
    position.x += position.vx;
    position.y += position.vy;
  }
}

function applySpring(sourceId, targetId, length, strength) {
  const source = state.positions.get(sourceId);
  const target = state.positions.get(targetId);
  if (!source || !target) return;
  const dx = target.x - source.x;
  const dy = target.y - source.y;
  const distance = Math.max(Math.sqrt(dx * dx + dy * dy), 1);
  const force = (distance - length) * strength;
  const fx = dx / distance * force;
  const fy = dy / distance * force;
  if (!source.fixed) { source.vx += fx; source.vy += fy; }
  if (!target.fixed) { target.vx -= fx; target.vy -= fy; }
}

function ensureModulePositions(nodes) {
  const moduleGroups = new Map();
  for (const node of nodes) {
    if (node.graphType !== "module") continue;
    if (!moduleGroups.has(node.parentId)) moduleGroups.set(node.parentId, []);
    moduleGroups.get(node.parentId).push(node);
  }
  for (const [parentId, modules] of moduleGroups) {
    const parent = state.positions.get(parentId);
    modules.forEach((module, index) => {
      if (state.positions.has(module.id)) return;
      const angle = Math.PI * 2 * index / Math.max(modules.length, 1);
      const radius = 115 + Math.floor(index / 14) * 48;
      const savedPosition = state.restoredPositions[module.id];
      state.positions.set(module.id, {
        id: module.id,
        type: "module",
        x: savedPosition?.x ?? parent.x + Math.cos(angle) * radius,
        y: savedPosition?.y ?? parent.y + Math.sin(angle) * radius,
        vx: 0,
        vy: 0,
        layer: module.layer,
        fixed: state.pinned.has(module.id),
      });
    });
  }
}

function renderGraph() {
  hideTooltip();
  const nodes = visibleNodes();
  ensureModulePositions(nodes);
  const edges = visibleEdges();
  const connected = connectedIds(state.selected);
  edgeLayer.replaceChildren();
  internalEdgeLayer.replaceChildren();
  nodeLayer.replaceChildren();

  for (const edge of edges) edgeLayer.append(renderEdge(edge, connected));
  for (const node of nodes) {
    if (node.graphType === "module") internalEdgeLayer.append(renderInternalEdge(node));
  }
  for (const node of nodes) nodeLayer.append(node.graphType === "file" ? renderFileNode(node, connected) : renderModuleNode(node));
  document.getElementById("empty-state").hidden = nodes.length > 0;
  document.getElementById("graph-status").textContent = `${nodes.filter((node) => node.graphType === "file").length} files · ${nodes.filter((node) => node.graphType === "module").length} expanded modules · ${edges.length} visible relations`;
  applyTransform();
}

function renderEdge(edge, connected) {
  const source = state.positions.get(edge.source);
  const target = state.positions.get(edge.target);
  const path = svg("path", `edge ${edge.type}`);
  path.setAttribute("d", curvedPath(source, target));
  if (state.selected && !connected.has(edge.source) && !connected.has(edge.target)) path.classList.add("dimmed");
  if (state.selected?.kind === "edge" && state.selected.id === edge.id) path.classList.add("highlighted");
  path.addEventListener("click", (event) => { event.stopPropagation(); selectEdge(edge); });
  path.addEventListener("mouseenter", (event) => showEdgeTooltip(edge, event));
  path.addEventListener("mousemove", positionTooltip);
  path.addEventListener("mouseleave", hideTooltip);
  return path;
}

function renderInternalEdge(module) {
  const parent = state.positions.get(module.parentId);
  const child = state.positions.get(module.id);
  const line = svg("line", "internal-edge");
  line.setAttribute("x1", parent.x);
  line.setAttribute("y1", parent.y);
  line.setAttribute("x2", child.x);
  line.setAttribute("y2", child.y);
  return line;
}

function renderFileNode(node, connected) {
  const position = state.positions.get(node.id);
  const group = svg("g", "file-node");
  group.setAttribute("transform", `translate(${position.x - 82}, ${position.y - 32})`);
  group.dataset.id = node.id;
  if (state.selected?.kind === "node" && state.selected.id === node.id) group.classList.add("selected");
  if (state.pinned.has(node.id)) group.classList.add("pinned");
  if (state.selected && !connected.has(node.id)) group.classList.add("dimmed");
  if (matchesQuery(node)) group.classList.add("search-match");

  const body = svg("rect", "node-body");
  body.setAttribute("width", "164");
  body.setAttribute("height", "64");
  body.setAttribute("rx", "11");
  const accent = svg("rect", "node-accent");
  accent.setAttribute("width", "5");
  accent.setAttribute("height", "44");
  accent.setAttribute("x", "0");
  accent.setAttribute("y", "10");
  accent.setAttribute("rx", "3");
  accent.setAttribute("fill", layerColors[node.layer]);
  const title = svg("text", "node-title");
  title.setAttribute("x", "15");
  title.setAttribute("y", "23");
  title.textContent = truncate(node.label, 22);
  const path = svg("text", "node-path");
  path.setAttribute("x", "15");
  path.setAttribute("y", "40");
  path.textContent = truncate(node.directory === "." ? "repository root" : node.directory, 27);
  const additions = svg("text", "node-metric");
  additions.setAttribute("x", "15");
  additions.setAttribute("y", "55");
  additions.setAttribute("fill", "#67d391");
  additions.textContent = `+${node.additions}`;
  const deletions = svg("text", "node-metric");
  deletions.setAttribute("x", "48");
  deletions.setAttribute("y", "55");
  deletions.setAttribute("fill", "#ff6b78");
  deletions.textContent = `−${node.deletions}`;
  const expand = svg("text", "expand-indicator");
  expand.setAttribute("x", "145");
  expand.setAttribute("y", "54");
  expand.textContent = state.expanded.has(node.id) ? "−" : `+${node.modules.length}`;
  group.append(body, accent, title, path, additions, deletions, expand);
  let badgeX = 151;
  if (node.risk_count) {
    const risk = svg("circle", "risk-dot");
    risk.setAttribute("cx", String(badgeX));
    risk.setAttribute("cy", "13");
    risk.setAttribute("r", String(Math.min(4 + node.risk_count, 8)));
    group.append(risk);
    badgeX -= 20;
  }
  if (state.pinned.has(node.id)) {
    const pin = svg("text", "pin-mark");
    pin.setAttribute("x", String(badgeX));
    pin.setAttribute("y", "15");
    pin.setAttribute("text-anchor", "middle");
    pin.textContent = "◆";
    group.append(pin);
  }
  bindNodeInteractions(group, node);
  return group;
}

function renderModuleNode(node) {
  const position = state.positions.get(node.id);
  const group = svg("g", `module-node${node.changed ? " changed" : ""}`);
  group.setAttribute("transform", `translate(${position.x}, ${position.y})`);
  if (state.selected?.kind === "node" && state.selected.id === node.id) group.classList.add("selected");
  if (state.pinned.has(node.id)) group.classList.add("pinned");
  const circle = svg("circle");
  circle.setAttribute("r", "26");
  circle.setAttribute("fill", layerColors[node.layer]);
  const title = svg("text");
  title.setAttribute("text-anchor", "middle");
  title.setAttribute("y", "2");
  title.textContent = truncate(node.name, 11);
  const kind = svg("text", "module-kind");
  kind.setAttribute("text-anchor", "middle");
  kind.setAttribute("y", "14");
  kind.textContent = node.kind;
  group.append(circle, title, kind);
  bindNodeInteractions(group, node);
  return group;
}

function bindNodeInteractions(group, node) {
  group.addEventListener("pointerdown", (event) => startNodeDrag(event, node));
  group.addEventListener("mouseenter", (event) => showNodeTooltip(node, event));
  group.addEventListener("mousemove", positionTooltip);
  group.addEventListener("mouseleave", hideTooltip);
}

function selectNode(node) {
  state.selected = { kind: "node", id: node.id };
  renderInspectorForNode(node);
  renderGraph();
  persistLayout();
}

function selectEdge(edge) {
  state.selected = { kind: "edge", id: edge.id };
  renderInspectorForEdge(edge);
  renderGraph();
  persistLayout();
}

function renderInspectorForNode(node) {
  const root = document.getElementById("inspector-content");
  root.className = "";
  root.replaceChildren();
  const header = html("section", "inspector-section");
  const title = document.createElement("h3");
  title.textContent = node.graphType === "file" ? node.label : node.name;
  const path = html("div", "detail-path");
  path.textContent = node.graphType === "file" ? node.path : `${node.path}:${node.line}`;
  const badges = html("div", "detail-badges");
  for (const value of node.graphType === "file" ? [node.layer, node.extension, node.status] : [node.kind, node.changed ? "changed" : "context"]) badges.append(badge(value));
  header.append(title, path, badges);
  if (node.graphType === "file") {
    const total = Math.max(node.additions + node.deletions, 1);
    const meter = html("div", "change-meter");
    const added = html("span", "added");
    added.style.width = `${node.additions / total * 100}%`;
    const deleted = html("span", "deleted");
    deleted.style.width = `${node.deletions / total * 100}%`;
    meter.append(added, deleted);
    const metrics = html("div", "metric-line");
    metrics.textContent = `+${node.additions} −${node.deletions} · ${node.risk_count} findings · ${node.modules.length} modules`;
    header.append(meter, metrics);
  }
  const link = html("a", "open-diff");
  link.href = `/#file-${slug(node.path)}`;
  link.textContent = "Open file in diff →";
  link.addEventListener("click", persistLayout);
  header.append(link);
  root.append(header);

  if (node.graphType === "file") {
    root.append(overviewSection(node), reviewNotesSection(node), connectionSection(node), moduleSection(node));
  } else {
    const section = html("section", "inspector-section");
    const heading = document.createElement("h2");
    heading.textContent = "Change description";
    const copy = html("p", "overview-copy");
    copy.textContent = node.summary || `${capitalize(node.kind)} declared at line ${node.line}.${node.changed ? " Its code is affected by this MR." : " It provides context for nearby changes."}`;
    section.append(heading, copy, textBlock("Code range", `${node.path}:${node.line}–${node.end_line || node.line}`));
    root.append(section, reviewNotesSection(node));
  }
}

function overviewSection(node) {
  const section = html("section", "inspector-section");
  const heading = document.createElement("h2");
  heading.textContent = "Change overview";
  const copy = html("p", "overview-copy");
  copy.textContent = node.summary || "This file changed in the MR, but no file-level summary was generated.";
  section.append(heading, copy);
  return section;
}

function reviewNotesSection(node) {
  const section = html("section", "inspector-section");
  const heading = document.createElement("h2");
  const notes = node.review_notes || [];
  heading.textContent = `Review notes · ${notes.length}`;
  const list = html("div", "evidence-list");
  for (const note of notes) {
    const card = html("article", `review-note ${note.kind} ${note.severity}`);
    const title = document.createElement("strong");
    title.textContent = note.title;
    const summary = document.createElement("span");
    summary.textContent = note.summary;
    card.append(title, summary);
    if (note.details) {
      const details = html("p", "review-note-details");
      details.textContent = note.details;
      card.append(details);
    }
    list.append(card);
  }
  if (!notes.length) list.textContent = "No file-specific findings or explanations were generated.";
  section.append(heading, list);
  return section;
}

function renderInspectorForEdge(edge) {
  const source = fileNode(edge.source);
  const target = fileNode(edge.target);
  const root = document.getElementById("inspector-content");
  root.className = "";
  root.replaceChildren();
  const header = html("section", "inspector-section");
  const title = document.createElement("h3");
  title.textContent = edge.async ? "Async relationship" : capitalize(edge.label);
  const path = html("div", "detail-path");
  path.textContent = `${source.label} → ${target.label}`;
  const badges = html("div", "detail-badges");
  for (const value of [edge.type, `${edge.confidence} confidence`, edge.async ? "async" : "direct"]) badges.append(badge(value));
  header.append(title, path, badges);
  root.append(header);
  const route = html("section", "inspector-section");
  route.append(textBlock("From", source.path), textBlock("To", target.path));
  root.append(route);
  if (edge.evidence?.length) {
    const evidence = html("section", "inspector-section");
    const heading = document.createElement("h2");
    heading.textContent = "Evidence";
    const list = html("div", "evidence-list");
    for (const value of edge.evidence) {
      const item = html("div", "connection-item");
      item.textContent = value;
      list.append(item);
    }
    evidence.append(heading, list);
    root.append(evidence);
  }
}

function connectionSection(node) {
  const section = html("section", "inspector-section");
  const heading = document.createElement("h2");
  const related = state.graph.edges.filter((edge) => edge.source === node.id || edge.target === node.id);
  heading.textContent = `Connections · ${related.length}`;
  const list = html("div", "connection-list");
  for (const edge of related.slice(0, 18)) {
    const outgoing = edge.source === node.id;
    const other = fileNode(outgoing ? edge.target : edge.source);
    const button = html("button", "connection-item");
    const strong = document.createElement("strong");
    strong.textContent = `${outgoing ? "→" : "←"} ${other.label}`;
    const span = document.createElement("span");
    span.textContent = `${edge.label}${edge.async ? " · async" : ""}`;
    button.append(strong, span);
    button.addEventListener("click", () => selectEdge(edge));
    list.append(button);
  }
  if (!related.length) list.textContent = "No changed-file relationships detected.";
  section.append(heading, list);
  return section;
}

function moduleSection(node) {
  const section = html("section", "inspector-section");
  const heading = document.createElement("h2");
  heading.textContent = `Modules · ${node.modules.length}`;
  const list = html("div", "module-list");
  for (const module of node.modules.slice(0, 30)) {
    const button = html("button", "module-item");
    const strong = document.createElement("strong");
    strong.textContent = module.name;
    const span = document.createElement("span");
    span.textContent = `${module.kind} · line ${module.line}${module.changed ? " · changed" : ""}`;
    button.append(strong, span);
    button.addEventListener("click", () => {
      if (!state.expanded.has(node.id)) {
        state.expanded.add(node.id);
        startSimulation(80);
      }
      const expanded = { ...module, graphType: "module", parentId: node.id, path: node.path, layer: node.layer };
      selectNode(expanded);
    });
    list.append(button);
  }
  section.append(heading, list);
  return section;
}

function connectedIds(selected) {
  const ids = new Set();
  if (!selected) return ids;
  if (selected.kind === "edge") {
    const edge = state.graph.edges.find((item) => item.id === selected.id);
    if (edge) { ids.add(edge.source); ids.add(edge.target); }
    return ids;
  }
  ids.add(selected.id);
  const selectedPosition = state.positions.get(selected.id);
  if (selectedPosition?.type === "module") return ids;
  for (const edge of state.graph.edges) {
    if (edge.source === selected.id) ids.add(edge.target);
    if (edge.target === selected.id) ids.add(edge.source);
  }
  return ids;
}

function bindControls() {
  const search = document.getElementById("graph-search");
  search.value = state.query;
  search.addEventListener("input", (event) => {
    state.query = event.target.value.trim().toLowerCase();
    renderGraph();
    persistLayout();
  });
  document.getElementById("fit-graph").addEventListener("click", fitGraph);
  document.getElementById("collapse-all").addEventListener("click", () => {
    state.expanded.clear();
    for (const [id, position] of state.positions) if (position.type === "module") state.positions.delete(id);
    startSimulation(80);
  });
  document.getElementById("reset-layout").addEventListener("click", resetLayout);
  document.getElementById("zoom-in").addEventListener("click", () => setScale(state.transform.scale * 1.18));
  document.getElementById("zoom-out").addEventListener("click", () => setScale(state.transform.scale / 1.18));
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("pointerdown", hideTooltip, { capture: true });
  canvas.addEventListener("pointerdown", startPan);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerleave", hideTooltip);
  canvas.addEventListener("pointerup", endPointerAction);
  canvas.addEventListener("pointercancel", endPointerAction);
  canvas.addEventListener("click", (event) => {
    if (event.target.closest?.(".file-node, .module-node, .edge")) return;
    if (state.panning?.moved) return;
    state.selected = null;
    renderEmptyInspector();
    renderGraph();
    persistLayout();
  });
  window.addEventListener("resize", () => requestAnimationFrame(fitGraph));
  window.addEventListener("blur", hideTooltip);
  window.addEventListener("pagehide", persistLayout);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") persistLayout();
  });
}

function startNodeDrag(event, node) {
  event.stopPropagation();
  const position = state.positions.get(node.id);
  state.dragging = {
    id: node.id,
    node,
    startX: event.clientX,
    startY: event.clientY,
    moved: false,
    wasPinned: state.pinned.has(node.id),
  };
  position.fixed = true;
  canvas.setPointerCapture(event.pointerId);
}

function startPan(event) {
  if (event.target.closest?.(".file-node, .module-node, .edge")) return;
  state.panning = { startX: event.clientX, startY: event.clientY, originX: state.transform.x, originY: state.transform.y, moved: false };
  canvas.classList.add("panning");
  canvas.setPointerCapture(event.pointerId);
}

function onPointerMove(event) {
  if (state.dragging) {
    const position = state.positions.get(state.dragging.id);
    const point = screenToGraph(event.clientX, event.clientY);
    position.x = point.x;
    position.y = point.y;
    position.vx = 0;
    position.vy = 0;
    state.dragging.moved ||= Math.hypot(event.clientX - state.dragging.startX, event.clientY - state.dragging.startY) > 3;
    renderGraph();
  } else if (state.panning) {
    state.transform.x = state.panning.originX + event.clientX - state.panning.startX;
    state.transform.y = state.panning.originY + event.clientY - state.panning.startY;
    state.panning.moved ||= Math.hypot(event.clientX - state.panning.startX, event.clientY - state.panning.startY) > 3;
    applyTransform();
  }
  if (!event.target.closest?.(".file-node, .module-node, .edge")) hideTooltip();
}

function endPointerAction(event) {
  if (state.dragging) {
    const drag = state.dragging;
    const position = state.positions.get(drag.id);
    position.fixed = drag.moved || drag.wasPinned;
    if (drag.moved) state.pinned.add(drag.id);
    state.dragging = null;
    if (drag.moved) persistLayout();
    if (event.type !== "pointercancel") {
      if (!drag.moved && drag.node.graphType === "file") {
        state.expanded.has(drag.id) ? state.expanded.delete(drag.id) : state.expanded.add(drag.id);
        if (!state.expanded.has(drag.id)) removeModulePositions(drag.id);
        startSimulation(100);
      }
      selectNode(drag.node);
    } else {
      renderGraph();
    }
  }
  if (state.panning?.moved) persistLayout();
  state.panning = null;
  canvas.classList.remove("panning");
}

function resetLayout() {
  state.pinned.clear();
  state.expanded.clear();
  state.hiddenEdgeTypes.clear();
  state.selected = null;
  state.query = "";
  state.transform = { x: 0, y: 0, scale: 1 };
  state.positions.clear();
  state.restoredPositions = {};
  localStorage.removeItem(layoutStorageKey());
  initializePositions({});
  document.getElementById("graph-search").value = "";
  renderFilters();
  renderEmptyInspector();
  startSimulation(220);
  window.setTimeout(fitGraph, 350);
}

function onWheel(event) {
  event.preventDefault();
  const rect = canvas.getBoundingClientRect();
  const mouseX = event.clientX - rect.left;
  const mouseY = event.clientY - rect.top;
  const before = screenToGraph(event.clientX, event.clientY);
  const nextScale = clamp(state.transform.scale * (event.deltaY < 0 ? 1.1 : .9), .2, 2.6);
  state.transform.scale = nextScale;
  state.transform.x = mouseX - before.x * nextScale;
  state.transform.y = mouseY - before.y * nextScale;
  applyTransform();
  persistLayout();
}

function setScale(scale) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const center = screenToGraph(canvas.getBoundingClientRect().left + width / 2, canvas.getBoundingClientRect().top + height / 2);
  state.transform.scale = clamp(scale, .2, 2.6);
  state.transform.x = width / 2 - center.x * state.transform.scale;
  state.transform.y = height / 2 - center.y * state.transform.scale;
  applyTransform();
  persistLayout();
}

function fitGraph() {
  const positions = visibleNodes().map((node) => state.positions.get(node.id)).filter(Boolean);
  if (!positions.length) return;
  const minX = Math.min(...positions.map((point) => point.x - 100));
  const maxX = Math.max(...positions.map((point) => point.x + 100));
  const minY = Math.min(...positions.map((point) => point.y - 70));
  const maxY = Math.max(...positions.map((point) => point.y + 70));
  const width = Math.max(maxX - minX, 1);
  const height = Math.max(maxY - minY, 1);
  const scale = clamp(Math.min((canvas.clientWidth - 80) / width, (canvas.clientHeight - 90) / height), .25, 1.25);
  state.transform.scale = scale;
  state.transform.x = (canvas.clientWidth - width * scale) / 2 - minX * scale;
  state.transform.y = (canvas.clientHeight - height * scale) / 2 - minY * scale;
  applyTransform();
  persistLayout();
}

function applyTransform() {
  viewport.setAttribute("transform", `translate(${state.transform.x} ${state.transform.y}) scale(${state.transform.scale})`);
  document.getElementById("zoom-label").textContent = `${Math.round(state.transform.scale * 100)}%`;
}

function removeModulePositions(parentId) {
  for (const [id, position] of state.positions) {
    if (position.type === "module" && id.startsWith(`module:${fileNode(parentId).path}:`)) state.positions.delete(id);
  }
}

function layoutStorageKey() { return `hmrp-graph:${state.context.repository}:${state.context.head_sha}`; }
function loadLayout() {
  try {
    return JSON.parse(localStorage.getItem(layoutStorageKey()) || "{}") || {};
  } catch {
    return {};
  }
}
function persistLayout() {
  const positions = {};
  for (const [id, position] of state.positions) {
    positions[id] = { x: position.x, y: position.y };
  }
  localStorage.setItem(layoutStorageKey(), JSON.stringify({
    positions,
    pinned: [...state.pinned],
    expanded: [...state.expanded],
    hiddenEdgeTypes: [...state.hiddenEdgeTypes],
    selected: state.selected,
    query: state.query,
    transform: state.transform,
  }));
}

function restoreWorkspace(saved) {
  if (saved.transform && Number.isFinite(saved.transform.scale)) {
    state.transform = {
      x: Number(saved.transform.x) || 0,
      y: Number(saved.transform.y) || 0,
      scale: clamp(Number(saved.transform.scale) || 1, .2, 2.6),
    };
  }
  state.selected = saved.selected || null;
  if (state.selected?.kind === "node") {
    const node = visibleNodes().find((item) => item.id === state.selected.id);
    if (node) renderInspectorForNode(node);
    else state.selected = null;
  } else if (state.selected?.kind === "edge") {
    const edge = state.graph.edges.find((item) => item.id === state.selected.id);
    if (edge) renderInspectorForEdge(edge);
    else state.selected = null;
  }
  if (!state.selected) renderEmptyInspector();
  renderGraph();
  applyTransform();
}

function focusFileNode(id) {
  const node = fileNode(id);
  const position = state.positions.get(id);
  if (!node || !position) return;
  state.selected = { kind: "node", id };
  renderInspectorForNode({ ...node, graphType: "file" });
  state.transform.x = canvas.clientWidth / 2 - position.x * state.transform.scale;
  state.transform.y = canvas.clientHeight / 2 - position.y * state.transform.scale;
  renderGraph();
  applyTransform();
  persistLayout();
  window.history.replaceState({}, "", "/graph.html");
}

function curvedPath(source, target) {
  const dx = target.x - source.x;
  const dy = target.y - source.y;
  const distance = Math.max(Math.sqrt(dx * dx + dy * dy), 1);
  const curve = Math.min(60, distance * .18);
  const normalX = -dy / distance * curve;
  const normalY = dx / distance * curve;
  const midX = (source.x + target.x) / 2 + normalX;
  const midY = (source.y + target.y) / 2 + normalY;
  return `M ${source.x} ${source.y} Q ${midX} ${midY} ${target.x} ${target.y}`;
}

function matchesQuery(node) {
  if (!state.query) return false;
  return `${node.path} ${node.label} ${(node.modules || []).map((module) => module.name).join(" ")}`.toLowerCase().includes(state.query);
}

function showNodeTooltip(node, event) {
  const tooltip = document.getElementById("graph-tooltip");
  tooltip.replaceChildren();
  const title = document.createElement("strong");
  title.textContent = node.graphType === "file" ? node.label : node.name;
  const detail = document.createElement("span");
  detail.textContent = node.graphType === "file" ? `${capitalize(node.layer)} · ${node.modules.length} modules · ${node.risk_count} findings` : `${node.kind} · line ${node.line}${node.changed ? " · changed" : ""}`;
  const description = document.createElement("span");
  description.textContent = truncate(node.summary || "Open this node to inspect its role in the MR.", 150);
  tooltip.append(title, detail, description);
  tooltip.hidden = false;
  positionTooltip(event);
}

function showEdgeTooltip(edge, event) {
  const tooltip = document.getElementById("graph-tooltip");
  tooltip.replaceChildren();
  const title = document.createElement("strong");
  title.textContent = `${fileNode(edge.source).label} → ${fileNode(edge.target).label}`;
  const detail = document.createElement("span");
  detail.textContent = `${edge.label}${edge.async ? " · async" : ""}`;
  tooltip.append(title, detail);
  tooltip.hidden = false;
  positionTooltip(event);
}

function positionTooltip(event) {
  const tooltip = document.getElementById("graph-tooltip");
  tooltip.style.left = `${Math.min(event.clientX + 14, window.innerWidth - 330)}px`;
  tooltip.style.top = `${Math.min(event.clientY + 14, window.innerHeight - 100)}px`;
}

function hideTooltip() { document.getElementById("graph-tooltip").hidden = true; }
function renderEmptyInspector() {
  const root = document.getElementById("inspector-content");
  root.className = "inspector-empty";
  root.replaceChildren();
  const orbit = html("div", "inspector-orbit");
  orbit.textContent = "⌁";
  const title = document.createElement("h2");
  title.textContent = "Explore the MR";
  const text = document.createElement("p");
  text.textContent = "Select a file, module, or relationship to inspect its role in the change.";
  root.append(orbit, title, text);
}

function textBlock(title, content) {
  const block = document.createElement("div");
  const strong = document.createElement("strong");
  strong.textContent = title;
  const text = document.createElement("p");
  text.className = "detail-path";
  text.textContent = content;
  block.append(strong, text);
  return block;
}

function badge(value) { const node = html("span", "detail-badge"); node.textContent = value; return node; }
function fileNode(id) { return state.graph.nodes.find((node) => node.id === id); }
function screenToGraph(clientX, clientY) { const rect = canvas.getBoundingClientRect(); return { x: (clientX - rect.left - state.transform.x) / state.transform.scale, y: (clientY - rect.top - state.transform.y) / state.transform.scale }; }
function html(tag, className) { const node = document.createElement(tag); node.className = className; return node; }
function svg(tag, className = "") { const node = document.createElementNS(SVG_NS, tag); if (className) node.setAttribute("class", className); return node; }
function capitalize(value) { return value.charAt(0).toUpperCase() + value.slice(1); }
function truncate(value, length) { return value.length > length ? value.slice(0, length - 1) + "…" : value; }
function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }
function slug(value) { return value.replace(/[^a-zA-Z0-9_-]/g, "-"); }
function seededJitter(value, amplitude) { let hash = 0; for (const character of value) hash = ((hash << 5) - hash + character.charCodeAt(0)) | 0; return ((Math.abs(hash) % 1000) / 1000 - .5) * amplitude; }

boot().catch((error) => {
  document.getElementById("graph-status").textContent = `Unable to build graph: ${error.message}`;
});
