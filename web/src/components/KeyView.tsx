import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type AnswerKey, type Score } from "../api";
import type { KeyItem, KeyLink, KeyStatus } from "../../../server/pipeline/answerkey";
import type { BBox, Category } from "../../../server/types";

const CATS: [Category, string][] = [
  ["equipment", "Equipment"],
  ["instrument", "Instruments"],
  ["valve", "Valves"],
  ["piping_component", "Piping components"],
  ["off_page", "Off-page"],
];
const STATUS: Record<KeyStatus, string> = {
  unchecked: "Not reviewed yet",
  ok: "Correct",
  fixed: "Corrected",
  added: "Added (was missing)",
  rejected: "Not on the drawing",
};
type Filter = "all" | "open" | "done" | "rejected";

/**
 * Answer-key review: every item of the draft key on the drawing; mark it right (K), not on the
 * drawing (X), correct its fields, add what is missing by dragging a box, and check the links.
 */
export default function KeyView({ project }: { project: string }) {
  const [key, setKey] = useState<AnswerKey | null | undefined>(undefined);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState<"saved" | "saving" | "dirty">("saved");
  const [page, setPage] = useState(1);
  const [on, setOn] = useState<Record<string, boolean>>(Object.fromEntries(CATS.map(([c]) => [c, true])));
  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");
  const [sel, setSel] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1.5);
  const [mode, setMode] = useState<"select" | "add" | "link">("select");
  const [linkKind, setLinkKind] = useState<KeyLink["kind"]>("measures");
  const [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [score, setScore] = useState<Score | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const keepCenter = useRef<{ fx: number; fy: number } | null>(null);

  useEffect(() => {
    api.key(project).then(setKey).catch((e) => setErr(e.message));
  }, [project]);

  // autosave shortly after every change
  const update = useCallback((fn: (k: AnswerKey) => AnswerKey) => {
    setKey((k) => {
      if (!k) return k;
      const next = fn(k);
      setSaved("dirty");
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        setSaved("saving");
        api.saveKey(next).then(() => setSaved("saved")).catch((e) => setErr(e.message));
      }, 700);
      return next;
    });
  }, []);

  const p = key?.pages.find((x) => x.n === page) ?? key?.pages[0];
  const [W, H] = p?.px ?? [1, 1];
  const item = key?.items.find((i) => i.key === sel) ?? null;
  const done = (s: KeyStatus) => s !== "unchecked";

  const visible = useMemo(() => {
    if (!key || !p) return [];
    return key.items.filter(
      (i) =>
        i.page === p.n &&
        on[i.category] &&
        (filter === "all" || (filter === "open" && i.status === "unchecked") || (filter === "done" && done(i.status) && i.status !== "rejected") || (filter === "rejected" && i.status === "rejected")) &&
        (!q || `${i.tag ?? ""} ${i.type} ${i.key}`.toLowerCase().includes(q.toLowerCase())),
    );
  }, [key, p, on, filter, q]);

  // reading order: rows of the sheet, left to right
  const order = useMemo(() => (key ? [...key.items].sort((a, b) => a.page - b.page || Math.floor(a.bbox[1] / 250) - Math.floor(b.bbox[1] / 250) || a.bbox[0] - b.bbox[0]) : []), [key]);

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
    setZoom((z) => Math.min(8, Math.max(1, z * factor)));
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

  const focus = useCallback(
    (k: KeyItem) => {
      setSel(k.key);
      setPage(k.page);
      const el = scroller.current;
      if (!el) return;
      requestAnimationFrame(() => {
        const cw = el.scrollWidth, ch = el.scrollHeight;
        el.scrollTo({ left: ((k.bbox[0] + k.bbox[2]) / 2 / W) * cw - el.clientWidth / 2, top: ((k.bbox[1] + k.bbox[3]) / 2 / H) * ch - el.clientHeight / 2, behavior: "smooth" });
      });
    },
    [W, H],
  );
  const nextOpen = useCallback(() => {
    if (!key) return;
    const start = sel ? order.findIndex((i) => i.key === sel) : -1;
    const rest = [...order.slice(start + 1), ...order.slice(0, start + 1)];
    const n = rest.find((i) => i.status === "unchecked" && on[i.category]);
    if (n) focus(n);
  }, [key, order, sel, on, focus]);

  const setItem = (k: string, patch: Partial<KeyItem>) => update((x) => ({ ...x, items: x.items.map((i) => (i.key === k ? { ...i, ...patch } : i)) }));
  const edit = (patch: Partial<KeyItem>) => item && setItem(item.key, { ...patch, status: item.status === "added" ? "added" : "fixed" });
  const mark = (status: KeyStatus, advance = true) => {
    if (!item) return;
    setItem(item.key, { status: status === "ok" && item.status === "added" ? "added" : status });
    if (advance) nextOpen();
  };
  const setLink = (id: string, status: KeyStatus) => update((x) => ({ ...x, links: x.links.map((l) => (l.id === id ? { ...l, status } : l)) }));

  // keyboard: K = correct, X = not on drawing, N = next open
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest("input, select, textarea")) return;
      if (e.key === "k" || e.key === "K") mark("ok");
      else if (e.key === "x" || e.key === "X") mark("rejected");
      else if (e.key === "n" || e.key === "N") nextOpen();
      else if (e.key === "Escape") setMode("select");
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  });

  const toPage = (e: React.MouseEvent) => {
    const m = svg.current!.getScreenCTM()!.inverse();
    const pt = new DOMPoint(e.clientX, e.clientY).matrixTransform(m);
    return [pt.x, pt.y];
  };
  const onDown = (e: React.MouseEvent) => {
    if (mode !== "add") return;
    const [x, y] = toPage(e);
    setDrag({ x0: x, y0: y, x1: x, y1: y });
  };
  const onMove = (e: React.MouseEvent) => {
    if (!drag) return;
    const [x, y] = toPage(e);
    setDrag({ ...drag, x1: x, y1: y });
  };
  const onUp = () => {
    if (!drag || !key || !p) return;
    const b = [Math.min(drag.x0, drag.x1), Math.min(drag.y0, drag.y1), Math.max(drag.x0, drag.x1), Math.max(drag.y0, drag.y1)].map(Math.round) as BBox;
    setDrag(null);
    if (b[2] - b[0] < 6 || b[3] - b[1] < 6) return;
    let n = key.items.filter((i) => i.key.startsWith("KEY-")).length + 1;
    while (key.items.some((i) => i.key === `KEY-${String(n).padStart(3, "0")}`)) n++;
    const k: KeyItem = { key: `KEY-${String(n).padStart(3, "0")}`, page: p.n, tag: null, category: "instrument", type: "", dexpi_class: null, bbox: b, status: "added" };
    update((x) => ({ ...x, items: [...x.items, k] }));
    setSel(k.key);
    setMode("select");
  };
  const clickBox = (k: KeyItem) => {
    if (mode === "link" && item && k.key !== item.key) {
      const l: KeyLink = { id: `S${Date.now().toString(36)}`, instrument: item.key, kind: linkKind, target: { item: k.key }, status: "added" };
      update((x) => ({ ...x, links: [...x.links, l] }));
      setMode("select");
      return;
    }
    setSel(k.key);
  };

  if (err) return <div className="banner">{err}</div>;
  if (key === undefined) return <p className="muted">Loading…</p>;
  if (key === null)
    return (
      <div>
        <p>There is no answer key for this project yet.</p>
        <p className="small muted">A draft is made from the current reading. Then check each item against the drawing: mark it correct, fix it, or say it is not there. Add anything missing by dragging a box.</p>
        <button className="button" onClick={() => api.draftKey(project).then(setKey).catch((e) => setErr(e.message))}>
          Draft from current reading
        </button>
      </div>
    );

  const total = key.items.length, checked = key.items.filter((i) => done(i.status)).length;
  const myLinks = item ? key.links.filter((l) => l.instrument === item.key || ("item" in l.target && l.target.item === item.key)) : [];
  const name = (k: string) => {
    const i = key.items.find((x) => x.key === k);
    return i ? i.tag ?? `${i.type || i.category} (${i.key})` : k;
  };
  const lnk = (l: KeyLink) => ("item" in l.target ? name(l.target.item) : `line via ${l.target.run.slice(0, 3).map(name).join(", ")}${l.target.run.length > 3 ? " …" : ""}`);

  return (
    <div className="drawing keyview">
      <div className="toolbar row wrap">
        {key.pages.length > 1 && (
          <select value={page} onChange={(e) => setPage(Number(e.target.value))}>
            {key.pages.map((x) => (
              <option key={x.n} value={x.n}>
                Page {x.n}
              </option>
            ))}
          </select>
        )}
        {CATS.map(([c, label]) => (
          <label key={c} className={`chip cat-${c}`}>
            <input type="checkbox" checked={on[c]} onChange={(e) => setOn({ ...on, [c]: e.target.checked })} />
            {label}
          </label>
        ))}
        <select value={filter} onChange={(e) => setFilter(e.target.value as Filter)} aria-label="Filter by status">
          <option value="all">All items</option>
          <option value="open">Still to review</option>
          <option value="done">Reviewed</option>
          <option value="rejected">Rejected</option>
        </select>
        <input className="search" placeholder="Search tag…" value={q} onChange={(e) => setQ(e.target.value)} />
        <span className="row">
          <button onClick={() => zoomBy(1 / 1.5)}>−</button>
          <span className="small muted">{Math.round(zoom * 100)}%</span>
          <button onClick={() => zoomBy(1.5)}>+</button>
        </span>
      </div>
      <div className="toolbar row wrap">
        <div className="progress" title={`${checked} of ${total} items reviewed`}>
          <div style={{ width: `${(checked / Math.max(1, total)) * 100}%` }} />
        </div>
        <span className="small">
          {checked} / {total} items reviewed
        </span>
        <button onClick={nextOpen}>Next open (N)</button>
        <button className={mode === "add" ? "active" : ""} onClick={() => setMode(mode === "add" ? "select" : "add")}>
          {mode === "add" ? "Drag a box on the drawing… (Esc)" : "+ Missing item"}
        </button>
        <button
          onClick={() => {
            const open = visible.filter((i) => i.status === "unchecked");
            if (open.length && confirm(`Mark ${open.length} visible, unreviewed items as “correct”?`)) update((x) => ({ ...x, items: x.items.map((i) => (open.includes(i) ? { ...i, status: "ok" } : i)) }));
          }}
        >
          Mark visible as correct
        </button>
        <button onClick={() => api.score(project).then(setScore).catch((e) => setErr(e.message))}>Score current reading</button>
        <span className={`small ${saved === "saved" ? "muted" : ""}`}>{saved === "saved" ? "Saved" : saved === "saving" ? "Saving…" : "Changes…"}</span>
      </div>

      {score && <ScoreCard s={score} onClose={() => setScore(null)} />}

      <div className="drawing-body">
        <div className="canvas-scroll" ref={scroller}>
          <div className="canvas" style={{ width: `${zoom * 100}%`, aspectRatio: `${W} / ${H}` }}>
            <img src={api.fileUrl(project, `pages/page-${p!.n}.preview.jpg`)} alt={`page ${p!.n}`} />
            <svg ref={svg} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className={`mode-${mode}`} onMouseDown={onDown} onMouseMove={onMove} onMouseUp={onUp}>
              {visible.map((i) => (
                <g key={i.key} className={`kbox st-${i.status} cat-${i.category} ${sel === i.key ? "sel" : ""}`} onClick={() => clickBox(i)}>
                  <rect x={i.bbox[0]} y={i.bbox[1]} width={Math.max(8, i.bbox[2] - i.bbox[0])} height={Math.max(8, i.bbox[3] - i.bbox[1])} />
                  {i.status === "rejected" && <path d={`M${i.bbox[0]},${i.bbox[1]}L${i.bbox[2]},${i.bbox[3]}M${i.bbox[2]},${i.bbox[1]}L${i.bbox[0]},${i.bbox[3]}`} />}
                  <title>{`${i.tag ?? "(no tag)"} · ${i.category} · ${STATUS[i.status]}`}</title>
                </g>
              ))}
              {drag && <rect className="drag" x={Math.min(drag.x0, drag.x1)} y={Math.min(drag.y0, drag.y1)} width={Math.abs(drag.x1 - drag.x0)} height={Math.abs(drag.y1 - drag.y0)} />}
            </svg>
          </div>
        </div>

        <aside className="inspector">
          {item ? (
            <>
              <h4>
                {item.tag ?? <span className="muted">(no tag)</span>} <span className={`pill st-${item.status}`}>{STATUS[item.status]}</span>
              </h4>
              <div className="row wrap">
                <button className="ok" onClick={() => mark("ok")} title="Shortcut K">
                  ✓ Correct (K)
                </button>
                <button className="bad" onClick={() => mark("rejected")} title="Shortcut X">
                  ✗ Not on drawing (X)
                </button>
                {item.status !== "unchecked" && item.status !== "added" && (
                  <button onClick={() => mark("unchecked", false)} title="Back to not reviewed yet">
                    ↺
                  </button>
                )}
                {item.status === "added" && (
                  <button
                    className="bad"
                    onClick={() => {
                      update((x) => ({ ...x, items: x.items.filter((i) => i.key !== item.key), links: x.links.filter((l) => l.instrument !== item.key && !("item" in l.target && l.target.item === item.key)) }));
                      setSel(null);
                    }}
                  >
                    Delete
                  </button>
                )}
              </div>
              <label className="field">
                Tag
                <input value={item.tag ?? ""} placeholder="(no tag)" onChange={(e) => edit({ tag: e.target.value || null })} />
              </label>
              <label className="field">
                Category
                <select value={item.category} onChange={(e) => edit({ category: e.target.value as Category })}>
                  {CATS.map(([c, l]) => (
                    <option key={c} value={c}>
                      {l}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                Type
                <input value={item.type} onChange={(e) => edit({ type: e.target.value })} />
              </label>
              <label className="field">
                DEXPI class
                <input value={item.dexpi_class ?? ""} placeholder="—" onChange={(e) => edit({ dexpi_class: e.target.value || null })} />
              </label>
              <label className="field">
                Note
                <input value={item.note ?? ""} onChange={(e) => setItem(item.key, { note: e.target.value || undefined })} />
              </label>

              <h5>Links</h5>
              {myLinks.length ? (
                <ul className="links">
                  {myLinks.map((l) => (
                    <li key={l.id} className={`st-${l.status}`}>
                      <span>
                        {l.instrument === item.key ? (
                          <>
                            {l.kind} → {lnk(l)}
                          </>
                        ) : (
                          <>
                            ← {name(l.instrument)} ({l.kind})
                          </>
                        )}
                      </span>
                      <span className="row">
                        <button className="mini ok" onClick={() => setLink(l.id, l.status === "added" ? "added" : "ok")} title="Correct">
                          ✓
                        </button>
                        <button className="mini bad" onClick={() => setLink(l.id, "rejected")} title="Incorrect">
                          ✗
                        </button>
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="small muted">No links.</p>
              )}
              {item.category === "instrument" && (
                <div className="row wrap">
                  <select value={linkKind} onChange={(e) => setLinkKind(e.target.value as KeyLink["kind"])} aria-label="Link kind">
                    <option value="measures">measures</option>
                    <option value="actuates">actuates</option>
                    <option value="signal">signal to</option>
                  </select>
                  <button className={mode === "link" ? "active" : ""} onClick={() => setMode(mode === "link" ? "select" : "link")}>
                    {mode === "link" ? "Click the target on the drawing… (Esc)" : "+ Link"}
                  </button>
                </div>
              )}
              <p className="small muted">To target a line: click a valve or component on that line.</p>
            </>
          ) : (
            <p className="muted small">
              Click a box, or start with <strong>Next open (N)</strong>. Per item: <strong>K</strong> = correct, <strong>X</strong> = not on the drawing, or edit the fields. Something missing? Choose <strong>+ Missing item</strong> and drag a box.
            </p>
          )}
        </aside>
      </div>
    </div>
  );
}

function ScoreCard({ s, onClose }: { s: Score; onClose: () => void }) {
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  return (
    <div className="scorecard">
      <div className="row between">
        <strong>Score of the current reading against the key</strong>
        <button className="mini" onClick={onClose}>
          ✕
        </button>
      </div>
      {s.reviewed < 1 && <p className="small muted">Key reviewed for {pct(s.reviewed)}: items not reviewed yet provisionally count as correct.</p>}
      <div className="cards">
        <div className="card stat">
          <div className="small muted">Items found (recall)</div>
          <div className="big">{pct(s.items.recall)}</div>
          <div className="small muted">{s.items.fn} missed</div>
        </div>
        <div className="card stat">
          <div className="small muted">Items correct (precision)</div>
          <div className="big">{pct(s.items.precision)}</div>
          <div className="small muted">{s.items.fp} extra</div>
        </div>
        <div className="card stat">
          <div className="small muted">Read correctly</div>
          <div className="big">{pct(s.attributes.tag / Math.max(1, s.attributes.matched))}</div>
          <div className="small muted">tag; class {pct(s.attributes.dexpi_class / Math.max(1, s.attributes.matched))}</div>
        </div>
        <div className="card stat">
          <div className="small muted">Links</div>
          <div className="big">{pct(s.links.f1)}</div>
          <div className="small muted">
            {s.links.fn} missed, {s.links.fp} extra
          </div>
        </div>
      </div>
      {s.missed.length > 0 && (
        <details>
          <summary>Missed ({s.missed.length})</summary>
          <p className="small">{s.missed.join("; ")}</p>
        </details>
      )}
      {s.extra.length > 0 && (
        <details>
          <summary>Extra ({s.extra.length})</summary>
          <p className="small">{s.extra.join("; ")}</p>
        </details>
      )}
      {s.wrong.length > 0 && (
        <details>
          <summary>Read differently ({s.wrong.length})</summary>
          <ul className="small">
            {s.wrong.map((w, k) => (
              <li key={k}>{w}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
