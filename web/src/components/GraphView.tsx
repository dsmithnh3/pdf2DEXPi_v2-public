import { useEffect, useMemo, useState } from "react";
import { api, type GraphEdge, type GraphNode, type PlantGraph } from "../api";

const KIND_COLOR: Record<string, string> = {
  equipment: "var(--eq)",
  instrument: "var(--instr)",
  valve: "var(--valve)",
  piping_component: "var(--pc)",
  off_page: "var(--opc)",
  line: "var(--muted)",
};

/**
 * Plant topology viewer — process / complete / conceptual graphs with search and path highlight.
 */
export default function GraphView({
  project,
  selectedId,
  onSelectId,
}: {
  project: string;
  selectedId?: string | null;
  onSelectId?: (id: string | null) => void;
}) {
  const [level, setLevel] = useState<"complete" | "process" | "conceptual">("process");
  const [g, setG] = useState<PlantGraph | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [pathIds, setPathIds] = useState<Set<string>>(new Set());
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  useEffect(() => {
    setErr(null);
    api
      .graph(project, level)
      .then(setG)
      .catch((e) => {
        setG(null);
        setErr(e.message);
      });
  }, [project, level]);

  const filtered = useMemo(() => {
    if (!g) return [] as GraphNode[];
    const qq = q.toLowerCase();
    return g.nodes
      .filter((n) => !qq || `${n.tag ?? ""} ${n.id} ${n.type} ${n.kind}`.toLowerCase().includes(qq))
      .sort((a, b) => (a.tag ?? a.id).localeCompare(b.tag ?? b.id))
      .slice(0, 200);
  }, [g, q]);

  const trace = async () => {
    if (!from.trim() || !to.trim()) return;
    try {
      const a = await api.chat(project, `trace from ${from} to ${to}`);
      setPathIds(new Set(a.path ?? a.nodes.map((n) => n.id)));
      if (a.nodes[0]) onSelectId?.(a.nodes[0].id);
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  if (err && !g) return <p className="muted">{err}</p>;
  if (!g) return <p className="muted">Loading graph…</p>;

  return (
    <div className="graphview">
      <div className="toolbar row wrap">
        <select value={level} onChange={(e) => setLevel(e.target.value as typeof level)}>
          <option value="process">Process (no instruments)</option>
          <option value="complete">Complete (+ signals)</option>
          <option value="conceptual">Conceptual (equipment / OPC)</option>
        </select>
        <input className="search" placeholder="Filter nodes…" value={q} onChange={(e) => setQ(e.target.value)} />
        <span className="small muted">
          {g.stats.nodes} nodes · {g.stats.edges} edges
        </span>
        <a className="small" href={api.fileUrl(project, "graph/plant.graphml")} download>
          GraphML
        </a>
      </div>
      <div className="toolbar row wrap">
        <input className="search" placeholder="From tag…" value={from} onChange={(e) => setFrom(e.target.value)} />
        <span className="muted">→</span>
        <input className="search" placeholder="To tag…" value={to} onChange={(e) => setTo(e.target.value)} />
        <button onClick={trace}>Trace path</button>
        {pathIds.size > 0 && (
          <button
            onClick={() => {
              setPathIds(new Set());
            }}
          >
            Clear path
          </button>
        )}
      </div>
      <div className="graph-layout">
        <GraphCanvas nodes={filtered} edges={g.edges} selectedId={selectedId} pathIds={pathIds} onSelect={(id) => onSelectId?.(id)} />
        <aside className="inspector">
          <h4>By kind</h4>
          <ul className="issues">
            {Object.entries(g.stats.by_kind).map(([k, v]) => (
              <li key={k}>
                <span style={{ color: KIND_COLOR[k] ?? "inherit" }}>{k}</span>: {v}
              </li>
            ))}
          </ul>
          <h4>Nodes ({filtered.length}{filtered.length === 200 ? "+" : ""})</h4>
          <ul className="nodelist">
            {filtered.map((n) => (
              <li
                key={n.id}
                className={`${selectedId === n.id ? "sel" : ""} ${pathIds.has(n.id) ? "onpath" : ""}`}
                onClick={() => onSelectId?.(n.id)}
              >
                <strong style={{ color: KIND_COLOR[n.kind] }}>{n.tag ?? n.id}</strong>
                <span className="small muted"> {n.type}</span>
              </li>
            ))}
          </ul>
        </aside>
      </div>
    </div>
  );
}

function GraphCanvas({
  nodes,
  edges,
  selectedId,
  pathIds,
  onSelect,
}: {
  nodes: GraphNode[];
  edges: GraphEdge[];
  selectedId?: string | null;
  pathIds: Set<string>;
  onSelect: (id: string) => void;
}) {
  const layout = useMemo(() => layoutRadial(nodes), [nodes]);
  const idSet = useMemo(() => new Set(nodes.map((n) => n.id)), [nodes]);
  const visibleEdges = useMemo(
    () => edges.filter((e) => idSet.has(e.source) && idSet.has(e.target) && e.kind !== "contains").slice(0, 800),
    [edges, idSet],
  );
  const W = 720;
  const H = 560;

  return (
    <svg className="graph-canvas" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Plant graph">
      {visibleEdges.map((e) => {
        const a = layout.get(e.source);
        const b = layout.get(e.target);
        if (!a || !b) return null;
        const on = pathIds.has(e.source) && pathIds.has(e.target);
        return (
          <line
            key={e.id}
            x1={a.x}
            y1={a.y}
            x2={b.x}
            y2={b.y}
            className={on ? "edge onpath" : "edge"}
            data-kind={e.kind}
          />
        );
      })}
      {nodes.map((n) => {
        const p = layout.get(n.id)!;
        return (
          <g key={n.id} className={`gnode ${selectedId === n.id ? "sel" : ""} ${pathIds.has(n.id) ? "onpath" : ""}`} onClick={() => onSelect(n.id)}>
            <circle cx={p.x} cy={p.y} r={selectedId === n.id || pathIds.has(n.id) ? 7 : 5} style={{ fill: KIND_COLOR[n.kind] ?? "var(--muted)" }} />
            {(n.tag || selectedId === n.id) && (
              <text x={p.x + 8} y={p.y + 3} className="glabel">
                {(n.tag ?? n.id).slice(0, 18)}
              </text>
            )}
            <title>{`${n.tag ?? n.id} · ${n.type} · ${n.kind}`}</title>
          </g>
        );
      })}
    </svg>
  );
}

/** Deterministic polar layout by kind rings — no external graph lib. */
function layoutRadial(nodes: GraphNode[]): Map<string, { x: number; y: number }> {
  const W = 720;
  const H = 560;
  const cx = W / 2;
  const cy = H / 2;
  const rings = ["equipment", "valve", "piping_component", "line", "instrument", "off_page"];
  const by: Record<string, GraphNode[]> = {};
  for (const n of nodes) {
    const k = rings.includes(n.kind) ? n.kind : "line";
    (by[k] ??= []).push(n);
  }
  const out = new Map<string, { x: number; y: number }>();
  rings.forEach((kind, ri) => {
    const list = by[kind] ?? [];
    const r = 40 + ri * 55;
    list.forEach((n, i) => {
      const ang = (i / Math.max(list.length, 1)) * Math.PI * 2 - Math.PI / 2;
      out.set(n.id, { x: cx + Math.cos(ang) * r, y: cy + Math.sin(ang) * r * 0.85 });
    });
  });
  return out;
}
