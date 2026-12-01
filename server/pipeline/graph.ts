/**
 * Graph / knowledge-graph package: process + conceptual topology from the drawing model,
 * with confidence enriched from overlay extras/misses when available.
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
  type: string;
  dexpi_class: string | null;
  page: number | null;
  bbox: BBox | null;
  confidence: number;
  service?: string | null;
  size?: string | null;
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
}

export interface PlantGraph {
  level: GraphLevel;
  project: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  stats: { nodes: number; edges: number; by_kind: Record<string, number> };
}

function itemKind(c: Item["category"]): GraphNode["kind"] {
  return c;
}

function endRef(e: { kind: string; ref: string | null }, lineId: string): string | null {
  if (!e.ref) return null;
  if (e.kind === "line") return e.ref; // parent run id
  return e.ref;
}

/** Confidence penalty when overlay marks invented stretches near a line. */
function overlayConfidence(overlay: OverlayResult | null | undefined, lineId: string, page: number): number {
  if (!overlay?.vector) return 1;
  const extras = (overlay.extras ?? []).filter((x) => x.page === page && (x.id === lineId || !x.id));
  if (!extras.length) return 1;
  const invented = extras.reduce((s, x) => s + x.length, 0);
  return Math.max(0.35, 1 - Math.min(0.5, invented / 2000));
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
    addNode({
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
    });
  }

  for (const line of model.lines) {
    addNode({
      id: line.id,
      kind: "line",
      tag: line.line_id,
      type: "PipingNetworkSegment",
      dexpi_class: "PipingNetworkSystem",
      page: line.page,
      bbox: null,
      confidence: line.confidence * overlayConfidence(overlay, line.id, line.page),
      service: line.service,
      size: line.size,
    });

    const comps = line.components.filter((c) => nodes.has(c) || model.items.some((i) => i.id === c && includeItem(i)));
    // ensure components exist even if filtered earlier for process level valves etc.
    for (const c of line.components) {
      const it = model.items.find((x) => x.id === c);
      if (it && includeItem(it)) {
        addNode({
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
        });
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
      });
      if (k > 0) {
        edges.push({
          id: `${line.id}.p${k}`,
          source: present[k - 1],
          target: present[k],
          kind: "pipe",
          line_id: line.line_id,
          confidence: Math.min(line.confidence, nodes.get(present[k - 1])!.confidence, nodes.get(present[k])!.confidence) * overlayConfidence(overlay, line.id, line.page),
        });
      }
    }

    for (const end of [line.from, line.to] as const) {
      const r = endRef(end, line.id);
      if (!r) continue;
      if (end.kind === "line") {
        // branch: ensure parent line node exists
        const parent = model.lines.find((l) => l.id === r);
        if (parent) {
          addNode({
            id: parent.id,
            kind: "line",
            tag: parent.line_id,
            type: "PipingNetworkSegment",
            dexpi_class: "PipingNetworkSystem",
            page: parent.page,
            bbox: null,
            confidence: parent.confidence,
            service: parent.service,
            size: parent.size,
          });
        }
        edges.push({
          id: `${line.id}.br.${r}`,
          source: r,
          target: line.id,
          kind: "branch",
          line_id: line.line_id,
          confidence: line.confidence * 0.95,
        });
      } else if (nodes.has(r) || model.items.some((i) => i.id === r)) {
        const it = model.items.find((i) => i.id === r);
        if (it && !nodes.has(r) && includeItem(it)) {
          addNode({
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
          });
        }
        if (nodes.has(r)) {
          edges.push({
            id: `${line.id}.end.${r}`,
            source: line.id,
            target: r,
            kind: "pipe",
            line_id: line.line_id,
            confidence: Math.min(line.confidence, nodes.get(r)!.confidence),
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
          addNode({
            id: it.id,
            kind: itemKind(it.category),
            tag: it.tag,
            type: it.type,
            dexpi_class: it.dexpi_class,
            page: it.page,
            bbox: it.bbox,
            confidence: it.confidence,
          });
        }
      }
      // target may be item or line
      if (!nodes.has(s.target)) {
        const it = model.items.find((i) => i.id === s.target);
        const ln = model.lines.find((l) => l.id === s.target);
        if (it) {
          addNode({
            id: it.id,
            kind: itemKind(it.category),
            tag: it.tag,
            type: it.type,
            dexpi_class: it.dexpi_class,
            page: it.page,
            bbox: it.bbox,
            confidence: it.confidence,
          });
        } else if (ln) {
          addNode({
            id: ln.id,
            kind: "line",
            tag: ln.line_id,
            type: "PipingNetworkSegment",
            dexpi_class: "PipingNetworkSystem",
            page: ln.page,
            bbox: null,
            confidence: ln.confidence,
            service: ln.service,
            size: ln.size,
          });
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
      });
    }
  }

  // conceptual: collapse to equipment/OPC connectivity via lines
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
          });
        }
      }
    }
    const conceptualNodes = [...nodes.values()].filter((n) => kept.has(n.id));
    return finalize(project, level, conceptualNodes, conceptualEdges);
  }

  return finalize(project, level, [...nodes.values()], edges);
}

function finalize(project: string, level: GraphLevel, nodes: GraphNode[], edges: GraphEdge[]): PlantGraph {
  const by_kind: Record<string, number> = {};
  for (const n of nodes) by_kind[n.kind] = (by_kind[n.kind] ?? 0) + 1;
  return {
    level,
    project,
    nodes,
    edges,
    stats: { nodes: nodes.length, edges: edges.length, by_kind },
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
    `  <key id="type" for="node" attr.name="type" attr.type="string"/>`,
    `  <key id="confidence" for="node" attr.name="confidence" attr.type="double"/>`,
    `  <key id="page" for="node" attr.name="page" attr.type="int"/>`,
    `  <key id="ekind" for="edge" attr.name="kind" attr.type="string"/>`,
    `  <key id="econf" for="edge" attr.name="confidence" attr.type="double"/>`,
    `  <key id="line_id" for="edge" attr.name="line_id" attr.type="string"/>`,
    `  <graph id="${escXml(g.project)}" edgedefault="undirected">`,
  ];
  for (const n of g.nodes) {
    lines.push(`    <node id="${escXml(n.id)}">`);
    lines.push(`      <data key="kind">${escXml(n.kind)}</data>`);
    if (n.tag) lines.push(`      <data key="tag">${escXml(n.tag)}</data>`);
    lines.push(`      <data key="type">${escXml(n.type)}</data>`);
    lines.push(`      <data key="confidence">${n.confidence.toFixed(4)}</data>`);
    if (n.page != null) lines.push(`      <data key="page">${n.page}</data>`);
    lines.push(`    </node>`);
  }
  for (const e of g.edges) {
    lines.push(`    <edge id="${escXml(e.id)}" source="${escXml(e.source)}" target="${escXml(e.target)}">`);
    lines.push(`      <data key="ekind">${escXml(e.kind)}</data>`);
    lines.push(`      <data key="econf">${e.confidence.toFixed(4)}</data>`);
    if (e.line_id) lines.push(`      <data key="line_id">${escXml(e.line_id)}</data>`);
    lines.push(`    </edge>`);
  }
  lines.push(`  </graph>`, `</graphml>`);
  return lines.join("\n");
}

/** BFS shortest path between two node ids (undirected). */
export function shortestPath(g: PlantGraph, a: string, b: string): string[] | null {
  if (a === b) return [a];
  const adj = new Map<string, string[]>();
  for (const e of g.edges) {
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
    `graph package: complete ${out.complete.stats.nodes}n/${out.complete.stats.edges}e, process ${out.process.stats.nodes}n, conceptual ${out.conceptual.stats.nodes}n`,
  );
  return out;
}

export function loadGraph(dir: string, level: GraphLevel = "complete"): PlantGraph | null {
  const f = path.join(dir, "graph", `${level}.json`);
  if (!fs.existsSync(f)) return null;
  return JSON.parse(fs.readFileSync(f, "utf8")) as PlantGraph;
}
