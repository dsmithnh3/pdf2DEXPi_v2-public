import { useEffect, useState } from "react";
import { api, type RunInfo } from "../api";

const pct = (x: number | null | undefined) => (x === null || x === undefined ? "—" : `${(x * 100).toFixed(1)}%`);
/** one number to compare runs by: how well the drawing lies on the PDF (precision and pipe recall) */
const fit = (r: RunInfo) => (r.overlay && r.overlay.precision !== null && r.overlay.pipeRecall !== null ? (r.overlay.precision + r.overlay.pipeRecall) / 2 : null);
const KIND: Record<string, string> = { open_point: "open point", missed: "drawn, unused", invented: "not on the drawing", note: "your note" };

function kindOf(r: RunInfo) {
  if (!r.rerun) return "first reading";
  if (r.rerun.kind === "correction") {
    const v = r.rerun.accepted === undefined ? "" : r.rerun.accepted ? " — accepted" : " — not accepted";
    return `correction of run ${r.rerun.from ?? "—"}${v}`;
  }
  return `reread of run ${r.rerun.from ?? "—"}${r.rerun.notes.trim() ? " + notes" : ""}`;
}

/** Every run of the project side by side; pick the active one, correct it, or read the drawing again. */
export default function RunsView({ project, runs, running, onChange }: { project: string; runs: RunInfo[]; running: boolean; onChange: () => void }) {
  const [notes, setNotes] = useState("");
  const [points, setPoints] = useState<{ points: { kind: string; text: string }[]; unplaced: string[] } | null>(null);
  const [showPoints, setShowPoints] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // what a correction would look at follows the notes (debounced)
  useEffect(() => {
    const t = setTimeout(() => api.correctPreview(project, notes).then(setPoints).catch(() => setPoints(null)), 300);
    return () => clearTimeout(t);
  }, [project, notes, runs.length]);

  const scored = runs.filter((r) => fit(r) !== null);
  // better overlay wins; at (nearly) equal overlay, fewer open points wins — the same rule the correction guard uses
  const better = (a: RunInfo, b: RunInfo) =>
    Math.abs(fit(b)! - fit(a)!) > 0.002 ? fit(b)! > fit(a)! : (b.open_points ?? Infinity) < (a.open_points ?? Infinity);
  const best = scored.length > 1 ? scored.reduce((a, b) => (better(a, b) ? b : a)) : null;

  const act = async (fn: () => Promise<unknown>, clear = false) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      if (clear) setNotes("");
      onChange();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="runs">
      <p className="small muted">
        Every run is kept in full (model, tables, databases, DEXPI, overlay, open points, log) under <code>output/{project}/runs/</code>. The active run is what the other tabs show.
      </p>
      <div className="scroll-x">
        <table className="data">
          <thead>
            <tr>
              <th>run</th>
              <th>started</th>
              <th>status</th>
              <th className="num">on the PDF</th>
              <th className="num">pipe followed</th>
              <th className="num">signal followed</th>
              <th className="num">open points</th>
              <th className="num">eq. / instr. / valves / lines</th>
              <th className="num">cost</th>
              <th>kind</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {runs.map((r) => (
              <tr key={r.n} className={r.active ? "active-row" : ""}>
                <td>
                  {r.n}
                  {best?.n === r.n && <span className="badge" title="Best overlay: average of 'on the PDF' and 'pipe followed'">best</span>}
                </td>
                <td>{r.started_at ? new Date(r.started_at).toLocaleString("en-US") : "—"}</td>
                <td>
                  <span className={`status status-${r.status}`}>{r.status}</span>
                </td>
                <td className="num">{r.overlay ? pct(r.overlay.precision) : "—"}</td>
                <td className="num">{r.overlay ? pct(r.overlay.pipeRecall) : "—"}</td>
                <td className="num">{r.overlay ? pct(r.overlay.signalRecall) : "—"}</td>
                <td className="num">{r.open_points ?? "—"}</td>
                <td className="num">{r.counts ? `${r.counts.equipment} / ${r.counts.instruments} / ${r.counts.valves} / ${r.counts.lines}` : "—"}</td>
                <td className="num">{r.cost_usd !== undefined ? `$${r.cost_usd.toFixed(2)}` : "—"}</td>
                <td className="small" title={r.rerun?.verdict ?? ""}>
                  {kindOf(r)}
                </td>
                <td>{r.active ? <strong className="small">active</strong> : <button disabled={busy || running || r.status === "running"} onClick={() => act(() => api.activateRun(project, r.n))}>Make active</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {runs.some((r) => r.rerun?.verdict || r.rerun?.notes.trim()) && (
        <details className="small">
          <summary>Outcomes and notes from earlier corrections and rereads</summary>
          <ul>
            {runs.filter((r) => r.rerun?.verdict || r.rerun?.notes.trim()).map((r) => (
              <li key={r.n}>
                run {r.n}: {[r.rerun!.verdict, r.rerun!.notes.trim() && `notes: ${r.rerun!.notes}`].filter(Boolean).join(" · ")}
              </li>
            ))}
          </ul>
        </details>
      )}

      <div className="card rerun">
        <h4 style={{ margin: 0 }}>Improve</h4>
        <p className="small muted" style={{ margin: 0 }}>
          <strong>Correction</strong> (recommended): keep the active run’s reading; only the open points, places where the overlay disagrees, and what you note below are looked at again in zoomed crops. The correction becomes active only if the drawing lies at least as well on the PDF and there are no more open points; otherwise the current run stays active and the correction sits beside it. <strong>Full reread</strong> reads the whole drawing again (cost like a first run) and can get worse elsewhere.
        </p>
        <label className="small muted" htmlFor="rerun-notes">
          Your notes (optional); name tags so those spots are checked too, e.g. “45-BFV-210 is a butterfly valve with a separate check valve”
        </label>
        <textarea id="rerun-notes" rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="What should be better?" />
        <div className="row wrap between">
          <span className="small muted">
            {points ? `Correction will recheck ${points.points.length} points${points.unplaced.length ? ` (${points.unplaced.length} open points without an item stay as they are)` : ""}.` : "—"}{" "}
            {points && points.points.length > 0 && (
              <button className="linklike" onClick={() => setShowPoints((v) => !v)}>
                {showPoints ? "hide" : "show"} the points
              </button>
            )}
          </span>
          <span className="row">
            <button disabled={busy || running} onClick={() => act(() => api.rerun(project, notes), true)} title="Read the whole drawing again, using open points and overlay as hints">
              Full reread
            </button>
            <button className="primary" disabled={busy || running || !points?.points.length} onClick={() => act(() => api.correct(project, notes), true)}>
              {running ? "A run is already in progress…" : "Run correction"}
            </button>
          </span>
        </div>
        {showPoints && points && (
          <ol className="small">
            {points.points.map((p, k) => (
              <li key={k}>
                <span className="muted">[{KIND[p.kind] ?? p.kind}]</span> {p.text}
              </li>
            ))}
          </ol>
        )}
        {err && <div className="bad small">{err}</div>}
      </div>
    </div>
  );
}
