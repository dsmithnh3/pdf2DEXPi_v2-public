import { useEffect, useMemo, useRef, useState } from "react";
import { api, type GraphEdge, type GraphNode, type PlantGraph } from "../api";

type Mode = "system" | "explore" | "path";

const KIND_COLOR: Record<string, string> = {
  equipment: "#1d6fb8",
  instrument: "#0f8a6a",
  valve: "#c45c26",
  piping_component: "#7a5c3a",
  off_page: "#6b7280",
  line: "#4b5563",
};

const PRIMARY = new Set(["equipment", "off_page"]);

function normalize(g: PlantGraph): PlantGraph {
  return {
    ...g,
    nodes: g.nodes.map((n) => ({
      ...n,
      label: n.label ?? n.tag ?? n.id,
      degree: n.degree ?? 0,
      importance: n.importance ?? 50,
      x: n.x ?? null,
      y: n.y ?? null,
    })),
    edges: g.edges.map((e) => ({
      ...e,
      traversable: e.traversable ?? e.kind !== "contains",
    })),
  };
}

function edgeLabel(e: GraphEdge, other?: GraphNode | null): string {
  if (e.line_id) return e.line_id;
  if (other?.kind === "line") return other.label;
  if (other?.tag) return other.tag;
  if (e.kind === "pipe" || e.kind === "branch") return "process";
  return e.kind;
}

/**
 * Collapse intermediates into equipment↔equipment / OPC links.
 * Short walks only (≤3 hops) so shared headers do not become a false clique.
 * Same-type equipment edges kept only when they share a direct line (1 hop).
 */
function buildSystemGraph(g: PlantGraph): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const primaries = g.nodes.filter((n) => PRIMARY.has(n.kind));
  const primaryIds = new Set(primaries.map((n) => n.id));
  const kindOf = new Map(g.nodes.map((n) => [n.id, n.kind]));
  const typeOf = new Map(g.nodes.map((n) => [n.id, n.type]));
  const labelOf = new Map(g.nodes.map((n) => [n.id, n.label]));

  const adj = new Map<string, { id: string; e: GraphEdge }[]>();
  for (const e of g.edges) {
    if (e.traversable === false) continue;
    if (!adj.has(e.source)) adj.set(e.source, []);
    if (!adj.has(e.target)) adj.set(e.target, []);
    adj.get(e.source)!.push({ id: e.target, e });
    adj.get(e.target)!.push({ id: e.source, e });
  }

  const edgeKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  type Link = GraphEdge & { hops: number };
  const links = new Map<string, Link>();

  for (const start of primaryIds) {
    const q: { at: string; line: string | null; conf: number; hops: number }[] = [{ at: start, line: null, conf: 1, hops: 0 }];
    const seen = new Set<string>([start]);
    while (q.length) {
      const cur = q.shift()!;
      if (cur.hops >= 6) continue;
      for (const n of adj.get(cur.at) ?? []) {
        if (n.id === start) continue;
        const viaLine = kindOf.get(n.id) === "line" ? labelOf.get(n.id) ?? null : null;
        const line = cur.line ?? n.e.line_id ?? viaLine;
        const conf = Math.min(cur.conf, n.e.confidence);
        const hops = cur.hops + 1;
        if (primaryIds.has(n.id)) {
          const sameType = typeOf.get(start) === typeOf.get(n.id) && kindOf.get(start) === "equipment";
          // Same-type links only when they share a direct line; otherwise deep walks invent cliques.
          if (sameType && hops > 1) continue;
          const key = edgeKey(start, n.id);
          const prev = links.get(key);
          const better =
            !prev ||
            hops < prev.hops ||
            (hops === prev.hops && (line?.length ?? 0) > (prev.line_id?.length ?? 0));
          if (better) {
            links.set(key, {
              id: `sys.${key}`,
              source: start,
              target: n.id,
              kind: "pipe",
              line_id: line,
              confidence: conf,
              traversable: true,
              hops,
            });
          }
          continue;
        }
        if (seen.has(n.id)) continue;
        seen.add(n.id);
        const k = kindOf.get(n.id);
        if (k === "line" || k === "valve" || k === "piping_component" || k === "instrument") {
          q.push({ at: n.id, line, conf, hops });
        }
      }
    }
  }

  // Drop same-type clique edges when one line tag fans out to >2 units (header noise).
  const lineFan = new Map<string, Set<string>>();
  for (const e of links.values()) {
    if (!e.line_id) continue;
    if (kindOf.get(e.source) !== "equipment" || kindOf.get(e.target) !== "equipment") continue;
    if (typeOf.get(e.source) !== typeOf.get(e.target)) continue;
    if (!lineFan.has(e.line_id)) lineFan.set(e.line_id, new Set());
    lineFan.get(e.line_id)!.add(e.source);
    lineFan.get(e.line_id)!.add(e.target);
  }
  const noisy = new Set([...lineFan.entries()].filter(([, s]) => s.size > 2).map(([L]) => L));

  const edges: GraphEdge[] = [];
  for (const e of links.values()) {
    if (e.line_id && noisy.has(e.line_id) && typeOf.get(e.source) === typeOf.get(e.target)) continue;
    const { hops: _h, ...rest } = e;
    void _h;
    edges.push(rest);
  }

  return { nodes: primaries, edges };
}

function directNeighbors(g: PlantGraph, id: string): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const self = byId.get(id);
  if (self) nodes.set(id, self);
  for (const e of g.edges) {
    if (e.traversable === false) continue;
    if (e.source !== id && e.target !== id) continue;
    const other = e.source === id ? e.target : e.source;
    const on = byId.get(other);
    if (!on) continue;
    nodes.set(other, on);
    edges.push(e);
  }
  return { nodes: [...nodes.values()], edges };
}

/**
 * Plant connectivity workbench — spatial system diagram, radial explore, path timeline.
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
  const [g, setG] = useState<PlantGraph | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("system");
  const [q, setQ] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [pathNodes, setPathNodes] = useState<GraphNode[]>([]);
  const [pathIds, setPathIds] = useState<string[]>([]);
  const [tracing, setTracing] = useState(false);
  const [includeOpc, setIncludeOpc] = useState(false);

  useEffect(() => {
    setErr(null);
    api
      .graph(project, "process")
      .then((raw) => setG(normalize(raw)))
      .catch((e) => {
        setG(null);
        setErr(e.message);
      });
  }, [project]);

  const system = useMemo(() => {
    if (!g) return { nodes: [] as GraphNode[], edges: [] as GraphEdge[] };
    const s = buildSystemGraph(g);
    const nodes = includeOpc ? s.nodes : s.nodes.filter((n) => n.kind === "equipment");
    const ids = new Set(nodes.map((n) => n.id));
    return {
      nodes,
      edges: s.edges.filter((e) => ids.has(e.source) && ids.has(e.target)),
    };
  }, [g, includeOpc]);

  const explore = useMemo(() => {
    if (!g || !selectedId) return null;
    return directNeighbors(g, selectedId);
  }, [g, selectedId]);

  const catalog = useMemo(() => {
    if (!g) return [] as GraphNode[];
    const qq = q.trim().toLowerCase();
    const rank = (k: string) => (k === "equipment" ? 0 : k === "valve" ? 1 : k === "instrument" ? 2 : k === "off_page" ? 3 : 4);
    return g.nodes
      .filter((n) => PRIMARY.has(n.kind) || (n.tag && (n.kind === "valve" || n.kind === "instrument")))
      .filter((n) => !qq || `${n.label} ${n.tag ?? ""} ${n.type} ${n.id}`.toLowerCase().includes(qq))
      .sort((a, b) => rank(a.kind) - rank(b.kind) || (a.label || a.id).localeCompare(b.label || b.id));
  }, [g, q]);

  const selected = g?.nodes.find((n) => n.id === selectedId) ?? null;
  const pathSet = useMemo(() => new Set(pathIds), [pathIds]);

  const pick = (id: string) => {
    onSelectId?.(id);
    setQ("");
  };

  const pickExplore = (id: string) => {
    pick(id);
    setMode("explore");
  };

  const trace = async () => {
    if (!from.trim() || !to.trim()) return;
    setTracing(true);
    setErr(null);
    try {
      const r = await api.graphPath(project, from.trim(), to.trim(), "process");
      if (!r.path || !r.nodes.length) {
        setPathNodes([]);
        setPathIds([]);
        setErr(`No path between ${from} and ${to}`);
      } else {
        setPathNodes(r.nodes);
        setPathIds(r.path);
        setMode("path");
        onSelectId?.(r.from);
        setErr(null);
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setTracing(false);
    }
  };

  if (err && !g) return <p className="muted">{err}</p>;
  if (!g) return <p className="muted">Loading plant connectivity…</p>;

  return (
    <div className="g2">
      <header className="g2-header">
        <div>
          <h3 className="g2-title">Plant connectivity</h3>
          <p className="small muted">
            Sheet-spatial equipment diagram · neighborhood explore · hop-by-hop path. {system.nodes.length} assets · {system.edges.length}{" "}
            process links
          </p>
        </div>
        <div className="g2-modes" role="tablist">
          {(
            [
              ["system", "System map"],
              ["explore", "Explore"],
              ["path", "Path"],
            ] as const
          ).map(([id, label]) => (
            <button key={id} type="button" role="tab" className={mode === id ? "active" : ""} aria-selected={mode === id} onClick={() => setMode(id)}>
              {label}
            </button>
          ))}
        </div>
      </header>

      <div className="g2-trace card">
        <div className="row wrap">
          <input className="search" placeholder="From tag (e.g. RP-5)" value={from} onChange={(e) => setFrom(e.target.value)} list="g2-tags" />
          <span className="muted">→</span>
          <input className="search" placeholder="To tag (e.g. RP-6)" value={to} onChange={(e) => setTo(e.target.value)} list="g2-tags" />
          <datalist id="g2-tags">
            {g.nodes
              .filter((n) => n.tag)
              .slice(0, 500)
              .map((n) => (
                <option key={n.id} value={n.tag!} />
              ))}
          </datalist>
          <button className="primary" type="button" disabled={tracing || !from.trim() || !to.trim()} onClick={() => void trace()}>
            {tracing ? "Tracing…" : "Trace path"}
          </button>
          {pathIds.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setPathIds([]);
                setPathNodes([]);
                setMode("system");
              }}
            >
              Clear
            </button>
          )}
          {mode === "system" && (
            <label className="chip" style={{ marginLeft: "auto" }}>
              <input type="checkbox" checked={includeOpc} onChange={(e) => setIncludeOpc(e.target.checked)} />
              Off-page connectors
            </label>
          )}
        </div>
        {err && <p className="bad small">{err}</p>}
      </div>

      <div className="g2-body">
        <aside className="g2-catalog card">
          <input className="search" placeholder="Search assets…" value={q} onChange={(e) => setQ(e.target.value)} />
          {q && (
            <button type="button" className="linklike g2-clear-q" onClick={() => setQ("")}>
              Clear search
            </button>
          )}
          <ul className="g2-catalog-list">
            {catalog.map((n) => (
              <li key={n.id} className={selectedId === n.id ? "sel" : ""} onClick={() => pickExplore(n.id)}>
                <span className="g2-dot" style={{ background: KIND_COLOR[n.kind] }} />
                <div>
                  <strong>{n.label}</strong>
                  <div className="small muted">{n.type.replace(/_/g, " ")}</div>
                </div>
              </li>
            ))}
          </ul>
        </aside>

        <main className="g2-main card">
          {mode === "system" && (
            <SystemDiagram nodes={system.nodes} edges={system.edges} selectedId={selectedId} pathIds={pathSet} onSelect={pickExplore} />
          )}

          {mode === "explore" &&
            (selected && explore ? (
              <ExploreDiagram
                focus={selected}
                nodes={explore.nodes}
                edges={explore.edges}
                selectedId={selectedId}
                onSelect={pickExplore}
                onTraceFrom={() => setFrom(selected.tag ?? selected.id)}
                onTraceTo={() => setTo(selected.tag ?? selected.id)}
              />
            ) : (
              <div className="g2-empty">
                <h4>Explore a neighborhood</h4>
                <p className="muted">Select equipment on the system map or from the catalog.</p>
              </div>
            ))}

          {mode === "path" &&
            (pathNodes.length ? (
              <PathTimeline nodes={pathNodes} onSelect={pick} selectedId={selectedId} />
            ) : (
              <div className="g2-empty">
                <h4>Trace a path</h4>
                <p className="muted">Enter two tags above and click Trace path.</p>
              </div>
            ))}
        </main>

        <aside className="g2-detail card">
          {selected ? (
            <DetailPanel
              node={selected}
              graph={g}
              onNeighbor={pickExplore}
              onFrom={() => setFrom(selected.tag ?? selected.id)}
              onTo={() => setTo(selected.tag ?? selected.id)}
              onExplore={() => setMode("explore")}
            />
          ) : (
            <div className="g2-empty">
              <h4>Details</h4>
              <p className="small muted">Select an asset to inspect connections and confidence.</p>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}

function DetailPanel({
  node,
  graph,
  onNeighbor,
  onFrom,
  onTo,
  onExplore,
}: {
  node: GraphNode;
  graph: PlantGraph;
  onNeighbor: (id: string) => void;
  onFrom: () => void;
  onTo: () => void;
  onExplore: () => void;
}) {
  const nbr = useMemo(() => {
    const { nodes, edges } = directNeighbors(graph, node.id);
    const byId = new Map(nodes.map((n) => [n.id, n]));
    return edges
      .map((e) => {
        const oid = e.source === node.id ? e.target : e.source;
        const other = byId.get(oid);
        if (!other || other.id === node.id) return null;
        return { other, label: edgeLabel(e, other) };
      })
      .filter(Boolean) as { other: GraphNode; label: string }[];
  }, [graph, node.id]);

  const seen = new Set<string>();
  const unique = nbr.filter((r) => {
    if (seen.has(r.other.id)) return false;
    seen.add(r.other.id);
    return true;
  });

  return (
    <>
      <div className="g2-detail-head">
        <span className="g2-kind" style={{ background: KIND_COLOR[node.kind] }}>
          {node.kind.replace(/_/g, " ")}
        </span>
        <h4>{node.label}</h4>
        <p className="small muted">{node.type.replace(/_/g, " ")}</p>
      </div>
      <dl className="g2-dl">
        {(
          [
            ["DEXPI", node.dexpi_class],
            ["service", node.service],
            ["size", node.size],
            ["degree", node.degree],
            ["confidence", node.confidence.toFixed(2)],
            ["page", node.page],
            ["id", node.id],
          ] as const
        )
          .filter(([, v]) => v !== null && v !== undefined && v !== "")
          .map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{String(v)}</dd>
            </div>
          ))}
      </dl>
      <div className="row wrap" style={{ gap: 6, margin: "10px 0" }}>
        <button type="button" onClick={onExplore}>
          Explore
        </button>
        <button type="button" onClick={onFrom}>
          Path from
        </button>
        <button type="button" onClick={onTo}>
          Path to
        </button>
      </div>
      <h5 className="g2-h5">Connected ({unique.length})</h5>
      <ul className="g2-nbr">
        {unique.slice(0, 40).map(({ other, label }) => (
          <li key={other.id} onClick={() => onNeighbor(other.id)}>
            <span className="g2-dot" style={{ background: KIND_COLOR[other.kind] }} />
            <span>
              <strong>{other.label}</strong>
              {label !== other.label && <span className="small muted"> · via {label}</span>}
              {label === other.label && <span className="small muted"> · {other.kind.replace(/_/g, " ")}</span>}
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

/** Vertical hop timeline — every stop + line label between. */
function PathTimeline({ nodes, onSelect, selectedId }: { nodes: GraphNode[]; onSelect: (id: string) => void; selectedId?: string | null }) {
  return (
    <div className="g2-path">
      <div className="row between wrap g2-main-bar">
        <h4 className="g2-section-title">
          Route · {nodes.length} stops · {Math.max(0, nodes.length - 1)} hops
        </h4>
        <p className="small muted mono">{nodes.map((n) => n.label).join(" → ")}</p>
      </div>
      <ol className="g2-timeline">
        {nodes.map((n, i) => (
          <li key={`${n.id}-${i}`} className="g2-tl-step">
            {i > 0 && (
              <div className="g2-tl-connector" aria-hidden>
                <span className="g2-tl-rail" />
                <span className="g2-tl-hop">hop {i}</span>
              </div>
            )}
            <button
              type="button"
              className={`g2-tl-card kind-${n.kind} ${selectedId === n.id ? "sel" : ""} ${n.kind === "line" ? "is-line" : ""}`}
              onClick={() => onSelect(n.id)}
            >
              <span className="g2-tl-idx">{i + 1}</span>
              <div className="g2-tl-body">
                <span className="g2-path-kind">{n.kind.replace(/_/g, " ")}</span>
                <strong className="g2-tl-tag">{n.label}</strong>
                <span className="small muted">
                  {n.kind === "line"
                    ? [n.size, n.service].filter(Boolean).join(" · ") || n.type.replace(/_/g, " ")
                    : n.type.replace(/_/g, " ")}
                </span>
              </div>
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** Radial neighborhood: focus in center, neighbors on a ring with labeled spokes. */
function ExploreDiagram({
  focus,
  nodes,
  edges,
  selectedId,
  onSelect,
  onTraceFrom,
  onTraceTo,
}: {
  focus: GraphNode;
  nodes: GraphNode[];
  edges: GraphEdge[];
  selectedId?: string | null;
  onSelect: (id: string) => void;
  onTraceFrom: () => void;
  onTraceTo: () => void;
}) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const rows = edges
    .map((e) => {
      const otherId = e.source === focus.id ? e.target : e.source;
      const other = byId.get(otherId);
      if (!other || other.id === focus.id) return null;
      return { other, e, label: edgeLabel(e, other) };
    })
    .filter(Boolean) as { other: GraphNode; e: GraphEdge; label: string }[];

  const seen = new Set<string>();
  const unique = rows.filter((r) => {
    if (seen.has(r.other.id)) return false;
    seen.add(r.other.id);
    return true;
  });

  const W = 760;
  const H = 480;
  const cx = W / 2;
  const cy = H / 2;
  const R = 175;
  const fw = 128;
  const fh = 58;

  const placed = unique.map((row, i) => {
    const a = (Math.PI * 2 * i) / Math.max(unique.length, 1) - Math.PI / 2;
    const x = cx + Math.cos(a) * R;
    const y = cy + Math.sin(a) * R;
    return { ...row, x, y, a };
  });

  return (
    <div className="g2-explore">
      <div className="row between wrap g2-main-bar">
        <h4 className="g2-section-title">
          Around <span style={{ color: KIND_COLOR[focus.kind] }}>{focus.label}</span>
          <span className="small muted"> · {unique.length} connections</span>
        </h4>
        <div className="row">
          <button type="button" onClick={onTraceFrom}>
            Path from
          </button>
          <button type="button" onClick={onTraceTo}>
            Path to
          </button>
        </div>
      </div>

      {unique.length === 0 ? (
        <p className="muted small">No traversable neighbors recorded for this asset.</p>
      ) : (
        <div className="g2-svg-wrap">
          <svg viewBox={`0 0 ${W} ${H}`} className="g2-diagram" role="img" aria-label={`Neighborhood of ${focus.label}`}>
            {placed.map(({ other, label, x, y }) => {
              const midX = cx + (x - cx) * 0.55;
              const midY = cy + (y - cy) * 0.55;
              const active = selectedId === other.id;
              const showPill = label !== other.label;
              const sub =
                other.kind === "line"
                  ? [other.size, other.service].filter(Boolean).join(" ") || "piping run"
                  : other.type.replace(/_/g, " ");
              return (
                <g key={other.id}>
                  <line x1={cx} y1={cy} x2={x} y2={y} className={`g2-spoke ${active ? "active" : ""}`} />
                  {showPill && (
                    <>
                      <rect x={midX - 40} y={midY - 9} width={80} height={16} rx={4} className="g2-edge-pill" />
                      <text x={midX} y={midY + 3} textAnchor="middle" className="g2-edge-label">
                        {label.length > 14 ? `${label.slice(0, 13)}…` : label}
                      </text>
                    </>
                  )}
                  <g className={`g2-node ${active ? "sel" : ""}`} style={{ cursor: "pointer" }} onClick={() => onSelect(other.id)}>
                    <rect
                      x={x - 58}
                      y={y - 26}
                      width={116}
                      height={52}
                      rx={8}
                      fill="#fff"
                      stroke={KIND_COLOR[other.kind] ?? "#888"}
                      strokeWidth={active ? 2.5 : 1.5}
                    />
                    <text x={x} y={y - 4} textAnchor="middle" className="g2-node-tag">
                      {other.label.length > 14 ? `${other.label.slice(0, 13)}…` : other.label}
                    </text>
                    <text x={x} y={y + 12} textAnchor="middle" className="g2-node-sub">
                      {sub.length > 18 ? `${sub.slice(0, 17)}…` : sub}
                    </text>
                  </g>
                </g>
              );
            })}
            <g className="g2-node focus" style={{ cursor: "pointer" }} onClick={() => onSelect(focus.id)}>
              <rect x={cx - fw / 2} y={cy - fh / 2} width={fw} height={fh} rx={10} fill={KIND_COLOR[focus.kind]} stroke={KIND_COLOR[focus.kind]} />
              <text x={cx} y={cy - 4} textAnchor="middle" className="g2-node-tag on-dark">
                {focus.label}
              </text>
              <text x={cx} y={cy + 14} textAnchor="middle" className="g2-node-sub on-dark">
                {focus.type.replace(/_/g, " ").slice(0, 18)}
              </text>
            </g>
          </svg>
        </div>
      )}

      <ul className="g2-conn-list g2-conn-compact">
        {unique.map(({ other, label }) => {
          const meta =
            other.kind === "line"
              ? [other.size, other.service].filter(Boolean).join(" ") || other.type.replace(/_/g, " ")
              : other.type.replace(/_/g, " ");
          // Prefer real line tags; never show a useless generic "line"/"pipe" chip.
          const via = other.kind === "line" ? other.label : label === other.label ? meta || other.kind : label;
          return (
            <li key={other.id} className={selectedId === other.id ? "sel" : ""}>
              <button type="button" className="g2-conn-row" onClick={() => onSelect(other.id)}>
                <span className="g2-conn-via" title={via}>
                  {via}
                </span>
                <span className="g2-conn-arrow">→</span>
                <span className="g2-dot" style={{ background: KIND_COLOR[other.kind] }} />
                <span className="g2-conn-to">
                  <strong>{other.kind === "line" ? meta || other.type.replace(/_/g, " ") : other.label}</strong>
                  {other.kind !== "line" && <span className="small muted"> · {meta}</span>}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

type Pt = { id: string; n: GraphNode; x: number; y: number };

/** Sheet-spatial system diagram with labeled process edges. */
function SystemDiagram({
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
  const wrapRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<string | null>(null);

  const layout = useMemo(() => {
    const W = 980;
    const H = 620;
    const pad = 80;
    const withPos = nodes.filter((n) => n.x != null && n.y != null);
    const pts: Pt[] = [];

    if (withPos.length >= 2) {
      const xs = withPos.map((n) => n.x!);
      const ys = withPos.map((n) => n.y!);
      const sx = [...xs].sort((a, b) => a - b);
      const sy = [...ys].sort((a, b) => a - b);
      const p = (arr: number[], t: number) => arr[Math.max(0, Math.min(arr.length - 1, Math.floor(t * (arr.length - 1))))]!;
      let minX = p(sx, 0.02);
      let maxX = p(sx, 0.98);
      let minY = p(sy, 0.02);
      let maxY = p(sy, 0.98);
      if (maxX - minX < 0.08) {
        minX -= 0.12;
        maxX += 0.12;
      }
      if (maxY - minY < 0.08) {
        minY -= 0.12;
        maxY += 0.12;
      }
      for (const n of nodes) {
        const nx = n.x ?? (minX + maxX) / 2;
        const ny = n.y ?? (minY + maxY) / 2;
        const x = pad + ((nx - minX) / (maxX - minX)) * (W - pad * 2);
        const y = pad + ((ny - minY) / (maxY - minY)) * (H - pad * 2);
        pts.push({ id: n.id, n, x, y });
      }
    } else {
      nodes.forEach((n, i) => {
        const a = (Math.PI * 2 * i) / Math.max(nodes.length, 1) - Math.PI / 2;
        pts.push({
          id: n.id,
          n,
          x: W / 2 + Math.cos(a) * Math.min(W, H) * 0.32,
          y: H / 2 + Math.sin(a) * Math.min(W, H) * 0.32,
        });
      });
    }

    // Hard separation — equipment cards need ~140px clearance.
    for (let iter = 0; iter < 120; iter++) {
      for (let i = 0; i < pts.length; i++) {
        for (let j = i + 1; j < pts.length; j++) {
          const a = pts[i]!;
          const b = pts[j]!;
          let dx = b.x - a.x;
          let dy = b.y - a.y;
          // Prefer horizontal spread when nodes share a Y band (compressor row).
          if (Math.abs(dy) < 40 && Math.abs(dx) < 1) dx = (i % 2 === 0 ? 1 : -1) * 0.5;
          let d = Math.hypot(dx, dy) || 0.01;
          const minD = a.n.kind === "off_page" || b.n.kind === "off_page" ? 100 : 148;
          if (d < minD) {
            const push = ((minD - d) / d) * 0.55;
            dx *= push;
            dy *= push;
            a.x -= dx;
            a.y -= dy;
            b.x += dx;
            b.y += dy;
          }
        }
      }
      for (const p of pts) {
        p.x = Math.max(pad, Math.min(W - pad, p.x));
        p.y = Math.max(pad, Math.min(H - pad, p.y));
      }
    }

    return { W, H, pts, byId: new Map(pts.map((p) => [p.id, p])) };
  }, [nodes]);

  const focusId = hover || (pathIds.size ? null : selectedId);
  const incident = useMemo(() => {
    if (pathIds.size > 0) {
      // Path mode: keep path equipment bright; dim the rest.
      const set = new Set<string>([...pathIds]);
      for (const e of edges) {
        if (pathIds.has(e.source) && pathIds.has(e.target)) set.add(e.id);
      }
      return set;
    }
    if (!focusId) return null;
    const set = new Set<string>();
    for (const e of edges) {
      if (e.source === focusId || e.target === focusId) {
        set.add(e.id);
        set.add(e.source);
        set.add(e.target);
      }
    }
    return set;
  }, [edges, focusId, pathIds]);

  if (nodes.length === 0) {
    return <p className="muted">No equipment in the graph yet.</p>;
  }

  const { W, H, pts, byId } = layout;
  const nw = (n: GraphNode) => (n.kind === "off_page" ? 96 : 124);
  const nh = (n: GraphNode) => (n.kind === "off_page" ? 42 : 58);

  /** Move a point from center toward target until it clears the node rectangle. */
  const port = (from: Pt, toX: number, toY: number) => {
    const w = nw(from.n) / 2 + 4;
    const h = nh(from.n) / 2 + 4;
    const dx = toX - from.x;
    const dy = toY - from.y;
    const sx = dx === 0 ? Infinity : w / Math.abs(dx);
    const sy = dy === 0 ? Infinity : h / Math.abs(dy);
    const t = Math.min(sx, sy, 1);
    return { x: from.x + dx * t, y: from.y + dy * t };
  };

  const hitsNode = (x: number, y: number, node: Pt, pad = 10) => {
    const w = nw(node.n) / 2 + pad;
    const h = nh(node.n) / 2 + pad;
    return Math.abs(x - node.x) <= w && Math.abs(y - node.y) <= h;
  };

  /** Sample quadratic; true if any sample sits inside a third-party card. */
  const curveBlocked = (p0: { x: number; y: number }, c: { x: number; y: number }, p1: { x: number; y: number }, aId: string, bId: string) => {
    for (let s = 1; s <= 7; s++) {
      const t = s / 8;
      const u = 1 - t;
      const x = u * u * p0.x + 2 * u * t * c.x + t * t * p1.x;
      const y = u * u * p0.y + 2 * u * t * c.y + t * t * p1.y;
      for (const o of pts) {
        if (o.id === aId || o.id === bId) continue;
        if (hitsNode(x, y, o)) return true;
      }
    }
    return false;
  };

  // Obstacle-aware curves: bend until the path clears intervening cards.
  const edgeGeom = edges.map((e, i) => {
    const a = byId.get(e.source);
    const b = byId.get(e.target);
    if (!a || !b) return null;
    const midX = (a.x + b.x) / 2;
    const midY = (a.y + b.y) / 2;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    const prefer = i % 2 === 0 ? 1 : -1;
    const clamp = (x: number, y: number) => ({
      x: Math.max(24, Math.min(W - 24, x)),
      y: Math.max(24, Math.min(H - 24, y)),
    });
    let best = { cpx: midX + nx * 36 * prefer, cpy: midY + ny * 36 * prefer, score: 1e9 };
    for (const bend of [36, 64, 96, 132, 170, 210]) {
      for (const side of [prefer, -prefer]) {
        const raw = clamp(midX + nx * bend * side, midY + ny * bend * side);
        const cpx = raw.x;
        const cpy = raw.y;
        const p0 = port(a, cpx, cpy);
        const p1 = port(b, cpx, cpy);
        const blocked = curveBlocked(p0, { x: cpx, y: cpy }, p1, a.id, b.id);
        const score = (blocked ? 1000 : 0) + bend + (Math.abs(cpx - (midX + nx * bend * side)) + Math.abs(cpy - (midY + ny * bend * side))) * 0.2;
        if (score < best.score) best = { cpx, cpy, score };
        if (!blocked) {
          best = { cpx, cpy, score };
          break;
        }
      }
      if (best.score < 1000) break;
    }
    const p0 = port(a, best.cpx, best.cpy);
    const p1 = port(b, best.cpx, best.cpy);
    return { e, a, b, p0, p1, cpx: best.cpx, cpy: best.cpy, label: e.line_id || "—" };
  });

  return (
    <div className="g2-system" ref={wrapRef}>
      <div className="row between wrap g2-main-bar">
        <h4 className="g2-section-title">Equipment connectivity</h4>
        <p className="small muted">Sheet positions · hover to focus links · path hops in terracotta</p>
      </div>
      <div className="g2-svg-wrap">
        <svg viewBox={`0 0 ${W} ${H}`} className="g2-diagram g2-system-svg" role="img" aria-label="System connectivity diagram">
          {edgeGeom.map((g) => {
            if (!g) return null;
            const { e, p0, p1, cpx, cpy, label } = g;
            const onPath = pathIds.has(e.source) && pathIds.has(e.target);
            const dim = incident != null && !incident.has(e.id);
            const lw = Math.min(96, 12 + label.length * 6.4);
            return (
              <g key={e.id} className={`g2-edge ${onPath ? "onpath" : ""} ${dim ? "dim" : ""}`}>
                <path d={`M ${p0.x} ${p0.y} Q ${cpx} ${cpy} ${p1.x} ${p1.y}`} fill="none" className="g2-edge-path" />
                {label !== "—" && (
                  <>
                    <rect x={cpx - lw / 2} y={cpy - 9} width={lw} height={16} rx={3} className="g2-edge-pill" />
                    <text x={cpx} y={cpy + 3} textAnchor="middle" className="g2-edge-label">
                      {label.length > 14 ? `${label.slice(0, 13)}…` : label}
                    </text>
                  </>
                )}
              </g>
            );
          })}

          {pts.map(({ id, n, x, y }) => {
            const w = nw(n);
            const h = nh(n);
            const sel = selectedId === id;
            const onPath = pathIds.has(id);
            const dim = incident != null && !incident.has(id);
            const typeLabel = n.type.replace(/_/g, " ");
            const fill = onPath ? "#fceee6" : sel ? "#e8f1fb" : n.kind === "equipment" ? "#fff" : "#f8fafc";
            return (
              <g
                key={id}
                className={`g2-node ${sel ? "sel" : ""} ${onPath ? "onpath" : ""} ${dim ? "dim" : ""}`}
                style={{ cursor: "pointer" }}
                onClick={() => onSelect(id)}
                onMouseEnter={() => setHover(id)}
                onMouseLeave={() => setHover(null)}
              >
                <rect
                  x={x - w / 2}
                  y={y - h / 2}
                  width={w}
                  height={h}
                  rx={n.kind === "off_page" ? 6 : 10}
                  fill={fill}
                  stroke={onPath ? "#c45c26" : KIND_COLOR[n.kind]}
                  strokeWidth={sel || onPath ? 2.8 : 1.6}
                  strokeDasharray={n.kind === "off_page" ? "4 3" : undefined}
                />
                <text x={x} y={y - (n.kind === "off_page" ? 2 : 6)} textAnchor="middle" className="g2-node-tag">
                  {n.label.length > 16 ? `${n.label.slice(0, 15)}…` : n.label}
                </text>
                {n.kind !== "off_page" && (
                  <text x={x} y={y + 12} textAnchor="middle" className="g2-node-sub">
                    {typeLabel.length > 20 ? `${typeLabel.slice(0, 19)}…` : typeLabel}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>

      <h5 className="g2-h5">Process links ({edges.length})</h5>
      <div className="g2-link-scroll">
        <table className="g2-link-table">
          <thead>
            <tr>
              <th>From</th>
              <th>Line</th>
              <th>To</th>
            </tr>
          </thead>
          <tbody>
            {edges
              .slice()
              .sort((a, b) => (a.line_id ?? "").localeCompare(b.line_id ?? ""))
              .map((e) => {
                const a = byId.get(e.source)?.n;
                const b = byId.get(e.target)?.n;
                if (!a || !b) return null;
                const onPath = pathIds.has(a.id) && pathIds.has(b.id);
                const dim = incident != null && !(incident.has(a.id) && incident.has(b.id));
                return (
                  <tr key={e.id} className={`${onPath ? "onpath" : ""} ${dim ? "dim" : ""}`}>
                    <td>
                      <button type="button" className="linklike" onClick={() => onSelect(a.id)}>
                        {a.label}
                      </button>
                    </td>
                    <td className="g2-line-cell">{e.line_id ?? "—"}</td>
                    <td>
                      <button type="button" className="linklike" onClick={() => onSelect(b.id)}>
                        {b.label}
                      </button>
                    </td>
                  </tr>
                );
              })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
