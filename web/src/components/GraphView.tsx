import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type GraphEdge, type GraphNode, type PlantGraph } from "../api";

const KIND_COLOR: Record<string, string> = {
  equipment: "var(--eq)",
  instrument: "var(--instr)",
  valve: "var(--valve)",
  piping_component: "var(--pc)",
  off_page: "var(--opc)",
  line: "#7a8490",
};

const KIND_ORDER = ["equipment", "off_page", "valve", "instrument", "line", "piping_component"] as const;

type LayoutMode = "sheet" | "flow" | "hub";
type DetailLevel = "overview" | "standard" | "all";

const DETAIL_MIN: Record<DetailLevel, number> = {
  overview: 70,
  standard: 40,
  all: 0,
};

/**
 * Plant topology viewer — 2026 UX: overview first, sheet-spatial layout,
 * progressive disclosure, focus+context, pan/zoom, path tracing.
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
  const [layoutMode, setLayoutMode] = useState<LayoutMode>("sheet");
  const [detail, setDetail] = useState<DetailLevel>("standard");
  const [kindsOn, setKindsOn] = useState<Record<string, boolean>>(() => Object.fromEntries(KIND_ORDER.map((k) => [k, true])));
  const [hideLines, setHideLines] = useState(true);
  const [focusMode, setFocusMode] = useState(true);
  const [pathIds, setPathIds] = useState<string[]>([]);
  const [pathLabels, setPathLabels] = useState<string[]>([]);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [tracing, setTracing] = useState(false);
  const [neighborIds, setNeighborIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    setErr(null);
    setPathIds([]);
    setPathLabels([]);
    api
      .graph(project, level)
      .then((graph) => {
        // back-compat if older graph JSON lacks new fields
        setG({
          ...graph,
          nodes: graph.nodes.map((n) => ({
            ...n,
            label: n.label ?? n.tag ?? n.id,
            degree: n.degree ?? 0,
            importance: n.importance ?? 50,
            x: n.x ?? null,
            y: n.y ?? null,
          })),
          edges: graph.edges.map((e) => ({
            ...e,
            traversable: e.traversable ?? e.kind !== "contains",
          })),
        });
      })
      .catch((e) => {
        setG(null);
        setErr(e.message);
      });
  }, [project, level]);

  // focus+context neighborhood when selection changes
  useEffect(() => {
    if (!selectedId || !g || !focusMode) {
      setNeighborIds(new Set());
      return;
    }
    api
      .graphNeighbors(project, selectedId, 1, level)
      .then((r) => setNeighborIds(new Set(r.nodes.map((n) => n.id))))
      .catch(() => setNeighborIds(new Set([selectedId])));
  }, [selectedId, project, level, g, focusMode]);

  const display = useMemo(() => {
    if (!g) return { nodes: [] as GraphNode[], edges: [] as GraphEdge[] };
    const minImp = DETAIL_MIN[detail];
    let nodes = g.nodes.filter((n) => {
      if (!(kindsOn[n.kind] ?? true)) return false;
      if (hideLines && n.kind === "line") return false;
      if (n.importance < minImp && !(n.tag && detail !== "overview")) return false;
      if (detail === "overview" && !n.tag && n.kind !== "equipment" && n.kind !== "off_page") return false;
      return true;
    });
    // always keep selection + path + search hits visible
    const keep = new Set<string>([...pathIds, ...(selectedId ? [selectedId] : [])]);
    if (q.trim()) {
      const qq = q.toLowerCase();
      for (const n of g.nodes) {
        if (`${n.label} ${n.tag ?? ""} ${n.id} ${n.type}`.toLowerCase().includes(qq)) keep.add(n.id);
      }
    }
    for (const id of keep) {
      const n = g.nodes.find((x) => x.id === id);
      if (n && !nodes.some((x) => x.id === id) && (kindsOn[n.kind] ?? true) && !(hideLines && n.kind === "line" && !pathIds.includes(id) && id !== selectedId)) {
        nodes.push(n);
      }
    }

    const idSet = new Set(nodes.map((n) => n.id));
    let edges = g.edges.filter((e) => e.traversable !== false && idSet.has(e.source) && idSet.has(e.target));

    // when line hubs are hidden, bridge A–line–B into A–B for readability —
    // but keep real edges that touch a path (so path highlight stays continuous)
    if (hideLines) {
      const lineIds = new Set(g.nodes.filter((n) => n.kind === "line").map((n) => n.id));
      const onPath = new Set(pathIds);
      const adj = new Map<string, { other: string; e: GraphEdge }[]>();
      for (const e of g.edges) {
        if (e.traversable === false) continue;
        const aLine = lineIds.has(e.source);
        const bLine = lineIds.has(e.target);
        if (aLine === bLine) continue;
        const line = aLine ? e.source : e.target;
        const other = aLine ? e.target : e.source;
        if (!adj.has(line)) adj.set(line, []);
        adj.get(line)!.push({ other, e });
      }
      const bridged: GraphEdge[] = [];
      for (const [line, ports] of adj) {
        for (let i = 0; i < ports.length; i++) {
          for (let j = i + 1; j < ports.length; j++) {
            const a = ports[i].other;
            const b = ports[j].other;
            if (!idSet.has(a) || !idSet.has(b)) continue;
            bridged.push({
              id: `bridge.${line}.${a}.${b}`,
              source: a,
              target: b,
              kind: "pipe",
              line_id: ports[i].e.line_id ?? ports[j].e.line_id,
              confidence: Math.min(ports[i].e.confidence, ports[j].e.confidence),
              traversable: true,
            });
          }
        }
      }
      edges = [
        ...edges.filter((e) => {
          const touchesPath = onPath.has(e.source) && onPath.has(e.target);
          if (touchesPath) return true;
          return !lineIds.has(e.source) && !lineIds.has(e.target);
        }),
        ...bridged,
      ];
    }

    if (q.trim()) {
      const qq = q.toLowerCase();
      nodes = nodes.filter(
        (n) => keep.has(n.id) || `${n.label} ${n.tag ?? ""} ${n.id} ${n.type}`.toLowerCase().includes(qq) || pathIds.includes(n.id),
      );
      const vis = new Set(nodes.map((n) => n.id));
      edges = edges.filter((e) => vis.has(e.source) && vis.has(e.target));
    }

    return { nodes, edges };
  }, [g, kindsOn, hideLines, detail, q, pathIds, selectedId]);

  const selected = g?.nodes.find((n) => n.id === selectedId) ?? null;

  const trace = async () => {
    if (!from.trim() || !to.trim()) return;
    setTracing(true);
    setErr(null);
    try {
      const r = await api.graphPath(project, from.trim(), to.trim(), level);
      if (!r.path) {
        setPathIds([]);
        setPathLabels([]);
        setErr(`No path between ${from} and ${to}`);
      } else {
        setPathIds(r.path);
        setPathLabels(r.labels);
        onSelectId?.(r.from);
        setErr(null);
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setTracing(false);
    }
  };

  const clearPath = () => {
    setPathIds([]);
    setPathLabels([]);
  };

  if (err && !g) return <p className="muted">{err}</p>;
  if (!g) return <p className="muted">Loading graph…</p>;

  return (
    <div className="graphview">
      <div className="graph-toolbar">
        <div className="toolbar row wrap">
          <label className="graph-field">
            <span className="small muted">View</span>
            <select value={level} onChange={(e) => setLevel(e.target.value as typeof level)}>
              <option value="process">Process</option>
              <option value="complete">Complete (+ signals)</option>
              <option value="conceptual">Conceptual</option>
            </select>
          </label>
          <label className="graph-field">
            <span className="small muted">Layout</span>
            <select value={layoutMode} onChange={(e) => setLayoutMode(e.target.value as LayoutMode)}>
              <option value="sheet">Sheet map</option>
              <option value="flow">Process flow</option>
              <option value="hub">Hub (by kind)</option>
            </select>
          </label>
          <label className="graph-field">
            <span className="small muted">Detail</span>
            <select value={detail} onChange={(e) => setDetail(e.target.value as DetailLevel)}>
              <option value="overview">Overview</option>
              <option value="standard">Standard</option>
              <option value="all">All nodes</option>
            </select>
          </label>
          <input className="search" placeholder="Find tag or type…" value={q} onChange={(e) => setQ(e.target.value)} />
          <span className="small muted graph-stats">
            showing {display.nodes.length}/{g.stats.nodes} · {display.edges.length} links
            {g.stats.traversable_edges != null ? ` · ${g.stats.traversable_edges} traversable` : ""}
          </span>
          <a className="small" href={api.fileUrl(project, "graph/plant.graphml")} download>
            GraphML
          </a>
        </div>

        <div className="toolbar row wrap">
          {KIND_ORDER.filter((k) => level === "complete" || k !== "instrument" || (g.stats.by_kind[k] ?? 0) > 0).map((k) => (
            <label key={k} className={`chip cat-${k === "line" ? "piping_component" : k}`}>
              <input
                type="checkbox"
                checked={kindsOn[k] ?? true}
                onChange={(e) => setKindsOn({ ...kindsOn, [k]: e.target.checked })}
              />
              {k.replace(/_/g, " ")}
              <span className="small muted">({g.stats.by_kind[k] ?? 0})</span>
            </label>
          ))}
          <label className="chip">
            <input type="checkbox" checked={hideLines} onChange={(e) => setHideLines(e.target.checked)} />
            Collapse line hubs
          </label>
          <label className="chip">
            <input type="checkbox" checked={focusMode} onChange={(e) => setFocusMode(e.target.checked)} />
            Focus neighborhood
          </label>
        </div>

        <div className="toolbar row wrap graph-trace-bar">
          <input className="search" placeholder="From tag…" value={from} onChange={(e) => setFrom(e.target.value)} list="graph-tags" />
          <span className="muted">→</span>
          <input className="search" placeholder="To tag…" value={to} onChange={(e) => setTo(e.target.value)} list="graph-tags" />
          <datalist id="graph-tags">
            {g.nodes
              .filter((n) => n.tag)
              .slice(0, 400)
              .map((n) => (
                <option key={n.id} value={n.tag!} />
              ))}
          </datalist>
          <button className="primary" onClick={() => void trace()} disabled={tracing || !from.trim() || !to.trim()}>
            {tracing ? "Tracing…" : "Trace path"}
          </button>
          {pathIds.length > 0 && (
            <button type="button" onClick={clearPath}>
              Clear path
            </button>
          )}
          {pathLabels.length > 0 && (
            <div className="path-crumbs" title={pathLabels.join(" → ")}>
              <span className="small muted">{pathLabels.length - 1} hops:</span>
              {pathLabels.map((lab, i) => (
                <button
                  key={`${lab}-${i}`}
                  type="button"
                  className="path-crumb"
                  onClick={() => onSelectId?.(pathIds[i])}
                >
                  {lab}
                  {i < pathLabels.length - 1 ? <span className="muted"> → </span> : null}
                </button>
              ))}
            </div>
          )}
        </div>
        {err && <p className="bad small">{err}</p>}
      </div>

      <div className="graph-layout">
        <GraphCanvas
          nodes={display.nodes}
          edges={display.edges}
          allNodes={g.nodes}
          layoutMode={layoutMode}
          selectedId={selectedId}
          pathIds={new Set(pathIds)}
          neighborIds={neighborIds}
          focusMode={focusMode}
          onSelect={(id) => onSelectId?.(id)}
        />
        <aside className="inspector graph-inspector">
          {selected ? (
            <NodeInspector
              node={selected}
              graph={g}
              onNeighbor={(id) => onSelectId?.(id)}
              onTraceFrom={() => setFrom(selected.tag ?? selected.id)}
              onTraceTo={() => setTo(selected.tag ?? selected.id)}
            />
          ) : (
            <>
              <h4>Explore the plant</h4>
              <p className="small muted">
                Sheet map places nodes where they sit on the P&amp;ID. Start with Overview or Standard detail, select equipment, then expand. Trace a path to isolate a route.
              </p>
              <h5>Top equipment</h5>
              <ul className="nodelist">
                {g.nodes
                  .filter((n) => n.kind === "equipment")
                  .sort((a, b) => b.importance - a.importance)
                  .slice(0, 12)
                  .map((n) => (
                    <li key={n.id} onClick={() => onSelectId?.(n.id)}>
                      <strong style={{ color: KIND_COLOR[n.kind] }}>{n.label}</strong>
                      <span className="small muted"> {n.type}</span>
                    </li>
                  ))}
              </ul>
            </>
          )}
        </aside>
      </div>
    </div>
  );
}

function NodeInspector({
  node,
  graph,
  onNeighbor,
  onTraceFrom,
  onTraceTo,
}: {
  node: GraphNode;
  graph: PlantGraph;
  onNeighbor: (id: string) => void;
  onTraceFrom: () => void;
  onTraceTo: () => void;
}) {
  const nbr = useMemo(() => {
    const ids = new Set<string>();
    for (const e of graph.edges) {
      if (e.traversable === false) continue;
      if (e.source === node.id) ids.add(e.target);
      if (e.target === node.id) ids.add(e.source);
    }
    return graph.nodes.filter((n) => ids.has(n.id)).sort((a, b) => b.importance - a.importance);
  }, [graph, node.id]);

  return (
    <>
      <h4 style={{ color: KIND_COLOR[node.kind] }}>{node.label}</h4>
      <dl>
        {(
          [
            ["kind", node.kind],
            ["type", node.type],
            ["DEXPI", node.dexpi_class],
            ["service", node.service],
            ["size", node.size],
            ["degree", node.degree],
            ["importance", node.importance.toFixed(0)],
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
      <div className="row wrap" style={{ marginTop: 8 }}>
        <button type="button" onClick={onTraceFrom}>
          Path from
        </button>
        <button type="button" onClick={onTraceTo}>
          Path to
        </button>
      </div>
      <h5>Neighbors ({nbr.length})</h5>
      <ul className="nodelist">
        {nbr.slice(0, 30).map((n) => (
          <li key={n.id} onClick={() => onNeighbor(n.id)}>
            <strong style={{ color: KIND_COLOR[n.kind] }}>{n.label}</strong>
            <span className="small muted"> {n.kind}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

function GraphCanvas({
  nodes,
  edges,
  allNodes,
  layoutMode,
  selectedId,
  pathIds,
  neighborIds,
  focusMode,
  onSelect,
}: {
  nodes: GraphNode[];
  edges: GraphEdge[];
  allNodes: GraphNode[];
  layoutMode: LayoutMode;
  selectedId?: string | null;
  pathIds: Set<string>;
  neighborIds: Set<string>;
  focusMode: boolean;
  onSelect: (id: string) => void;
}) {
  const W = 1000;
  const H = 720;
  const layout = useMemo(() => computeLayout(nodes, allNodes, layoutMode, W, H), [nodes, allNodes, layoutMode]);
  const wrap = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; px: number; py: number } | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const zoomRef = useRef(zoom);
  const panRef = useRef(pan);
  zoomRef.current = zoom;
  panRef.current = pan;

  const fitToNodes = useCallback((opts?: { pathOnly?: boolean }) => {
    const el = wrap.current;
    if (!el || nodes.length === 0) {
      setZoom(1);
      setPan({ x: 0, y: 0 });
      return;
    }
    // Fit the working plant cluster, not title-block OPCs that stretch the bbox.
    let focus = opts?.pathOnly && pathIds.size
      ? nodes.filter((n) => pathIds.has(n.id))
      : nodes.filter((n) => n.kind !== "off_page" || n.importance >= 90);
    if (focus.length < 3) focus = nodes;
    const pts = focus.map((n) => layout.get(n.id)).filter(Boolean) as { x: number; y: number }[];
    if (!pts.length) return;
    // trim outliers beyond 1.5× IQR on each axis
    const xs = pts.map((p) => p.x).sort((a, b) => a - b);
    const ys = pts.map((p) => p.y).sort((a, b) => a - b);
    const q = (arr: number[], t: number) => arr[Math.min(arr.length - 1, Math.max(0, Math.floor(t * (arr.length - 1))))];
    const x0 = q(xs, 0.08), x1 = q(xs, 0.92), y0 = q(ys, 0.08), y1 = q(ys, 0.92);
    const minX = x0, maxX = x1, minY = y0, maxY = y1;
    const bw = Math.max(80, maxX - minX);
    const bh = Math.max(80, maxY - minY);
    const pad = 64;
    const z = Math.min(2.4, Math.max(0.5, Math.min((el.clientWidth - pad * 2) / bw, (el.clientHeight - pad * 2) / bh)));
    setZoom(z);
    setPan({
      x: el.clientWidth / 2 - ((minX + maxX) / 2) * z,
      y: el.clientHeight / 2 - ((minY + maxY) / 2) * z,
    });
  }, [nodes, layout, pathIds]);

  useEffect(() => {
    fitToNodes();
  }, [layoutMode, fitToNodes]);

  useEffect(() => {
    if (pathIds.size > 1) fitToNodes({ pathOnly: true });
  }, [pathIds, fitToNodes]);

  // non-passive wheel so we can prevent page scroll
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const rect = el.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const z = zoomRef.current;
      const p = panRef.current;
      const factor = e.deltaY > 0 ? 0.9 : 1.1;
      const next = Math.min(4, Math.max(0.35, z * factor));
      const wx = (mx - p.x) / z;
      const wy = (my - p.y) / z;
      setZoom(next);
      setPan({ x: mx - wx * next, y: my - wy * next });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // center on selection
  useEffect(() => {
    if (!selectedId) return;
    const p = layout.get(selectedId);
    if (!p || !wrap.current) return;
    const el = wrap.current;
    const z = zoomRef.current;
    const pan0 = panRef.current;
    const cx = p.x * z + pan0.x;
    const cy = p.y * z + pan0.y;
    if (cx < 40 || cy < 40 || cx > el.clientWidth - 40 || cy > el.clientHeight - 40) {
      setPan({
        x: el.clientWidth / 2 - p.x * z,
        y: el.clientHeight / 2 - p.y * z,
      });
    }
  }, [selectedId, layout]);

  const dimmed = (id: string) => {
    if (pathIds.size > 0) return !pathIds.has(id);
    if (focusMode && selectedId && neighborIds.size > 0) return !neighborIds.has(id);
    return false;
  };

  return (
    <div className="graph-canvas-wrap">
      <div className="graph-canvas-tools row">
        <button type="button" onClick={() => setZoom((z) => Math.min(4, z * 1.2))}>
          +
        </button>
        <button type="button" onClick={() => setZoom((z) => Math.max(0.35, z / 1.2))}>
          −
        </button>
        <button type="button" onClick={() => fitToNodes()}>
          Fit
        </button>
        <span className="small muted">{Math.round(zoom * 100)}%</span>
        <span className="small muted">Scroll zoom · drag pan · click select</span>
      </div>
      <div
        className="graph-canvas-scroll"
        ref={wrap}
        onPointerDown={(e) => {
          if ((e.target as Element).closest(".gnode")) return;
          drag.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (!drag.current) return;
          setPan({
            x: drag.current.px + (e.clientX - drag.current.x),
            y: drag.current.py + (e.clientY - drag.current.y),
          });
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
      >
        <svg
          className="graph-canvas"
          width={W}
          height={H}
          viewBox={`0 0 ${W} ${H}`}
          style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`, transformOrigin: "0 0" }}
          role="img"
          aria-label="Plant connectivity graph"
        >
          {/* base edges first, path edges on top */}
          {edges
            .slice()
            .sort((a, b) => Number(pathIds.has(a.source) && pathIds.has(a.target)) - Number(pathIds.has(b.source) && pathIds.has(b.target)))
            .map((e) => {
              const a = layout.get(e.source);
              const b = layout.get(e.target);
              if (!a || !b) return null;
              const onPath = pathIds.has(e.source) && pathIds.has(e.target);
              const faded = !onPath && (dimmed(e.source) || dimmed(e.target));
              const signal = e.kind === "signal" || e.kind === "measures" || e.kind === "actuates";
              return (
                <line
                  key={e.id}
                  x1={a.x}
                  y1={a.y}
                  x2={b.x}
                  y2={b.y}
                  className={`edge ${onPath ? "onpath" : ""} ${faded ? "faded" : ""} ${signal ? "signal" : ""}`}
                />
              );
            })}
          {nodes.map((n) => {
            const p = layout.get(n.id)!;
            const onPath = pathIds.has(n.id);
            const sel = selectedId === n.id;
            const faded = dimmed(n.id) && !sel && !onPath;
            const r = sel || onPath ? 10 : Math.max(4, Math.min(8, 4 + Math.sqrt(n.degree || 1)));
            const showLabel = sel || onPath || hover === n.id || n.importance >= 70 || (n.tag && nodes.length < 80);
            return (
              <g
                key={n.id}
                className={`gnode ${sel ? "sel" : ""} ${onPath ? "onpath" : ""} ${faded ? "faded" : ""}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect(n.id);
                }}
                onPointerEnter={() => setHover(n.id)}
                onPointerLeave={() => setHover((h) => (h === n.id ? null : h))}
              >
                {n.kind === "equipment" ? (
                  <rect x={p.x - r} y={p.y - r * 0.75} width={r * 2} height={r * 1.5} rx={2} style={{ fill: KIND_COLOR[n.kind] }} />
                ) : n.kind === "off_page" ? (
                  <polygon
                    points={`${p.x},${p.y - r} ${p.x + r},${p.y} ${p.x},${p.y + r} ${p.x - r},${p.y}`}
                    style={{ fill: KIND_COLOR[n.kind] }}
                  />
                ) : n.kind === "valve" ? (
                  <polygon
                    points={`${p.x - r},${p.y - r} ${p.x + r},${p.y} ${p.x - r},${p.y + r}`}
                    style={{ fill: KIND_COLOR[n.kind] }}
                  />
                ) : (
                  <circle cx={p.x} cy={p.y} r={r} style={{ fill: onPath ? "#c45c26" : KIND_COLOR[n.kind] ?? "var(--muted)" }} />
                )}
                {showLabel && (
                  <text x={p.x + r + 5} y={p.y - (onPath ? 6 : 0)} className="glabel">
                    {n.label.slice(0, 20)}
                  </text>
                )}
                <title>{`${n.label} · ${n.type} · ${n.kind} · deg ${n.degree}`}</title>
              </g>
            );
          })}
        </svg>
      </div>
      <Minimap nodes={nodes} layout={layout} W={W} H={H} selectedId={selectedId} pathIds={pathIds} zoom={zoom} pan={pan} viewW={wrap.current?.clientWidth ?? 800} viewH={wrap.current?.clientHeight ?? 640} />
    </div>
  );
}

function Minimap({
  nodes,
  layout,
  W,
  H,
  selectedId,
  pathIds,
  zoom,
  pan,
  viewW,
  viewH,
}: {
  nodes: GraphNode[];
  layout: Map<string, { x: number; y: number }>;
  W: number;
  H: number;
  selectedId?: string | null;
  pathIds: Set<string>;
  zoom: number;
  pan: { x: number; y: number };
  viewW: number;
  viewH: number;
}) {
  const vx = -pan.x / zoom;
  const vy = -pan.y / zoom;
  const vw = viewW / zoom;
  const vh = viewH / zoom;
  return (
    <svg className="graph-minimap" viewBox={`0 0 ${W} ${H}`} aria-hidden>
      {nodes.map((n) => {
        const p = layout.get(n.id);
        if (!p) return null;
        return (
          <circle
            key={n.id}
            cx={p.x}
            cy={p.y}
            r={pathIds.has(n.id) || selectedId === n.id ? 8 : 4}
            fill={pathIds.has(n.id) ? "#c45c26" : KIND_COLOR[n.kind] ?? "#999"}
            opacity={0.9}
          />
        );
      })}
      <rect className="mm-view" x={vx} y={vy} width={vw} height={vh} />
    </svg>
  );
}

function computeLayout(
  nodes: GraphNode[],
  allNodes: GraphNode[],
  mode: LayoutMode,
  W: number,
  H: number,
): Map<string, { x: number; y: number }> {
  const pad = 48;
  const out = new Map<string, { x: number; y: number }>();

  if (mode === "sheet") {
    const withPos = nodes.filter((n) => n.x != null && n.y != null);
    const without = nodes.filter((n) => n.x == null || n.y == null);
    for (const n of withPos) {
      out.set(n.id, {
        x: pad + (n.x as number) * (W - pad * 2),
        y: pad + (n.y as number) * (H - pad * 2),
      });
    }
    without.forEach((n, i) => {
      out.set(n.id, {
        x: pad + ((i % 8) / 7) * (W - pad * 2),
        y: H - pad - Math.floor(i / 8) * 28,
      });
    });
    return jitter(out, 6);
  }

  if (mode === "flow") {
    // left→right by mean x; vertical by y or kind band
    const ranked = [...nodes].sort((a, b) => (a.x ?? 0.5) - (b.x ?? 0.5) || b.importance - a.importance);
    const cols = Math.max(4, Math.ceil(Math.sqrt(ranked.length * 1.4)));
    ranked.forEach((n, i) => {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const rows = Math.ceil(ranked.length / cols);
      out.set(n.id, {
        x: pad + (col / Math.max(cols - 1, 1)) * (W - pad * 2),
        y: pad + (row / Math.max(rows - 1, 1)) * (H - pad * 2),
      });
    });
    // pull toward sheet y if known
    for (const n of nodes) {
      if (n.y == null) continue;
      const p = out.get(n.id)!;
      out.set(n.id, { x: p.x, y: p.y * 0.35 + (pad + n.y * (H - pad * 2)) * 0.65 });
    }
    return out;
  }

  // hub: rings by kind (improved spacing vs old polar)
  const rings = KIND_ORDER;
  const by: Record<string, GraphNode[]> = {};
  for (const n of nodes) {
    const k = rings.includes(n.kind as (typeof rings)[number]) ? n.kind : "line";
    (by[k] ??= []).push(n);
  }
  const cx = W / 2;
  const cy = H / 2;
  rings.forEach((kind, ri) => {
    const list = (by[kind] ?? []).sort((a, b) => b.importance - a.importance);
    const r = 50 + ri * (Math.min(W, H) * 0.07);
    list.forEach((n, i) => {
      const ang = (i / Math.max(list.length, 1)) * Math.PI * 2 - Math.PI / 2 + ri * 0.08;
      out.set(n.id, { x: cx + Math.cos(ang) * r, y: cy + Math.sin(ang) * r * 0.78 });
    });
  });
  void allNodes;
  return out;
}

/** Tiny deterministic jitter to reduce exact overlaps. */
function jitter(m: Map<string, { x: number; y: number }>, amp: number) {
  const out = new Map<string, { x: number; y: number }>();
  let i = 0;
  for (const [id, p] of m) {
    const a = ((i * 47) % 360) * (Math.PI / 180);
    out.set(id, { x: p.x + Math.cos(a) * amp, y: p.y + Math.sin(a) * amp });
    i++;
  }
  return out;
}
