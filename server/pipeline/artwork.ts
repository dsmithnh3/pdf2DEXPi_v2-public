import type { BBox, DrawingModel, Item } from "../types.ts";
import type { RunContext } from "./context.ts";
import type { Seg, VectorPage } from "./vector.ts";
import { loadVector } from "./vectorlayer.ts";

/**
 * CAD artwork extraction: clip the source PDF's own vector strokes into per-item shapes.
 * Used as ShapeCatalogue entries / SVG symbols so the DEXPI drawing looks like the sheet,
 * not like the generic DEXPI reference library.
 *
 * Scanned PDFs (no vector layer) yield nothing; the diagram keeps library symbols.
 */

export interface ArtworkPrim {
  pts: [number, number][]; // mm, origin = item bbox centre, y down
  w: number; // stroke width mm
  dash: boolean;
  fill?: boolean;
}

export interface ArtworkShape {
  id: string; // ART.<itemId>
  item: string;
  page: number;
  bboxPx: BBox;
  bbox: [number, number, number, number]; // mm relative to centre (for Shape.bbox)
  prims: ArtworkPrim[];
  segs: number;
}

const ART_CATS = new Set(["equipment", "valve", "piping_component", "instrument", "off_page"]);

function inside(p: [number, number], b: BBox, pad: number) {
  return p[0] >= b[0] - pad && p[0] <= b[2] + pad && p[1] >= b[1] - pad && p[1] <= b[3] + pad;
}

/** Keep ink that belongs to the symbol; drop long through-going header pipes. */
function symbolSeg(s: Seg, b: BBox): boolean {
  if (s.hop) return false;
  const bw = b[2] - b[0], bh = b[3] - b[1];
  const diag = Math.hypot(bw, bh);
  const len = Math.hypot(s.b[0] - s.a[0], s.b[1] - s.a[1]);
  const mid: [number, number] = [(s.a[0] + s.b[0]) / 2, (s.a[1] + s.b[1]) / 2];
  if (!inside(mid, b, Math.max(4, 0.08 * Math.min(bw, bh)))) return false;
  const aIn = inside(s.a, b, 2), bIn = inside(s.b, b, 2);
  // long stroke that only grazes the box = pipe through the symbol, not the glyph
  if (len > 1.2 * diag && !(aIn && bIn)) return false;
  if (len > 0.85 * Math.max(bw, bh) && !(aIn && bIn)) return false;
  return true;
}

function clipItem(it: Item, vp: VectorPage, mm: number): ArtworkShape | null {
  const b = it.bbox;
  const pad = Math.max(3, 0.06 * Math.min(b[2] - b[0], b[3] - b[1]));
  const segs = vp.segs.filter((s) => symbolSeg(s, b));
  if (segs.length < 2) return null;
  const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
  const toMm = (p: [number, number]): [number, number] => [(p[0] - cx) * mm, (p[1] - cy) * mm];
  const prims: ArtworkPrim[] = [];
  // merge colinear crumbs of the same source path into polylines
  const byPath = new Map<number, Seg[]>();
  for (const s of segs) (byPath.get(s.path) ?? byPath.set(s.path, []).get(s.path)!).push(s);
  for (const group of byPath.values()) {
    const ordered = [...group];
    // stitch into polylines by endpoint matching
    const used = new Set<number>();
    while (used.size < ordered.length) {
      let i = ordered.findIndex((_, k) => !used.has(k));
      if (i < 0) break;
      used.add(i);
      let pts: [number, number][] = [ordered[i].a, ordered[i].b];
      const w = ordered[i].w, dash = ordered[i].dash;
      let grew = true;
      while (grew) {
        grew = false;
        for (let k = 0; k < ordered.length; k++) {
          if (used.has(k)) continue;
          const s = ordered[k];
          if (s.dash !== dash || Math.abs(s.w - w) > 0.4) continue;
          const head = pts[0], tail = pts[pts.length - 1];
          const near = (p: [number, number], q: [number, number]) => Math.hypot(p[0] - q[0], p[1] - q[1]) <= 1.5;
          if (near(s.a, tail)) { pts.push(s.b); used.add(k); grew = true; }
          else if (near(s.b, tail)) { pts.push(s.a); used.add(k); grew = true; }
          else if (near(s.b, head)) { pts.unshift(s.a); used.add(k); grew = true; }
          else if (near(s.a, head)) { pts.unshift(s.b); used.add(k); grew = true; }
        }
      }
      if (pts.length >= 2) prims.push({ pts: pts.map(toMm), w: Math.max(0.15, w * mm), dash });
    }
  }
  // filled blobs whose centre lies in the box (arrowheads, solid valve bodies)
  for (const f of vp.fills) {
    const c: [number, number] = [(f[0] + f[2]) / 2, (f[1] + f[3]) / 2];
    if (!inside(c, b, pad)) continue;
    if ((f[2] - f[0]) * (f[3] - f[1]) > 0.6 * (b[2] - b[0]) * (b[3] - b[1])) continue; // skip huge sheet fills
    prims.push({
      pts: [toMm([f[0], f[1]]), toMm([f[2], f[1]]), toMm([f[2], f[3]]), toMm([f[0], f[3]]), toMm([f[0], f[1]])],
      w: 0.2,
      dash: false,
      fill: true,
    });
  }
  if (prims.length < 1) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of prims) for (const q of p.pts) {
    x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]);
    x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]);
  }
  if (!Number.isFinite(x0)) return null;
  return {
    id: `ART.${it.id}`,
    item: it.id,
    page: it.page,
    bboxPx: b,
    bbox: [x0, y0, x1, y1],
    prims,
    segs: segs.length,
  };
}

/** Extract and persist CAD artwork shapes for every readable item on vector pages. */
export function extractArtwork(ctx: RunContext, model: DrawingModel): Map<string, ArtworkShape> {
  const pages = model.pages.map((pg) => ({ n: pg.n, W: pg.px[0], H: pg.px[1] }));
  const v = loadVector(ctx, pages);
  const mm = 25.4 / (model.dpi || 200);
  const out = new Map<string, ArtworkShape>();
  for (const it of model.items) {
    if (!ART_CATS.has(it.category) || it.type === "drawing_note") continue;
    const vp = v.get(it.page);
    if (!vp || vp.kind !== "vector") continue;
    const art = clipItem(it, vp, mm);
    if (art) out.set(it.id, art);
  }
  ctx.writeJSON("work/artwork.json", {
    count: out.size,
    items: [...out.values()].map(({ id, item, page, bboxPx, bbox, segs, prims }) => ({
      id, item, page, bboxPx, bbox, segs, prims: prims.length,
    })),
  });
  // full primitives for rebuilds (compact enough for this sheet)
  ctx.writeJSON("work/artwork.shapes.json", [...out.values()]);
  ctx.log("dexpi", `CAD artwork: ${out.size} of ${model.items.filter((i) => ART_CATS.has(i.category)).length} items clipped from the PDF vector layer`);
  return out;
}

/** DEXPI Shape XML for a clipped CAD glyph (registration at item centre). */
export function artworkShapeXml(a: ArtworkShape): string {
  const black = (w: number, dash: boolean) =>
    `<AggregatedDataValue type="Core/Diagram.Stroke"><Data property="Color"><Object type="Core/Diagram.Color"><Data property="R"><Double>0</Double></Data><Data property="G"><Double>0</Double></Data><Data property="B"><Double>0</Double></Data></Object></Data><Data property="DashStyle"><DataReference data="Core/Diagram.DashStyle.${dash ? "Dash" : "Solid"}"/></Data><Data property="Width"><Double>${w.toFixed(3)}</Double></Data></AggregatedDataValue>`;
  const fillSolid = `<DataReference data="Core/Diagram.FillStyle.Solid"/>`;
  const prims = a.prims.map((p) => {
    const pts = p.pts.map(([x, y]) =>
      `<AggregatedDataValue type="Core/Diagram.Point"><Data property="X"><Double>${x.toFixed(3)}</Double></Data><Data property="Y"><Double>${y.toFixed(3)}</Double></Data></AggregatedDataValue>`
    ).join("");
    const fill = p.fill ? `<Data property="FillStyle">${fillSolid}</Data>` : "";
    return `<Object type="Core/Diagram.PolyLine"><Data property="Points">${pts}</Data><Data property="Stroke">${black(p.w, p.dash)}</Data>${fill}</Object>`;
  }).join("");
  return `<Object type="Core/Diagram.Shape"><Data property="Name"><String>${a.id}</String></Data><Components property="Primitives">${prims}</Components><Data property="SymbolRegistrationNumber"><String>CAD:${a.item}</String></Data></Object>`;
}
