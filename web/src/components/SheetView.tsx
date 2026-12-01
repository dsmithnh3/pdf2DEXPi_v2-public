import { useEffect, useMemo, useRef, useState } from "react";
import { api, type DrawingModel, type VisualPackage } from "../api";
import type { Item } from "../../../server/types";

const CATS = [
  ["equipment", "Equipment"],
  ["instrument", "Instruments"],
  ["valve", "Valves"],
  ["piping_component", "Piping components"],
  ["off_page", "Off-page"],
] as const;

/**
 * Default dual-layer view: exact PDF/SVG sheet underlay + selectable model hotspots.
 * Prefer page-N.sheet.svg when present; fall back to raster preview.
 */
export default function SheetView({
  project,
  model,
  selectedId,
  onSelectId,
}: {
  project: string;
  model: DrawingModel;
  selectedId?: string | null;
  onSelectId?: (id: string | null) => void;
}) {
  const [page, setPage] = useState(1);
  const [on, setOn] = useState<Record<string, boolean>>(Object.fromEntries(CATS.map(([c]) => [c, true])));
  const [q, setQ] = useState("");
  const [sel, setSel] = useState<Item | null>(null);
  const [zoom, setZoom] = useState(1);
  const [visual, setVisual] = useState<VisualPackage | null>(null);
  const [showHotspots, setShowHotspots] = useState(true);
  const scroller = useRef<HTMLDivElement>(null);
  const keepCenter = useRef<{ fx: number; fy: number } | null>(null);
  const p = model.pages.find((x) => x.n === page) ?? model.pages[0];
  const [W, H] = p.px;

  useEffect(() => {
    api.visual(project).then(setVisual).catch(() => setVisual(null));
  }, [project]);

  useEffect(() => {
    if (!selectedId) return;
    const it = model.items.find((i) => i.id === selectedId);
    if (!it) return;
    setSel(it);
    setPage(it.page);
    const el = scroller.current;
    if (!el) return;
    const [W0, H0] = (model.pages.find((x) => x.n === it.page) ?? model.pages[0]).px;
    const cx = (it.bbox[0] + it.bbox[2]) / 2 / W0;
    const cy = (it.bbox[1] + it.bbox[3]) / 2 / H0;
    requestAnimationFrame(() => {
      el.scrollLeft = cx * el.scrollWidth - el.clientWidth / 2;
      el.scrollTop = cy * el.scrollHeight - el.clientHeight / 2;
    });
  }, [selectedId, model]);

  const sheetMeta = visual?.pages.find((x) => x.n === p.n);
  const underlay = sheetMeta?.sheet_svg
    ? api.fileUrl(project, sheetMeta.sheet_svg)
    : api.fileUrl(project, `pages/page-${p.n}.preview.jpg`);
  const underlayIsSvg = Boolean(sheetMeta?.sheet_svg);

  const items = useMemo(
    () =>
      model.items.filter(
        (i) => i.page === p.n && on[i.category] && (!q || `${i.tag ?? ""} ${i.type} ${i.description ?? ""} ${i.id}`.toLowerCase().includes(q.toLowerCase())),
      ),
    [model, p.n, on, q],
  );
  const lineOf = (id: string) => model.lines.find((l) => l.components.includes(id));

  const pick = (i: Item) => {
    setSel(i);
    onSelectId?.(i.id);
  };

  const zoomBy = (factor: number) => {
    const el = scroller.current;
    if (el && el.scrollWidth > el.clientWidth) {
      keepCenter.current = {
        fx: (el.scrollLeft + el.clientWidth / 2) / el.scrollWidth,
        fy: (el.scrollTop + el.clientHeight / 2) / el.scrollHeight,
      };
    } else if (el) {
      keepCenter.current = { fx: 0.5, fy: 0.5 };
    }
    setZoom((z) => Math.min(6, Math.max(1, z * factor)));
  };

  useEffect(() => {
    const el = scroller.current;
    const c = keepCenter.current;
    if (!el || !c) return;
    keepCenter.current = null;
    requestAnimationFrame(() => {
      el.scrollLeft = c.fx * el.scrollWidth - el.clientWidth / 2;
      el.scrollTop = c.fy * el.scrollHeight - el.clientHeight / 2;
    });
  }, [zoom]);

  // auto-select exact tag match or a single filter hit
  useEffect(() => {
    if (!q.trim()) return;
    const exact = items.find((i) => (i.tag ?? "").toLowerCase() === q.trim().toLowerCase()) ?? (items.length === 1 ? items[0] : null);
    if (!exact || !scroller.current) return;
    pick(exact);
    const el = scroller.current;
    const cx = (exact.bbox[0] + exact.bbox[2]) / 2 / W;
    const cy = (exact.bbox[1] + exact.bbox[3]) / 2 / H;
    requestAnimationFrame(() => {
      el.scrollLeft = cx * el.scrollWidth - el.clientWidth / 2;
      el.scrollTop = cy * el.scrollHeight - el.clientHeight / 2;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, items]);

  return (
    <div className="drawing">
      <div className="toolbar row wrap">
        <span className="pill-mode" title="Exact PDF appearance with model hotspots">
          Sheet
        </span>
        {model.pages.length > 1 && (
          <select value={page} onChange={(e) => setPage(Number(e.target.value))}>
            {model.pages.map((x) => (
              <option key={x.n} value={x.n}>
                Page {x.n}
              </option>
            ))}
          </select>
        )}
        {CATS.map(([c, label]) => (
          <label key={c} className={`chip cat-${c}`}>
            <input type="checkbox" checked={on[c]} onChange={(e) => setOn({ ...on, [c]: e.target.checked })} />
            {label} ({model.items.filter((i) => i.category === c && i.page === p.n).length})
          </label>
        ))}
        <label className="chip">
          <input type="checkbox" checked={showHotspots} onChange={(e) => setShowHotspots(e.target.checked)} />
          Hotspots
        </label>
        <input className="search" placeholder="Search tag…" value={q} onChange={(e) => setQ(e.target.value)} />
        <span className="row">
          <button onClick={() => zoomBy(1 / 1.5)}>−</button>
          <span className="small muted">{Math.round(zoom * 100)}%</span>
          <button onClick={() => zoomBy(1.5)}>+</button>
        </span>
        <span className="small muted">{underlayIsSvg ? "SVG underlay (exact)" : "Raster preview"}</span>
      </div>
      <div className="drawing-body">
        <div className="canvas-scroll" ref={scroller}>
          <div className="canvas" style={{ width: `${zoom * 100}%`, aspectRatio: `${W} / ${H}` }}>
            <img src={underlay} alt={`page ${p.n}${underlayIsSvg ? " (exact SVG)" : ""}`} />
            {showHotspots && (
              <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
                {items.map((i) => (
                  <g key={i.id} className={`box cat-${i.category} ${sel?.id === i.id ? "sel" : ""} ${i.confidence < 0.7 ? "low" : ""}`} onClick={() => pick(i)}>
                    <rect x={i.bbox[0]} y={i.bbox[1]} width={Math.max(8, i.bbox[2] - i.bbox[0])} height={Math.max(8, i.bbox[3] - i.bbox[1])} />
                    <title>{`${i.tag ?? "(no tag)"} · ${i.type} · ${i.confidence}`}</title>
                  </g>
                ))}
              </svg>
            )}
          </div>
        </div>
        <aside className="inspector">
          {sel ? (
            <>
              <h4>{sel.tag ?? <span className="muted">(no tag)</span>}</h4>
              <dl>
                {(
                  [
                    ["id", sel.id],
                    ["category", sel.category],
                    ["type", sel.type],
                    ["DEXPI class", sel.dexpi_class],
                    ["description", sel.description],
                    ["service", sel.service],
                    ["size", sel.size],
                    ["line", lineOf(sel.id)?.line_id ?? lineOf(sel.id)?.id ?? sel.line_ref],
                    ["actuator", sel.actuator],
                    ["loop", sel.loop],
                    ["color", sel.color],
                    ["confidence", sel.confidence],
                    ["seen in", sel.sources.join(", ")],
                    ["note", sel.note],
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
            </>
          ) : (
            <p className="muted small">Click a hotspot on the exact sheet. Dashed boxes have confidence below 0.7.</p>
          )}
        </aside>
      </div>
    </div>
  );
}
