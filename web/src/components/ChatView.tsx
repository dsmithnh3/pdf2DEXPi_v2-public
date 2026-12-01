import { useState } from "react";
import { api, type ChatAnswer, type ChatCitation } from "../api";

const EXAMPLES = ["List all pumps", "List all valves", "What is RP-5?", "What connects to RP-5?", "Trace from RP-5 to RP-6"];

/**
 * GraphRAG-style plant Q&A — answers cite sheet hotspots (page + bbox) for the Sheet tab.
 */
export default function ChatView({
  project,
  onCite,
}: {
  project: string;
  onCite?: (c: ChatCitation) => void;
}) {
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<ChatAnswer[]>([]);
  const [err, setErr] = useState<string | null>(null);

  const ask = async (question: string) => {
    const text = question.trim();
    if (!text || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const a = await api.chat(project, text);
      setHistory((h) => [a, ...h].slice(0, 20));
      setQ("");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="chatview">
      <p className="small muted">
        Ask about tags, lists, neighbors, or paths. Answers come from the plant graph and cite sheet regions you can open on the Sheet tab.
      </p>
      <form
        className="chat-form row wrap"
        onSubmit={(e) => {
          e.preventDefault();
          void ask(q);
        }}
      >
        <input
          className="search chat-input"
          placeholder='e.g. "Trace from FV-1004 to E-401" or "List all pumps"'
          value={q}
          onChange={(e) => setQ(e.target.value)}
          disabled={busy}
        />
        <button className="primary" type="submit" disabled={busy || !q.trim()}>
          {busy ? "…" : "Ask"}
        </button>
      </form>
      <div className="row wrap">
        {EXAMPLES.map((ex) => (
          <button key={ex} className="chip" type="button" onClick={() => void ask(ex)} disabled={busy}>
            {ex}
          </button>
        ))}
      </div>
      {err && <p className="bad">{err}</p>}
      <div className="chat-history">
        {history.map((a, i) => (
          <article key={i} className="chat-card card">
            <div className="small muted">
              {a.mode} · {a.question}
            </div>
            <pre className="chat-answer">{a.answer}</pre>
            {a.citations.length > 0 && (
              <div className="row wrap">
                {a.citations.slice(0, 12).map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className="chip"
                    title={c.bbox ? `page ${c.page} bbox ${c.bbox.join(",")}` : c.id}
                    onClick={() => onCite?.(c)}
                  >
                    {c.tag ?? c.id}
                    <span className="small muted"> · p{c.page ?? "?"}</span>
                  </button>
                ))}
              </div>
            )}
          </article>
        ))}
      </div>
    </div>
  );
}
