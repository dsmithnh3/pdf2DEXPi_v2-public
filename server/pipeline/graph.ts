/**
 * Graph / knowledge-graph package: process + conceptual topology from the drawing model,
 * with confidence, spatial anchors, degree/importance for progressive disclosure UIs.
 */
import fs from "node:fs";
import path from "node:path";
import type { BBox, DrawingModel, Item } from "../types.ts";
import type { RunContext } from "./context.ts";
import type { OverlayResult } from "./overlay.ts";

export type GraphLevel = "complete" | "process" | "conceptual";

export interface GraphNode {
  id: string;
  kind: "equipment" | "instrument" | "valve" | "piping_component" | "off_page" | "line" | "tee";
  tag: string | null;
  /** Short display label for UI (tag, else line_id, else truncated id). */
  label: string;
  type: string;
  dexpi_class: string | null;
  page: number | null;
  bbox: BBox | null;
  /** Normalised sheet position 0..1 from bbox centre (null if unknown). */
  x: number | null;
  y: number | null;
  confidence: number;
  service?: string | null;
  size?: string | null;
  /** Undirected degree after graph assembly. */
  degree: number;
  /** Ranking for progressive disclosure (higher = show first). */
  importance: number;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind: "pipe" | "contains" | "branch" | "signal" | "measures" | "actuates";
  line_id?: string | null;
  confidence: number;
  via?: string;
  basis?: string;
  /** Prefer in path search / default drawing (contains is structural only). */
  traversable: boolean;
}

export interface PlantGraph {
  level: GraphLevel;
  project: string;
  pages: { n: number; px: [number, number] }[];
  nodes: GraphNode[];
  edges: GraphEdge[];
  stats: {
    nodes: number;
    edges: number;
    by_kind: Record<string, number>;
    by_edge_kind: Record<string, number>;
    traversable_edges: number;
  };
}

function itemKind(c: Item["category"]): GraphNode["kind"] {
  return c;
}

function endRef(e: { kind: string; ref: string | null }): string | null {
  if (!e.ref) return null;
  return e.ref;
}

function labelOf(kind: GraphNode["kind"], tag: string | null, id: string, type: string): string {
  if (tag) return tag;
  if (kind === "line" && type) return id;
  return id.replace(/^L\d+-/, "line ").slice(0, 24);
}

/** Confidence penalty when overlay marks invented stretches near a line. */
function overlayConfidence(overlay: OverlayResult | null | undefined, lineId: string, page: number): number {
  if (!overlay?.vector) return 1;
  const extras = (overlay.extras ?? []).filter((x) => x.page === page && (x.id === lineId || !x.id));
  if (!extras.length) return 1;
  const invented = extras.reduce((s, x) => s + x.length, 0);
  return Math.max(0.35, 1 - Math.min(0.5, invented / 2000));
}

function pageSize(model: DrawingModel, page: number | null): [number, number] {
  const p = model.pages.find((x) => x.n === page) ?? model.pages[0];
  return p?.px ?? [1, 1];
}

function xyFromBbox(bbox: BBox | null, page: number | null, model: DrawingModel): { x: number | null; y: number | null } {
  if (!bbox || page == null) return { x: null, y: null };
  const [W, H] = pageSize(model, page);
  if (W <= 0 || H <= 0) return { x: null, y: null };
  return {
    x: Math.min(1, Math.max(0, (bbox[0] + bbox[2]) / 2 / W)),
    y: Math.min(1, Math.max(0, (bbox[1] + bbox[3]) / 2 / H)),
  };
}

function unionBbox(boxes: BBox[]): BBox | null {
  if (!boxes.length) return null;
  return [
    Math.min(...boxes.map((b) => b[0])),
    Math.min(...boxes.map((b) => b[1])),
    Math.max(...boxes.map((b) => b[2])),
    Math.max(...boxes.map((b) => b[3])),
  ];
}

function baseImportance(kind: GraphNode["kind"], tag: string | null, type: string): number {
  switch (kind) {
    case "equipment":
      return 100;
    case "off_page":
      return 85;
    case "instrument":
      return 70;
    case "valve":
      return tag ? 65 : 35;
    case "line":
      return tag ? 55 : 25;
    case "piping_component":
      return /reducer|tee|cap|flange|strainer|sight/i.test(type) ? 30 : 18;
    case "tee":
      return 20;
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

function makeNode(
  partial: Omit<GraphNode, "label" | "degree" | "importance" | "x" | "y"> & { x?: number | null; y?: number | null },
  model: DrawingModel,
): GraphNode {
  const xy = partial.x != null && partial.y != null ? { x: partial.x, y: partial.y } : xyFromBbox(partial.bbox, partial.page, model);
  return {
    ...partial,
    x: xy.x,
    y: xy.y,
    label: labelOf(partial.kind, partial.tag, partial.id, partial.type),
    degree: 0,
    importance: 0,
  };
}

export function buildPlantGraph(model: DrawingModel, project: string, level: GraphLevel, overlay?: OverlayResult | null): PlantGraph {
  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const addNode = (n: GraphNode) => {
    if (!nodes.has(n.id)) nodes.set(n.id, n);
  };

  const includeItem = (i: Item) => {
    if (level === "conceptual") return i.category === "equipment" || i.category === "off_page";
    if (level === "process") return i.category !== "instrument";
    return true;
  };

  for (const i of model.items) {
    if (!includeItem(i)) continue;
    addNode(
      makeNode(
        {
          id: i.id,
          kind: itemKind(i.category),
          tag: i.tag,
          type: i.type,
          dexpi_class: i.dexpi_class,
          page: i.page,
          bbox: i.bbox,
          confidence: i.confidence,
          service: i.service,
          size: i.size,
        },
        model,
      ),
    );
  }

  for (const line of model.lines) {
    const compBoxes = line.components
      .map((c) => model.items.find((i) => i.id === c)?.bbox)
      .filter(Boolean) as BBox[];
    const bbox = unionBbox(compBoxes);
    const xy = xyFromBbox(bbox, line.page, model);
    addNode(
      makeNode(
        {
          id: line.id,
          kind: "line",
          tag: line.line_id,
          type: "PipingNetworkSegment",
          dexpi_class: "PipingNetworkSystem",
          page: line.page,
          bbox,
          x: xy.x,
          y: xy.y,
          confidence: line.confidence * overlayConfidence(overlay, line.id, line.page),
          service: line.service,
          size: line.size,
        },
        model,
      ),
    );

    for (const c of line.components) {
      const it = model.items.find((x) => x.id === c);
      if (it && includeItem(it) && !nodes.has(it.id)) {
        addNode(
          makeNode(
            {
              id: it.id,
              kind: itemKind(it.category),
              tag: it.tag,
              type: it.type,
              dexpi_class: it.dexpi_class,
              page: it.page,
              bbox: it.bbox,
              confidence: it.confidence,
              service: it.service,
              size: it.size,
            },
            model,
          ),
        );
      }
    }

    const present = line.components.filter((c) => nodes.has(c));
    for (let k = 0; k < present.length; k++) {
      edges.push({
        id: `${line.id}.c${k}`,
        source: line.id,
        target: present[k],
        kind: "contains",
        line_id: line.line_id,
        confidence: Math.min(line.confidence, nodes.get(present[k])!.confidence),
        traversable: false,
      });
      if (k > 0) {
        edges.push({
          id: `${line.id}.p${k}`,
          source: present[k - 1],
          target: present[k],
          kind: "pipe",
          line_id: line.line_id,
          confidence: Math.min(line.confidence, nodes.get(present[k - 1])!.confidence, nodes.get(present[k])!.confidence) * overlayConfidence(overlay, line.id, line.page),
          traversable: true,
        });
      }
    }

    for (const end of [line.from, line.to] as const) {
      const r = endRef(end);
      if (!r) continue;
      if (end.kind === "line") {
        const parent = model.lines.find((l) => l.id === r);
        if (parent && !nodes.has(parent.id)) {
          const pBoxes = parent.components.map((c) => model.items.find((i) => i.id === c)?.bbox).filter(Boolean) as BBox[];
          const pb = unionBbox(pBoxes);
          const pxy = xyFromBbox(pb, parent.page, model);
          addNode(
            makeNode(
              {
                id: parent.id,
                kind: "line",
                tag: parent.line_id,
                type: "PipingNetworkSegment",
                dexpi_class: "PipingNetworkSystem",
                page: parent.page,
                bbox: pb,
                x: pxy.x,
                y: pxy.y,
                confidence: parent.confidence,
                service: parent.service,
                size: parent.size,
              },
              model,
            ),
          );
        }
        edges.push({
          id: `${line.id}.br.${r}`,
          source: r,
          target: line.id,
          kind: "branch",
          line_id: line.line_id,
          confidence: line.confidence * 0.95,
          traversable: true,
        });
      } else if (nodes.has(r) || model.items.some((i) => i.id === r)) {
        const it = model.items.find((i) => i.id === r);
        if (it && !nodes.has(r) && includeItem(it)) {
          addNode(
            makeNode(
              {
                id: it.id,
                kind: itemKind(it.category),
                tag: it.tag,
                type: it.type,
                dexpi_class: it.dexpi_class,
                page: it.page,
                bbox: it.bbox,
                confidence: it.confidence,
                service: it.service,
                size: it.size,
              },
              model,
            ),
          );
        }
        if (nodes.has(r)) {
          edges.push({
            id: `${line.id}.end.${r}`,
            source: line.id,
            target: r,
            kind: "pipe",
            line_id: line.line_id,
            confidence: Math.min(line.confidence, nodes.get(r)!.confidence),
            traversable: true,
          });
        }
      }
    }
  }

  if (level === "complete") {
    for (const s of model.signals) {
      if (!nodes.has(s.instrument)) {
        const it = model.items.find((i) => i.id === s.instrument);
        if (it) {
          addNode(
            makeNode(
              {
                id: it.id,
                kind: itemKind(it.category),
                tag: it.tag,
                type: it.type,
                dexpi_class: it.dexpi_class,
                page: it.page,
                bbox: it.bbox,
                confidence: it.confidence,
              },
              model,
            ),
          );
        }
      }
      if (!nodes.has(s.target)) {
        const it = model.items.find((i) => i.id === s.target);
        const ln = model.lines.find((l) => l.id === s.target);
        if (it) {
          addNode(
            makeNode(
              {
                id: it.id,
                kind: itemKind(it.category),
                tag: it.tag,
                type: it.type,
                dexpi_class: it.dexpi_class,
                page: it.page,
                bbox: it.bbox,
                confidence: it.confidence,
              },
              model,
            ),
          );
        } else if (ln) {
          const boxes = ln.components.map((c) => model.items.find((i) => i.id === c)?.bbox).filter(Boolean) as BBox[];
          const bb = unionBbox(boxes);
          const xy = xyFromBbox(bb, ln.page, model);
          addNode(
            makeNode(
              {
                id: ln.id,
                kind: "line",
                tag: ln.line_id,
                type: "PipingNetworkSegment",
                dexpi_class: "PipingNetworkSystem",
                page: ln.page,
                bbox: bb,
                x: xy.x,
                y: xy.y,
                confidence: ln.confidence,
                service: ln.service,
                size: ln.size,
              },
              model,
            ),
          );
        }
      }
      if (!nodes.has(s.instrument) || !nodes.has(s.target)) continue;
      const kind: GraphEdge["kind"] = s.kind === "measures" ? "measures" : s.kind === "actuates" ? "actuates" : "signal";
      edges.push({
        id: `sig.${s.instrument}.${s.target}.${kind}`,
        source: s.instrument,
        target: s.target,
        kind,
        confidence: Math.min(nodes.get(s.instrument)!.confidence, nodes.get(s.target)!.confidence) * (s.basis === "loop" ? 0.75 : 1),
        via: s.via,
        basis: s.basis,
        traversable: true,
      });
    }
  }

  if (level === "conceptual") {
    const kept = new Set([...nodes.values()].filter((n) => n.kind === "equipment" || n.kind === "off_page").map((n) => n.id));
    const lineComps = new Map<string, string[]>();
    for (const line of model.lines) {
      const ends: string[] = [];
      for (const e of [line.from, line.to]) {
        if (e.kind === "equipment" || e.kind === "off_page") {
          if (e.ref && kept.has(e.ref)) ends.push(e.ref);
        }
      }
      for (const c of line.components) if (kept.has(c)) ends.push(c);
      lineComps.set(line.id, [...new Set(ends)]);
    }
    const conceptualEdges: GraphEdge[] = [];
    for (const [lid, ends] of lineComps) {
      const line = model.lines.find((l) => l.id === lid)!;
      for (let i = 0; i < ends.length; i++) {
        for (let j = i + 1; j < ends.length; j++) {
          conceptualEdges.push({
            id: `conc.${lid}.${ends[i]}.${ends[j]}`,
            source: ends[i],
            target: ends[j],
            kind: "pipe",
            line_id: line.line_id,
            confidence: line.confidence,
            traversable: true,
          });
        }
      }
    }
    const conceptualNodes = [...nodes.values()].filter((n) => kept.has(n.id));
    return finalize(project, level, conceptualNodes, conceptualEdges, model);
  }

  return finalize(project, level, [...nodes.values()], edges, model);
}

function finalize(project: string, level: GraphLevel, nodes: GraphNode[], edges: GraphEdge[], model: DrawingModel): PlantGraph {
  const degree = new Map<string, number>();
  for (const e of edges) {
    if (!e.traversable) continue;
    degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
    degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
  }
  for (const n of nodes) {
    n.degree = degree.get(n.id) ?? 0;
    n.importance = baseImportance(n.kind, n.tag, n.type) + n.degree * 2.5 + n.confidence * 8 + (n.tag ? 5 : 0);
    if (n.x == null || n.y == null) {
      const xy = xyFromBbox(n.bbox, n.page, model);
      n.x = xy.x;
      n.y = xy.y;
    }
  }

  const by_kind: Record<string, number> = {};
  const by_edge_kind: Record<string, number> = {};
  for (const n of nodes) by_kind[n.kind] = (by_kind[n.kind] ?? 0) + 1;
  for (const e of edges) by_edge_kind[e.kind] = (by_edge_kind[e.kind] ?? 0) + 1;

  return {
    level,
    project,
    pages: model.pages.map((p) => ({ n: p.n, px: p.px })),
    nodes,
    edges,
    stats: {
      nodes: nodes.length,
      edges: edges.length,
      by_kind,
      by_edge_kind,
      traversable_edges: edges.filter((e) => e.traversable).length,
    },
  };
}

function escXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
}

export function toGraphML(g: PlantGraph): string {
  const lines: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<graphml xmlns="http://graphml.graphdrawing.org/xmlns">`,
    `  <key id="kind" for="node" attr.name="kind" attr.type="string"/>`,
    `  <key id="tag" for="node" attr.name="tag" attr.type="string"/>`,
    `  <key id="label" for="node" attr.name="label" attr.type="string"/>`,
    `  <key id="type" for="node" attr.name="type" attr.type="string"/>`,
    `  <key id="confidence" for="node" attr.name="confidence" attr.type="double"/>`,
    `  <key id="importance" for="node" attr.name="importance" attr.type="double"/>`,
    `  <key id="degree" for="node" attr.name="degree" attr.type="int"/>`,
    `  <key id="page" for="node" attr.name="page" attr.type="int"/>`,
    `  <key id="x" for="node" attr.name="x" attr.type="double"/>`,
    `  <key id="y" for="node" attr.name="y" attr.type="double"/>`,
    `  <key id="ekind" for="edge" attr.name="kind" attr.type="string"/>`,
    `  <key id="econf" for="edge" attr.name="confidence" attr.type="double"/>`,
    `  <key id="traversable" for="edge" attr.name="traversable" attr.type="boolean"/>`,
    `  <key id="line_id" for="edge" attr.name="line_id" attr.type="string"/>`,
    `  <graph id="${escXml(g.project)}" edgedefault="undirected">`,
  ];
  for (const n of g.nodes) {
    lines.push(`    <node id="${escXml(n.id)}">`);
    lines.push(`      <data key="kind">${escXml(n.kind)}</data>`);
    if (n.tag) lines.push(`      <data key="tag">${escXml(n.tag)}</data>`);
    lines.push(`      <data key="label">${escXml(n.label)}</data>`);
    lines.push(`      <data key="type">${escXml(n.type)}</data>`);
    lines.push(`      <data key="confidence">${n.confidence.toFixed(4)}</data>`);
    lines.push(`      <data key="importance">${n.importance.toFixed(2)}</data>`);
    lines.push(`      <data key="degree">${n.degree}</data>`);
    if (n.page != null) lines.push(`      <data key="page">${n.page}</data>`);
    if (n.x != null) lines.push(`      <data key="x">${n.x.toFixed(6)}</data>`);
    if (n.y != null) lines.push(`      <data key="y">${n.y.toFixed(6)}</data>`);
    lines.push(`    </node>`);
  }
  for (const e of g.edges) {
    lines.push(`    <edge id="${escXml(e.id)}" source="${escXml(e.source)}" target="${escXml(e.target)}">`);
    lines.push(`      <data key="ekind">${escXml(e.kind)}</data>`);
    lines.push(`      <data key="econf">${e.confidence.toFixed(4)}</data>`);
    lines.push(`      <data key="traversable">${e.traversable}</data>`);
    if (e.line_id) lines.push(`      <data key="line_id">${escXml(e.line_id)}</data>`);
    lines.push(`    </edge>`);
  }
  lines.push(`  </graph>`, `</graphml>`);
  return lines.join("\n");
}

/** Weighted BFS preferring traversable edges; optional kind filter. */
export function shortestPath(g: PlantGraph, a: string, b: string, opts?: { traversableOnly?: boolean }): string[] | null {
  if (a === b) return [a];
  const traversableOnly = opts?.traversableOnly !== false;
  const adj = new Map<string, string[]>();
  for (const e of g.edges) {
    if (traversableOnly && !e.traversable) continue;
    if (!adj.has(e.source)) adj.set(e.source, []);
    if (!adj.has(e.target)) adj.set(e.target, []);
    adj.get(e.source)!.push(e.target);
    adj.get(e.target)!.push(e.source);
  }
  const q = [a];
  const prev = new Map<string, string | null>([[a, null]]);
  while (q.length) {
    const cur = q.shift()!;
    for (const n of adj.get(cur) ?? []) {
      if (prev.has(n)) continue;
      prev.set(n, cur);
      if (n === b) {
        const path = [b];
        let p: string | null = b;
        while (p && p !== a) {
          p = prev.get(p)!;
          if (p) path.push(p);
        }
        return path.reverse();
      }
      q.push(n);
    }
  }
  return null;
}

export function neighbors(g: PlantGraph, id: string, depth = 1): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const seen = new Set<string>([id]);
  let frontier = new Set<string>([id]);
  const edgeSet = new Set<GraphEdge>();
  for (let d = 0; d < depth; d++) {
    const next = new Set<string>();
    for (const e of g.edges) {
      if (!e.traversable) continue;
      if (frontier.has(e.source) || frontier.has(e.target)) {
        edgeSet.add(e);
        if (!seen.has(e.source)) {
          seen.add(e.source);
          next.add(e.source);
        }
        if (!seen.has(e.target)) {
          seen.add(e.target);
          next.add(e.target);
        }
      }
    }
    frontier = next;
  }
  const nodeById = new Map(g.nodes.map((n) => [n.id, n]));
  return {
    nodes: [...seen].map((x) => nodeById.get(x)!).filter(Boolean),
    edges: [...edgeSet],
  };
}

/** Resolve a user tag/id query to a node id. */
export function resolveNodeId(g: PlantGraph, raw: string): string | null {
  const q = raw.trim();
  if (!q) return null;
  const nq = q.toLowerCase().replace(/\s+/g, "");
  const exact = g.nodes.find((n) => n.id === q || n.tag === q || n.label === q);
  if (exact) return exact.id;
  const soft = g.nodes.find((n) => (n.tag && n.tag.toLowerCase() === nq) || n.label.toLowerCase() === nq || n.id.toLowerCase() === nq);
  if (soft) return soft.id;
  const partial = g.nodes
    .filter((n) => `${n.tag ?? ""} ${n.label} ${n.id}`.toLowerCase().includes(nq))
    .sort((a, b) => b.importance - a.importance)[0];
  return partial?.id ?? null;
}

export function writeGraphPackage(ctx: RunContext, model: DrawingModel, overlay?: OverlayResult | null): Record<GraphLevel, PlantGraph> {
  ctx.ensureDir("graph");
  const levels: GraphLevel[] = ["complete", "process", "conceptual"];
  const out = {} as Record<GraphLevel, PlantGraph>;
  for (const level of levels) {
    const g = buildPlantGraph(model, ctx.state.project, level, overlay);
    out[level] = g;
    ctx.writeJSON(`graph/${level}.json`, g);
    if (level === "complete") ctx.writeText(`graph/plant.graphml`, toGraphML(g));
  }
  ctx.writeJSON("graph/package.json", {
    role: "plant topology / knowledge graph for tracing, MTO, estimators, and GraphRAG",
    levels: Object.fromEntries(levels.map((l) => [l, out[l].stats])),
    files: {
      complete: "graph/complete.json",
      process: "graph/process.json",
      conceptual: "graph/conceptual.json",
      graphml: "graph/plant.graphml",
    },
  });
  ctx.log(
    "dexpi",
    `graph package: complete ${out.complete.stats.nodes}n/${out.complete.stats.edges}e (${out.complete.stats.traversable_edges} traversable), process ${out.process.stats.nodes}n, conceptual ${out.conceptual.stats.nodes}n`,
  );
  return out;
}

export function loadGraph(dir: string, level: GraphLevel = "complete"): PlantGraph | null {
  const f = path.join(dir, "graph", `${level}.json`);
  if (!fs.existsSync(f)) return null;
  return JSON.parse(fs.readFileSync(f, "utf8")) as PlantGraph;
}
