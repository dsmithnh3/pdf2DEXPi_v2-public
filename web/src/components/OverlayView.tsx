import { api, type Overlay } from "../api";

const pct = (x: number | null | undefined) => (x === null || x === undefined ? "—" : `${(x * 100).toFixed(1)}%`);

/** How well the DEXPI drawing lies on the PDF: scores, the coloured overlay per page, largest misses. */
export default function OverlayView({ project, overlay, files }: { project: string; overlay: Overlay | null; files: { path: string; bytes: number }[] }) {
  if (!overlay) return <p className="muted">No overlay yet. It appears after the DEXPI step (or with <code>npm run redexpi</code> / <code>npm run overlay</code>).</p>;
  if (!overlay.vector) return <p className="muted">Scanned sheet: there is no vector layer to compare the DEXPI drawing against.</p>;
  const pngs = files.filter((f) => /^overlay-p\d+\.png$/.test(f.path)).sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
  return (
    <div>
      <p className="small muted">
        Our DEXPI drawing laid back onto the drawn lines of the PDF (vector layer, no model calls).
      </p>
      <div className="cards">
        <Card label="On the drawing" value={pct(overlay.precision)} sub="of our lines lie on a drawn line" />
        <Card label="Pipe followed" value={pct(overlay.pipeRecall)} sub="of the drawn solid process lines we also draw" />
        <Card label="Signal followed" value={pct(overlay.signalRecall)} sub="of the drawn dashed lines we also draw" />
      </div>
      <div className="legend small">
        <span><i style={{ background: "#18a058" }} /> our line on the drawing</span>
        <span><i style={{ background: "#e5332a" }} /> our line where nothing is drawn (invented)</span>
        <span><i style={{ background: "#1f6fff" }} /> drawn but not drawn by us (missed)</span>
      </div>
      {pngs.map((f) => (
        <figure key={f.path} className="dexpi-preview">
          <a href={api.fileUrl(project, f.path)} target="_blank" rel="noreferrer" title="Open at full size">
            <img src={`${api.fileUrl(project, f.path)}?v=${f.bytes}`} alt={`Overlay ${f.path}`} />
          </a>
          <figcaption className="small muted">{f.path} (click to enlarge)</figcaption>
        </figure>
      ))}
      <div className="row wrap" style={{ gap: 24, alignItems: "flex-start" }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <h4>Largest missed stretches</h4>
          <div className="scroll-x"><table className="data">
            <thead>
              <tr><th>sheet</th><th className="num">length px</th><th>place (x0,y0,x1,y1)</th><th>touches</th></tr>
            </thead>
            <tbody>
              {overlay.misses.map((m, k) => (
                <tr key={k}><td>{m.page}</td><td className="num">{m.length}</td><td>{m.bbox.join(", ")}</td><td>{m.touches.join(", ")}</td></tr>
              ))}
            </tbody>
          </table></div>
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <h4>Largest invented stretches</h4>
          <div className="scroll-x"><table className="data">
            <thead>
              <tr><th>sheet</th><th className="num">length px</th><th>kind</th><th>DEXPI object</th></tr>
            </thead>
            <tbody>
              {overlay.extras.map((e, k) => (
                <tr key={k}><td>{e.page}</td><td className="num">{e.length}</td><td>{e.kind}</td><td>{e.id ?? "—"}</td></tr>
              ))}
            </tbody>
          </table></div>
        </div>
      </div>
    </div>
  );
}

function Card({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="card stat">
      <div className="small muted">{label}</div>
      <div className="big">{value}</div>
      <div className="small muted">{sub}</div>
    </div>
  );
}
