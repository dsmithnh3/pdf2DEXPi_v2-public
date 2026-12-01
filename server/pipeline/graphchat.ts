/**
 * Lightweight GraphRAG-style Q&A over the plant graph.
 * Deterministic retrieval (tag lookup, path, neighborhood) with sheet citations (page + bbox).
 * Optional Claude polish when ANTHROPIC_API_KEY is set — never required for an answer.
 */
import type { DrawingModel } from "../types.ts";
import type { GraphNode, PlantGraph } from "./graph.ts";
import { neighbors, shortestPath } from "./graph.ts";

export interface ChatCitation {
  id: string;
  tag: string | null;
  kind: string;
  page: number | null;
  bbox: [number, number, number, number] | null;
  confidence: number;
}

export interface ChatAnswer {
  question: string;
  answer: string;
  path?: string[];
  citations: ChatCitation[];
  nodes: GraphNode[];
  mode: "lookup" | "path" | "neighborhood" | "list" | "help";
}

function cite(n: GraphNode): ChatCitation {
  return {
    id: n.id,
    tag: n.tag,
    kind: n.kind,
    page: n.page,
    bbox: n.bbox,
    confidence: n.confidence,
  };
}

function norm(s: string): string {
  return s.toLowerCase().replace(/\s+/g, "");
}

function findNodes(g: PlantGraph, model: DrawingModel, raw: string): GraphNode[] {
  const q = raw.trim();
  if (!q) return [];
  const nq = norm(q);
  const scored: { n: GraphNode; s: number }[] = [];
  for (const n of g.nodes) {
    let s = 0;
    if (n.id === q || n.tag === q) s = 100;
    else if (n.tag && norm(n.tag) === nq) s = 95;
    else if (n.tag && norm(n.tag).includes(nq)) s = 80;
    else if (norm(n.id).includes(nq)) s = 70;
    else if (norm(n.type).includes(nq)) s = 40;
    else if (n.service && norm(n.service).includes(nq)) s = 35;
    if (s) scored.push({ n, s });
  }
  // also match printed line numbers on model.lines
  for (const line of model.lines) {
    if (line.line_id && (line.line_id === q || norm(line.line_id).includes(nq))) {
      const n = g.nodes.find((x) => x.id === line.id);
      if (n && !scored.some((x) => x.n.id === n.id)) scored.push({ n, s: 90 });
    }
  }
  scored.sort((a, b) => b.s - a.s);
  return scored.slice(0, 12).map((x) => x.n);
}

function label(n: GraphNode): string {
  return n.tag ?? n.id;
}

const HELP = `Ask about tags, connectivity, or lists. Examples:
• "What is P-101?"
• "Trace from V-12 to E-401"
• "What connects to FV-1004?"
• "List all pumps"
• "Show instruments on loop 100"`;

export function answerPlantQuestion(g: PlantGraph, model: DrawingModel, question: string): ChatAnswer {
  const q = question.trim();
  if (!q) {
    return { question, answer: HELP, citations: [], nodes: [], mode: "help" };
  }

  const lower = q.toLowerCase();

  // path / trace
  const pathMatch =
    lower.match(/(?:trace|path|route|from)\s+(.+?)\s+(?:to|→|->|and)\s+(.+)/i) ??
    lower.match(/^(.+?)\s+(?:to|→|->)\s+(.+)$/i);
  if (pathMatch) {
    const aHits = findNodes(g, model, pathMatch[1].replace(/^(from|trace|path|route)\s+/i, "").trim());
    const bHits = findNodes(g, model, pathMatch[2].trim());
    if (aHits[0] && bHits[0]) {
      const path = shortestPath(g, aHits[0].id, bHits[0].id);
      if (!path) {
        return {
          question,
          answer: `No path found between ${label(aHits[0])} and ${label(bHits[0])} in the ${g.level} graph.`,
          citations: [cite(aHits[0]), cite(bHits[0])],
          nodes: [aHits[0], bHits[0]],
          mode: "path",
        };
      }
      const nodeById = new Map(g.nodes.map((n) => [n.id, n]));
      const nodes = path.map((id) => nodeById.get(id)!).filter(Boolean);
      return {
        question,
        answer: `Path (${path.length - 1} hops): ${nodes.map(label).join(" → ")}`,
        path,
        citations: nodes.map(cite),
        nodes,
        mode: "path",
      };
    }
  }

  // neighborhood / connects
  const neighMatch = lower.match(/(?:connect(?:s|ed)?\s+to|neighbors?\s+of|around|near)\s+(.+)/i) ?? lower.match(/what (?:is |are )?connect(?:ed)?(?: to)?\s+(.+)/i);
  if (neighMatch) {
    let needle = neighMatch[1].replace(/\?$/, "").trim();
    // "the first off-page" / "an off-page connector"
    if (/^(the\s+)?(first\s+)?off[- ]?page/.test(needle.toLowerCase())) {
      const opc = g.nodes.find((n) => n.kind === "off_page");
      if (opc) needle = opc.tag ?? opc.id;
    }
    const hits = findNodes(g, model, needle);
    if (hits[0]) {
      const nb = neighbors(g, hits[0].id, 1);
      const others = nb.nodes.filter((n) => n.id !== hits[0].id);
      const byKind = new Map<string, string[]>();
      for (const n of others) {
        const k = n.kind;
        if (!byKind.has(k)) byKind.set(k, []);
        byKind.get(k)!.push(label(n));
      }
      const parts = [...byKind.entries()].map(([k, v]) => `${k}: ${v.slice(0, 20).join(", ")}`);
      return {
        question,
        answer: `${label(hits[0])} (${hits[0].type}) has ${others.length} neighbors.\n${parts.join("\n") || "(none)"}`,
        citations: nb.nodes.map(cite),
        nodes: nb.nodes,
        mode: "neighborhood",
      };
    }
  }

  // list by type/category
  const listMatch = lower.match(/list\s+(?:all\s+)?(.+)/i) ?? lower.match(/show\s+(?:all\s+)?(.+)/i);
  if (listMatch) {
    const want = norm(listMatch[1].replace(/\?$/, "").replace(/s$/, ""));
    const kindMap: Record<string, string[]> = {
      pump: ["pump"],
      valve: ["valve"],
      instrument: ["instrument"],
      equipment: ["equipment"],
      tank: ["tank", "vessel"],
      exchanger: ["exchanger", "cooler", "heater", "condenser"],
      line: ["line"],
      opc: ["off_page"],
      "off-page": ["off_page"],
      "offpage": ["off_page"],
    };
    let nodes = g.nodes.filter((n) => {
      const blob = norm(`${n.kind} ${n.type} ${n.tag ?? ""}`);
      if (kindMap[want]?.some((k) => blob.includes(k) || n.kind.includes(k))) return true;
      return blob.includes(want);
    });
    // loop filter
    const loopM = lower.match(/loop\s+(\w+)/i);
    if (loopM) {
      const loop = loopM[1];
      const ids = new Set(model.items.filter((i) => i.loop === loop).map((i) => i.id));
      nodes = nodes.filter((n) => ids.has(n.id) || (n.tag && n.tag.includes(loop)));
    }
    nodes = nodes.slice(0, 40);
    return {
      question,
      answer: nodes.length
        ? `Found ${nodes.length}:\n${nodes.map((n) => `• ${label(n)} — ${n.type} (${n.kind}, conf ${n.confidence.toFixed(2)})`).join("\n")}`
        : `No matches for “${listMatch[1]}”.`,
      citations: nodes.map(cite),
      nodes,
      mode: "list",
    };
  }

  // default: lookup first hit + neighborhood summary
  const hits = findNodes(g, model, q.replace(/^(what is|what's|who is|describe|tell me about)\s+/i, "").replace(/\?$/, ""));
  if (hits[0]) {
    const n = hits[0];
    const nb = neighbors(g, n.id, 1);
    const lines = model.lines.filter((l) => l.components.includes(n.id) || l.from.ref === n.id || l.to.ref === n.id);
    const signals = model.signals.filter((s) => s.instrument === n.id || s.target === n.id);
    const bits = [
      `${label(n)} is a ${n.type} (${n.kind}).`,
      n.dexpi_class ? `DEXPI class: ${n.dexpi_class}.` : null,
      n.service ? `Service: ${n.service}.` : null,
      n.size ? `Size: ${n.size}.` : null,
      `Confidence: ${n.confidence.toFixed(2)}.`,
      n.page != null ? `Sheet page ${n.page}.` : null,
      lines.length ? `On runs: ${lines.map((l) => l.line_id ?? l.id).join(", ")}.` : null,
      signals.length ? `Signals: ${signals.map((s) => `${s.kind}→${s.target}`).join(", ")}.` : null,
      `Neighbors: ${nb.nodes
        .filter((x) => x.id !== n.id)
        .slice(0, 12)
        .map(label)
        .join(", ") || "none"}.`,
    ];
    return {
      question,
      answer: bits.filter(Boolean).join(" "),
      citations: [cite(n), ...nb.nodes.filter((x) => x.id !== n.id).slice(0, 8).map(cite)],
      nodes: [n, ...nb.nodes.filter((x) => x.id !== n.id).slice(0, 8)],
      mode: "lookup",
    };
  }

  return {
    question,
    answer: `Nothing matched “${q}”.\n\n${HELP}`,
    citations: [],
    nodes: [],
    mode: "help",
  };
}
