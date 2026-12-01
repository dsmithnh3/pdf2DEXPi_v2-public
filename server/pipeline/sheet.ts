/**
 * Visual package: exact page SVG underlay from the source PDF + hotspot index for the UI.
 * The underlay is the human-facing drawing; hotspots bind model IDs to PDF pixel boxes.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { BBox, DrawingModel, Item } from "../types.ts";
import type { RunContext } from "./context.ts";

export interface Hotspot {
  id: string;
  page: number;
  kind: "item" | "line" | "signal";
  category?: string;
  tag: string | null;
  label: string;
  bbox: BBox;
  confidence: number;
}

export interface VisualPackage {
  pages: { n: number; px: [number, number]; sheet_svg: string | null; preview: string; png: string }[];
  hotspots: Hotspot[];
  source_pdf: string | null;
}

function sourcePdf(ctx: RunContext, model: DrawingModel): string | null {
  const candidates = [
    path.join(ctx.dir, "source", path.basename(model.document)),
    path.join(ctx.dir, "source", model.document),
    ...fs.existsSync(path.join(ctx.dir, "source"))
      ? fs.readdirSync(path.join(ctx.dir, "source")).filter((f) => /\.pdf$/i.test(f)).map((f) => path.join(ctx.dir, "source", f))
      : [],
  ];
  return candidates.find((f) => fs.existsSync(f)) ?? null;
}

/** Export one page as SVG via pdftocairo; return relative path or null. */
function exportPageSvg(pdf: string, pageN: number, outFile: string): boolean {
  try {
    // Poppler writes exactly the path given when it ends in .svg (no extra suffix).
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    execFileSync("pdftocairo", ["-svg", "-f", String(pageN), "-l", String(pageN), pdf, outFile], {
      maxBuffer: 512 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    // Older builds may write `<stem>` or `<stem>.svg` when the arg had no extension — collect either.
    const stem = outFile.replace(/\.svg$/i, "");
    for (const cand of [outFile, `${stem}.svg`, stem]) {
      if (cand !== outFile && fs.existsSync(cand) && !fs.existsSync(outFile)) fs.renameSync(cand, outFile);
    }
    return fs.existsSync(outFile) && fs.statSync(outFile).size > 100;
  } catch (e) {
    console.warn(`pdftocairo sheet SVG failed: ${(e as Error).message}`);
    return false;
  }
}

function itemHotspot(i: Item): Hotspot {
  return {
    id: i.id,
    page: i.page,
    kind: "item",
    category: i.category,
    tag: i.tag,
    label: [i.tag, i.type, i.description].filter(Boolean).join(" · ") || i.id,
    bbox: i.bbox,
    confidence: i.confidence,
  };
}

function lineHotspots(model: DrawingModel): Hotspot[] {
  const byId = new Map(model.items.map((i) => [i.id, i]));
  const out: Hotspot[] = [];
  for (const line of model.lines) {
    const boxes = line.components.map((c) => byId.get(c)?.bbox).filter(Boolean) as BBox[];
    if (!boxes.length) continue;
    const xs = boxes.flatMap((b) => [b[0], b[2]]);
    const ys = boxes.flatMap((b) => [b[1], b[3]]);
    out.push({
      id: line.id,
      page: line.page,
      kind: "line",
      tag: line.line_id,
      label: [line.line_id ?? line.id, line.size, line.service].filter(Boolean).join(" · "),
      bbox: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
      confidence: line.confidence,
    });
  }
  return out;
}

/** Write pages/page-N.sheet.svg, hotspots.json, and visual_package.json. */
export function writeVisualPackage(ctx: RunContext, model: DrawingModel): VisualPackage {
  ctx.ensureDir("pages");
  const pdf = sourcePdf(ctx, model);
  const pages: VisualPackage["pages"] = [];
  for (const pg of model.pages) {
    const rel = `pages/page-${pg.n}.sheet.svg`;
    const abs = ctx.path(rel);
    let sheet: string | null = null;
    if (pdf && exportPageSvg(pdf, pg.n, abs)) {
      sheet = rel;
      ctx.log("dexpi", `sheet underlay written: ${rel} (${(fs.statSync(abs).size / 1024).toFixed(0)} kB)`);
    } else if (pdf) {
      ctx.log("dexpi", `sheet underlay skipped for page ${pg.n} (pdftocairo failed)`);
    } else {
      ctx.log("dexpi", `sheet underlay skipped: no source PDF in ${ctx.path("source")}`);
    }
    pages.push({
      n: pg.n,
      px: pg.px,
      sheet_svg: sheet,
      preview: `pages/page-${pg.n}.preview.jpg`,
      png: pg.image,
    });
  }

  const hotspots: Hotspot[] = [...model.items.map(itemHotspot), ...lineHotspots(model)];
  ctx.writeJSON("hotspots.json", { pages: pages.map((p) => p.n), hotspots });

  const pkg: VisualPackage = {
    pages,
    hotspots,
    source_pdf: pdf ? path.relative(ctx.dir, pdf) : null,
  };
  ctx.writeJSON("visual_package.json", {
    role: "exact sheet appearance (PDF/SVG underlay) + hotspot bindings to the plant model",
    ...pkg,
    model_diagram: `${ctx.state.project}.dexpi.svg`,
    exchange: `${ctx.state.project}.dexpi.xml`,
  });
  return pkg;
}
