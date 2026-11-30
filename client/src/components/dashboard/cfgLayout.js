import dagre from "dagre";

/**
 * Build a collision-free id map for dagre/graphlib. graphlib keeps nodes in
 * plain objects, so ids such as "constructor" or "__proto__" (a class
 * constructor, a CFG label) would hit Object.prototype. Internal ids are
 * therefore always "n<index>"; the original id is kept on the returned node.
 */
export function buildSafeIdMap(nodes) {
  const map = new Map();
  nodes.forEach((n, i) => {
    if (!map.has(n.id)) map.set(n.id, `n${i}`);
  });
  return map;
}

export function computeLayout(nodes, edges) {
  if (!nodes || nodes.length === 0)
    return { nodes: [], edges: [], width: 400, height: 400 };
  const g = new dagre.graphlib.Graph();
  g.setGraph({
    rankdir: "TB",
    marginx: 50,
    marginy: 50,
    nodesep: 60,
    ranksep: 80,
  });
  g.setDefaultEdgeLabel(() => ({}));

  const idMap = buildSafeIdMap(nodes);

  nodes.forEach((n) => {
    // Label length heuristic for width
    const label = String(n.label || n.type || n.id);
    const width = Math.max(120, label.length * 8 + 40);
    g.setNode(idMap.get(n.id), { width, height: 40 });
  });

  const laidOutEdges = [];
  edges.forEach((e) => {
    const from = idMap.get(e.from);
    const to = idMap.get(e.to);
    if (from === undefined || to === undefined) return;
    g.setEdge(from, to);
    laidOutEdges.push(e);
  });

  dagre.layout(g);

  const graphInfo = g.graph();
  const graphWidth = Math.max(graphInfo.width || 0, 400);
  const graphHeight = Math.max(graphInfo.height || 0, 300);

  return {
    width: graphWidth,
    height: graphHeight,
    nodes: nodes.map((n) => {
      const pos = g.node(idMap.get(n.id));
      return { ...n, x: pos.x, y: pos.y, width: pos.width };
    }),
    edges: laidOutEdges.map((e) => {
      const edgePos = g.edge(idMap.get(e.from), idMap.get(e.to));
      return { ...e, points: edgePos.points };
    }),
  };
}

/** Complexity level for a McCabe value: <=4 Low, <=10 Moderate, <=20 High, else Critical. */
export function getComplexityLevel(value) {
  const v = value || 1;
  if (v <= 4) return "Low";
  if (v <= 10) return "Moderate";
  if (v <= 20) return "High";
  return "Critical";
}

/**
 * Merge/join nodes have no source line of their own (line: null). Give each the
 * line of the statement flow continues with (following edges, falling back to
 * the node that flows into it) so every drawn node can show "L<n>".
 */
export function fillMissingLines(nodes, edges) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out = new Map();
  const inc = new Map();
  for (const e of edges) {
    if (!out.has(e.from)) out.set(e.from, []);
    out.get(e.from).push(e.to);
    if (!inc.has(e.to)) inc.set(e.to, []);
    inc.get(e.to).push(e.from);
  }
  const find = (id, adj, seen) => {
    if (seen.has(id)) return null;
    seen.add(id);
    for (const next of adj.get(id) || []) {
      const line = byId.get(next)?.line;
      if (line) return line;
      const deeper = find(next, adj, seen);
      if (deeper) return deeper;
    }
    return null;
  };
  return nodes.map((n) =>
    n.line
      ? n
      : {
          ...n,
          line:
            find(n.id, out, new Set()) || find(n.id, inc, new Set()) || null,
        },
  );
}
