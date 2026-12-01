import { api, type ProjectDetail } from "../api";

/** Secondary view: reconstructed DEXPI Core/Diagram SVG (exporter / QA approximation). */
export default function ModelDiagramView({ project, detail }: { project: string; detail: ProjectDetail }) {
  const previewPng = `${project}.dexpi.preview.png`;
  const svgPath = `${project}.dexpi.svg`;
  const preview = detail.files.find((f) => f.path === previewPng) ?? detail.files.find((f) => f.path === svgPath);
  const isPng = preview?.path.endsWith(".png");

  return (
    <div>
      <p className="small muted">
        Reconstructed DEXPI drawing layer for CAE exporters and QA — not the exact sheet. Use the <strong>Sheet</strong> tab for PDF-true appearance.
      </p>
      <p>
        <a className="button" href={api.fileUrl(project, `${project}.dexpi.xml`)} download>
          Download {project}.dexpi.xml
        </a>{" "}
        <a className="button" href={api.fileUrl(project, svgPath)} target="_blank" rel="noreferrer">
          Open SVG
        </a>
      </p>
      {preview && (
        <figure className="dexpi-preview">
          <a href={api.fileUrl(project, isPng ? svgPath : preview.path)} target="_blank" rel="noreferrer" title="Open SVG at full size">
            <img src={`${api.fileUrl(project, preview.path)}?v=${preview.bytes}`} alt={`Model diagram of ${project}`} />
          </a>
          <figcaption className="small muted">
            {isPng
              ? "Model diagram preview — CAD artwork where available; thicker strokes for readability."
              : "Drawing layer as stored in the DEXPI file."}
          </figcaption>
        </figure>
      )}
      {detail.dexpi && (
        <>
          <div className="cards">
            {Object.entries(detail.dexpi.stats).map(([k, v]) => (
              <div key={k} className="card stat">
                <div className="small muted">{k.replace(/_/g, " ")}</div>
                <div className="big">{v}</div>
              </div>
            ))}
          </div>
          <h4>Warnings ({detail.dexpi.warnings.length})</h4>
          <ul className="issues">
            {detail.dexpi.warnings.map((w, k) => (
              <li key={k}>{w}</li>
            ))}
          </ul>
        </>
      )}
      {!detail.dexpi && <p className="muted">DEXPI not generated yet.</p>}
    </div>
  );
}
