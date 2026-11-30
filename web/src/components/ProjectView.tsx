import { useEffect, useState } from "react";
import { api, type ProjectDetail, type RunState } from "../api";
import { StatusDot } from "../App";
import PipelineGraph from "./PipelineGraph";
import DrawingView from "./DrawingView";
import TablesView from "./TablesView";
import KeyView from "./KeyView";
import OverlayView from "./OverlayView";
import RunsView from "./RunsView";

const TABS = ["Drawing", "Tables", "Open points", "DEXPI", "Overlay", "Runs", "Key", "Log", "Files"] as const;
type Tab = (typeof TABS)[number];

export default function ProjectView({ project, onChange }: { project: string; onChange: () => void }) {
  const [d, setD] = useState<ProjectDetail | null>(null);
  const [live, setLive] = useState<RunState | null>(null);
  const [tab, setTab] = useState<Tab>("Drawing");
  const [err, setErr] = useState<string | null>(null);

  const load = () => api.project(project).then(setD).catch((e) => setErr(e.message));
  const [watch, setWatch] = useState(0); // a new run started here: follow its live stream

  useEffect(() => {
    load();
    const es = new EventSource(`/api/projects/${encodeURIComponent(project)}/events`);
    let lastStage = "";
    es.addEventListener("update", (e) => {
      const s = JSON.parse((e as MessageEvent).data) as RunState;
      setLive(s);
      const doneStages = s.stages.filter((x) => x.status === "done").map((x) => x.id).join();
      if (doneStages !== lastStage) {
        lastStage = doneStages;
        load();
      }
    });
    es.addEventListener("end", () => {
      setLive(null);
      load();
      onChange();
      es.close();
    });
    return () => es.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, watch]);

  // a run started elsewhere (CLI) has no live stream here: poll while it is running
  const runningElsewhere = !live && d?.run?.status === "running";
  useEffect(() => {
    if (!runningElsewhere) return;
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runningElsewhere]);

  if (err) return <div className="empty">{err}</div>;
  if (!d) return <div className="empty muted">Loading…</div>;
  const run = live ?? d.run;
  const a = d.answer;
  const tb = d.model?.title_block;

  return (
    <div className="project">
      <div className="row between wrap">
        <div>
          <h2 className="title">
            {tb?.drawing_number ?? project} <span className="muted">— {tb?.title ?? run?.source}</span>
          </h2>
          <div className="small muted">
            output/{project} · source <code>{run?.source}</code>
            {run && <> · started {new Date(run.started_at).toLocaleString("en-US")}</>}
          </div>
        </div>
        <div className="row">
          {d.runs.length > 0 && (
            <span className="small muted">
              run {d.runs.find((r) => r.active)?.n ?? "—"} of {d.runs.length}
            </span>
          )}
          {run && run.status !== "running" && (
            <button onClick={() => setTab("Runs")} title="Read the drawing again, using open points and the overlay as hints">
              Run again…
            </button>
          )}
          {run && <StatusDot status={run.status} />}
        </div>
      </div>

      {run && <PipelineGraph run={run} />}
      {run?.error && <div className="banner">{run.error}</div>}

      <div className="cards">
        <Stat label="Equipment" value={a?.equipment_count} />
        <Stat label="Instruments" value={a?.instrument_count} />
        <Stat label="Valves" value={a?.valve_count} />
        <Stat label="Lines" value={a?.line_count} />
        <Stat label="On the PDF" value={d.overlay?.vector ? pct(d.overlay.precision) : undefined} sub={d.overlay?.vector ? `pipe followed ${pct(d.overlay.pipeRecall)}` : undefined} />
        <Stat label="Audit score" value={a ? a.confidence.toFixed(2) : run?.score?.toFixed(2)} />
        <Stat label="Cost" value={run ? `$${run.usage.cost_usd.toFixed(2)}` : undefined} sub={run ? `${run.usage.calls} calls` : undefined} />
      </div>

      {tb && (
        <dl className="titleblock">
          {(
            [
              ["Drawing number", tb.drawing_number],
              ["Revision", tb.revision],
              ["Sheet", tb.sheet],
              ["Unit", tb.unit],
              ["Plant", tb.plant],
              ["Project no.", tb.project_number],
              ["Author", tb.author],
              ["Date", tb.date],
              ["Standard", d.model?.standard],
            ] as const
          ).map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd className={v ? "" : "muted"}>{v ?? "—"}</dd>
            </div>
          ))}
        </dl>
      )}

      <nav className="tabs">
        {TABS.map((t) => (
          <button key={t} className={t === tab ? "active" : ""} onClick={() => setTab(t)}>
            {t}
            {t === "Open points" && a ? <span className="badge">{a.unresolved.length}</span> : null}
            {t === "Runs" && d.runs.length > 1 ? <span className="badge">{d.runs.length}</span> : null}
          </button>
        ))}
      </nav>

      <section className="tabbody">
        {tab === "Drawing" && (d.model ? <DrawingView project={project} model={d.model} /> : <p className="muted">No items read yet.</p>)}
        {tab === "Tables" && <TablesView project={project} ready={Boolean(d.files.find((f) => f.path.endsWith("pid.sqlite")))} />}
        {tab === "Open points" && (
          <ul className="issues">
            {(a?.unresolved ?? d.model?.ambiguities ?? []).map((u, k) => (
              <li key={k}>
                <strong>{u.tag}</strong> — {u.issue}
              </li>
            ))}
          </ul>
        )}
        {tab === "DEXPI" &&
          (d.dexpi ? (
            <div>
              <p>
                <a className="button" href={api.fileUrl(project, `${project}.dexpi.xml`)} download>
                  Download {project}.dexpi.xml
                </a>{" "}
                <span className="small muted">DEXPI 2.0.1: process model (Core/Plant) plus drawing layer (Core/Diagram) at the positions from the PDF.</span>
              </p>
              {(() => {
                const previewPng = `${project}.dexpi.preview.png`;
                const svgPath = `${project}.dexpi.svg`;
                const preview = d.files.find((f) => f.path === previewPng) ?? d.files.find((f) => f.path === svgPath);
                if (!preview) return null;
                const isPng = preview.path.endsWith(".png");
                return (
                  <figure className="dexpi-preview">
                    <a href={api.fileUrl(project, isPng ? svgPath : preview.path)} target="_blank" rel="noreferrer" title="Open SVG at full size">
                      <img src={`${api.fileUrl(project, preview.path)}?v=${preview.bytes}`} alt={`Drawing layer of ${project}.dexpi.xml`} />
                    </a>
                    <figcaption className="small muted">
                      {isPng
                        ? "Drawing layer preview — CAD artwork from the PDF where available (thicker strokes for readability; click for SVG)."
                        : "Drawing layer as stored in the DEXPI file (click to enlarge)."}
                    </figcaption>
                  </figure>
                );
              })()}
              <div className="cards">
                {Object.entries(d.dexpi.stats).map(([k, v]) => (
                  <Stat key={k} label={k.replace(/_/g, " ")} value={v} />
                ))}
              </div>
              <h4>Warnings ({d.dexpi.warnings.length})</h4>
              <ul className="issues">
                {d.dexpi.warnings.map((w, k) => (
                  <li key={k}>{w}</li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="muted">DEXPI not generated yet.</p>
          ))}
        {tab === "Overlay" && <OverlayView project={project} overlay={d.overlay} files={d.files} />}
        {tab === "Runs" && (
          <RunsView
            project={project}
            runs={d.runs}
            running={run?.status === "running"}
            onChange={() => {
              load();
              onChange();
              setWatch((w) => w + 1);
            }}
          />
        )}
        {tab === "Key" && <KeyView project={project} />}
        {tab === "Log" && (
          <pre className="log">
            {(run?.log ?? []).map((l) => `${l.t.slice(11, 19)}  ${l.stage.padEnd(9)} ${l.msg}`).join("\n")}
          </pre>
        )}
        {tab === "Files" && (
          <ul className="files-list">
            {d.files.map((f) => (
              <li key={f.path}>
                <a href={api.fileUrl(project, f.path)} target="_blank" rel="noreferrer">
                  {f.path}
                </a>
                <span className="num muted">{(f.bytes / 1024).toFixed(1)} kB</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

const pct = (x: number | null | undefined) => (x === null || x === undefined ? "—" : `${(x * 100).toFixed(1)}%`);

function Stat({ label, value, sub }: { label: string; value: unknown; sub?: string }) {
  return (
    <div className="card stat">
      <div className="small muted">{label}</div>
      <div className="big">{value === undefined || value === null ? "—" : String(value)}</div>
      {sub && <div className="small muted">{sub}</div>}
    </div>
  );
}
