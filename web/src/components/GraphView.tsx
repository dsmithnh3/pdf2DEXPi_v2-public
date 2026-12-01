import { useEffect, useMemo, useState } from "react";
import { api, type GraphEdge, type GraphNode, type PlantGraph } from "../api";

type Mode = "system" | "explore" | "path";

const KIND_COLOR: Record<string, string> = {
  equipment: "var(--eq)",
  instrument: "var(--instr)",
  valve: "var(--valve)",
  piping_component: "var(--pc)",
  off_page: "var(--opc)",
  line: "var(--muted)",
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

/** Collapse intermediates into labeled equipment↔equipment / OPC links (system map). */
function buildSystemGraph(g: PlantGraph): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const primaries = g.nodes.filter((n) => PRIMARY.has(n.kind));
  const primaryIds = new Set(primaries.map((n) => n.id));
  const kindOf = new Map(g.nodes.map((n) => [n.id, n.kind]));

  const adj = new Map<string, { id: string; e: GraphEdge }[]>();
  for (const e of g.edges) {
    if (e.traversable === false) continue;
    if (!adj.has(e.source)) adj.set(e.source, []);
    if (!adj.has(e.target)) adj.set(e.target, []);
    adj.get(e.source)!.push({ id: e.target, e });
    adj.get(e.target)!.push({ id: e.source, e });
  }

  const edgeKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const links = new Map<string, GraphEdge>();

  for (const start of primaryIds) {
    const q: { at: string; line: string | null; conf: number; hops: number }[] = [{ at: start, line: null, conf: 1, hops: 0 }];
    const seen = new Set<string>([start]);
    while (q.length) {
      const cur = q.shift()!;
      if (cur.hops > 6) continue;
      for (const n of adj.get(cur.at) ?? []) {
        if (n.id === start) continue;
        const line = cur.line ?? n.e.line_id ?? null;
        const conf = Math.min(cur.conf, n.e.confidence);
        if (primaryIds.has(n.id)) {
          const key = edgeKey(start, n.id);
          const prev = links.get(key);
          if (!prev || (line && !prev.line_id)) {
            links.set(key, {
              id: `sys.${key}`,
              source: start,
              target: n.id,
              kind: "pipe",
              line_id: line,
              confidence: conf,
              traversable: true,
            });
          }
          continue;
        }
        if (seen.has(n.id)) continue;
        seen.add(n.id);
        // walk through lines, valves, piping components
        const k = kindOf.get(n.id);
        if (k === "line" || k === "valve" || k === "piping_component" || k === "instrument") {
          q.push({ at: n.id, line, conf, hops: cur.hops + 1 });
        }
      }
    }
  }

  return { nodes: primaries, edges: [...links.values()] };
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
 * Plant connectivity workbench — system map, neighborhood explore, path strip.
 * Not a generic network hairball.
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
    return {
      nodes: includeOpc ? s.nodes : s.nodes.filter((n) => n.kind === "equipment"),
      edges: s.edges.filter((e) => {
        if (includeOpc) return true;
        const a = s.nodes.find((n) => n.id === e.source);
        const b = s.nodes.find((n) => n.id === e.target);
        return a?.kind === "equipment" && b?.kind === "equipment";
      }),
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

  const pick = (id: string) => {
    onSelectId?.(id);
    setQ("");
    if (mode === "system") setMode("explore");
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
            System map of equipment and off-page links · explore a neighborhood · trace a path. {system.nodes.length} assets ·{" "}
            {system.edges.length} process links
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
        </div>
        {err && <p className="bad small">{err}</p>}
      </div>

      <div className="g2-body">
        <aside className="g2-catalog card">
          <input className="search" placeholder="Search assets…" value={q} onChange={(e) => setQ(e.target.value)} />
          <ul className="g2-catalog-list">
            {catalog.map((n) => (
              <li key={n.id} className={selectedId === n.id ? "sel" : ""} onClick={() => pick(n.id)}>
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
            <>
              <div className="row between wrap g2-main-bar">
                <span className="small muted">Equipment and off-page connectors linked by process lines</span>
                <label className="chip">
                  <input type="checkbox" checked={includeOpc} onChange={(e) => setIncludeOpc(e.target.checked)} />
                  Show off-page connectors
                </label>
              </div>
              <SystemMap
                nodes={system.nodes}
                edges={system.edges}
                selectedId={selectedId}
                pathIds={new Set(pathIds)}
                onSelect={pick}
              />
            </>
          )}

          {mode === "explore" &&
            (selected && explore ? (
              <ExploreMap
                focus={selected}
                nodes={explore.nodes}
                edges={explore.edges}
                selectedId={selectedId}
                onSelect={pick}
                onTraceFrom={() => setFrom(selected.tag ?? selected.id)}
                onTraceTo={() => setTo(selected.tag ?? selected.id)}
              />
            ) : (
              <div className="g2-empty">
                <h4>Explore a neighborhood</h4>
                <p className="muted">Select equipment from the list or the system map to see what connects to it.</p>
              </div>
            ))}

          {mode === "path" &&
            (pathNodes.length ? (
              <PathStrip nodes={pathNodes} onSelect={pick} selectedId={selectedId} />
            ) : (
              <div className="g2-empty">
                <h4>Trace a path</h4>
                <p className="muted">Enter two tags above and click Trace path to see the hop-by-hop route.</p>
              </div>
            ))}
        </main>

        <aside className="g2-detail card">
          {selected ? (
            <DetailPanel
              node={selected}
              graph={g}
              onNeighbor={pick}
              onFrom={() => {
                setFrom(selected.tag ?? selected.id);
              }}
              onTo={() => {
                setTo(selected.tag ?? selected.id);
              }}
              onExplore={() => setMode("explore")}
            />
          ) : (
            <div className="g2-empty">
              <h4>Details</h4>
              <p className="small muted">Select an asset to see connections, service, and confidence.</p>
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
  const nbr = useMemo(() => directNeighbors(graph, node.id).nodes.filter((n) => n.id !== node.id), [graph, node.id]);
  return (
    <>
      <div className="g2-detail-head">
        <span className="g2-kind" style={{ background: KIND_COLOR[node.kind] }}>
          {node.kind.replace(/_/g, " ")}
        </span>
        <h4>{node.label}</h4>
        <p className="small muted">{node.type}</p>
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
      <h5 className="g2-h5">Connected ({nbr.length})</h5>
      <ul className="g2-nbr">
        {nbr.slice(0, 40).map((n) => (
          <li key={n.id} onClick={() => onNeighbor(n.id)}>
            <span className="g2-dot" style={{ background: KIND_COLOR[n.kind] }} />
            <span>
              <strong>{n.label}</strong>
              <span className="small muted"> · {n.kind.replace(/_/g, " ")}</span>
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

/** Large labeled path strip — every hop visible. */
function PathStrip({ nodes, onSelect, selectedId }: { nodes: GraphNode[]; onSelect: (id: string) => void; selectedId?: string | null }) {
  return (
    <div className="g2-path">
      <div className="row between wrap">
        <h4 className="g2-section-title">
          Route · {nodes.length} stops · {Math.max(0, nodes.length - 1)} hops
        </h4>
      </div>
      <ol className="g2-path-strip">
        {nodes.map((n, i) => (
          <li key={`${n.id}-${i}`} className="g2-path-step">
            {i > 0 && (
              <div className="g2-path-via" aria-hidden>
                <span className="g2-path-line" />
                <span className="g2-path-arrow">→</span>
                <span className="g2-path-line" />
              </div>
            )}
            <button
              type="button"
              className={`g2-path-card ${selectedId === n.id ? "sel" : ""} kind-${n.kind} ${n.kind === "line" ? "is-line" : ""}`}
              onClick={() => onSelect(n.id)}
            >
              <span className="g2-path-kind">{n.kind.replace(/_/g, " ")}</span>
              <span className="g2-path-tag">{n.label}</span>
              <span className="small muted">
                {n.kind === "line" ? [n.size, n.service].filter(Boolean).join(" · ") || "piping run" : n.type.replace(/_/g, " ")}
              </span>
            </button>
          </li>
        ))}
      </ol>
      <p className="small muted" style={{ marginTop: 10 }}>
        {nodes.map((n) => n.label).join(" → ")}
      </p>
    </div>
  );
}

/** Neighborhood: focus card + connection rows (readable, no clipped SVG labels). */
function ExploreMap({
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
  const others = nodes.filter((n) => n.id !== focus.id);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const rows = edges
    .map((e) => {
      const otherId = e.source === focus.id ? e.target : e.source;
      const other = byId.get(otherId);
      if (!other || other.id === focus.id) return null;
      return { other, e };
    })
    .filter(Boolean) as { other: GraphNode; e: GraphEdge }[];

  // unique by neighbor
  const seen = new Set<string>();
  const unique = rows.filter((r) => {
    if (seen.has(r.other.id)) return false;
    seen.add(r.other.id);
    return true;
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

      <div className={`g2-focus-card kind-${focus.kind}`}>
        <span className="g2-path-kind">{focus.kind.replace(/_/g, " ")}</span>
        <strong>{focus.label}</strong>
        <span className="small muted">{focus.type.replace(/_/g, " ")}</span>
      </div>

      <ul className="g2-conn-list">
        {unique.map(({ other, e }) => (
          <li key={other.id} className={selectedId === other.id ? "sel" : ""}>
            <button type="button" className="g2-conn-row" onClick={() => onSelect(other.id)}>
              <span className="g2-conn-via" title={e.line_id ?? e.kind}>
                {e.line_id || (other.kind === "line" ? other.label : e.kind === "pipe" ? "process" : e.kind)}
              </span>
              <span className="g2-conn-arrow">→</span>
              <span className="g2-dot" style={{ background: KIND_COLOR[other.kind] }} />
              <span className="g2-conn-to">
                <strong>{other.label}</strong>
                <span className="small muted"> · {other.kind === "line" ? [other.size, other.service].filter(Boolean).join(" ") || "line" : other.type.replace(/_/g, " ")}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {unique.length === 0 && <p className="muted small">No traversable neighbors recorded for this asset.</p>}
    </div>
  );
}

/**
 * System map as an HTML board: equipment row(s) + OPC section + explicit link list.
 * Avoids SVG overlap; each asset is a real card, links are a readable table.
 */
function SystemMap({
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
  const equip = nodes.filter((n) => n.kind === "equipment").sort((a, b) => a.label.localeCompare(b.label));
  const opcs = nodes.filter((n) => n.kind === "off_page").sort((a, b) => a.label.localeCompare(b.label));
  const byId = new Map(nodes.map((n) => [n.id, n]));

  const links = edges
    .map((e) => ({
      e,
      a: byId.get(e.source),
      b: byId.get(e.target),
    }))
    .filter((x) => x.a && x.b)
    .sort((x, y) => (x.e.line_id ?? "").localeCompare(y.e.line_id ?? "") || x.a!.label.localeCompare(y.a!.label));

  const card = (n: GraphNode) => (
    <button
      key={n.id}
      type="button"
      className={`g2-board-card kind-${n.kind} ${selectedId === n.id ? "sel" : ""} ${pathIds.has(n.id) ? "onpath" : ""}`}
      onClick={() => onSelect(n.id)}
    >
      <span className="g2-path-kind">{n.kind.replace(/_/g, " ")}</span>
      <strong>{n.label}</strong>
      <span className="small muted">{n.type.replace(/_/g, " ")}</span>
    </button>
  );

  return (
    <div className="g2-system">
      <h5 className="g2-h5">Equipment ({equip.length})</h5>
      <div className="g2-board">{equip.map(card)}</div>

      {opcs.length > 0 && (
        <>
          <h5 className="g2-h5">Off-page / connectors ({opcs.length})</h5>
          <div className="g2-board g2-board-opc">{opcs.map(card)}</div>
        </>
      )}

      <h5 className="g2-h5">Process links ({links.length})</h5>
      <table className="g2-link-table">
        <thead>
          <tr>
            <th>From</th>
            <th>Line</th>
            <th>To</th>
          </tr>
        </thead>
        <tbody>
          {links.map(({ e, a, b }) => (
            <tr
              key={e.id}
              className={pathIds.has(a!.id) && pathIds.has(b!.id) ? "onpath" : ""}
            >
              <td>
                <button type="button" className="linklike" onClick={() => onSelect(a!.id)}>
                  {a!.label}
                </button>
              </td>
              <td className="g2-line-cell">{e.line_id ?? "—"}</td>
              <td>
                <button type="button" className="linklike" onClick={() => onSelect(b!.id)}>
                  {b!.label}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {nodes.length === 0 && <p className="muted">No equipment in the graph yet.</p>}
    </div>
  );
}
