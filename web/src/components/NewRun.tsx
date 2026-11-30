import { useEffect, useRef, useState } from "react";
import { api, type RunSettings } from "../api";

const DEFAULTS: RunSettings = { standard: "auto", depth: "verified", tag_language: "as-printed", effort: "medium" };

export default function NewRun({ onStarted }: { onStarted: (project: string) => void }) {
  const [inputs, setInputs] = useState<{ file: string; bytes: number; project: string }[]>([]);
  const [file, setFile] = useState("");
  const [s, setS] = useState<RunSettings>(DEFAULTS);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const upRef = useRef<HTMLInputElement>(null);

  const load = () =>
    api.inputs().then((l) => {
      setInputs(l);
      setFile((f) => f || l[0]?.file || "");
    });
  useEffect(() => {
    load();
  }, []);

  const upload = async (f: File) => {
    setBusy(true);
    try {
      const r = await api.upload(f);
      await load();
      setFile(r.file);
      setMsg(`Uploaded to input/${r.file}`);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    if (!file) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.run(file, s);
      onStarted(r.project);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const set = <K extends keyof RunSettings>(k: K) => (e: React.ChangeEvent<HTMLSelectElement>) => setS({ ...s, [k]: e.target.value as RunSettings[K] });

  return (
    <div className="card newrun">
      <h3 className="section-title">New run</h3>
      <label>
        Drawing (input/)
        <select value={file} onChange={(e) => setFile(e.target.value)}>
          {inputs.map((i) => (
            <option key={i.file} value={i.file}>
              {i.file} ({(i.bytes / 1024).toFixed(0)} kB)
            </option>
          ))}
        </select>
      </label>
      <div
        className="drop"
        onClick={() => upRef.current?.click()}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          const f = e.dataTransfer.files[0];
          if (f) upload(f);
        }}
      >
        Drop a PDF here, or click to upload
        <input ref={upRef} type="file" accept=".pdf,.png,.jpg,.jpeg,.tif,.tiff" hidden onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} />
      </div>
      <div className="grid2">
        <label>
          Symbol standard
          <select value={s.standard} onChange={set("standard")}>
            <option value="auto">Automatic</option>
            <option value="american">ISA / ANSI</option>
            <option value="german">DIN</option>
            <option value="iso">ISO 10628</option>
            <option value="dutch">NEN</option>
            <option value="british">BS</option>
            <option value="french">NF</option>
          </select>
        </label>
        <label>
          Review depth
          <select value={s.depth} onChange={set("depth")}>
            <option value="fast">Fast — no audit</option>
            <option value="verified">Verified — 1 audit</option>
            <option value="exhaustive">Thorough — up to 4 audits</option>
          </select>
        </label>
        <label>
          Reading effort
          <select value={s.effort} onChange={set("effort")}>
            <option value="low">Low (cheaper)</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
          </select>
        </label>
        <label>
          Tags
          <select value={s.tag_language} onChange={set("tag_language")}>
            <option value="as-printed">As printed</option>
            <option value="transliterate">Transliterate</option>
          </select>
        </label>
      </div>
      <button className="primary" disabled={!file || busy} onClick={start}>
        {busy ? "Working…" : "Start pipeline"}
      </button>
      <p className="small muted">An A2/A3 sheet costs about 25–40 model calls; cost per run is shown in the project.</p>
      {msg && <p className="small">{msg}</p>}
    </div>
  );
}
