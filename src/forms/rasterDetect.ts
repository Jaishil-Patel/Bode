/*
 * Finding a form's blanks from what the page looks like.
 *
 * A PDF often says nothing useful about its own form. Many have no text layer at all: every label
 * is outlined vector art (common in print-shop PDFs), or the whole page is a scan. What every form
 * does have is the drawing itself: a grid of cells with a label in the corner of each, boxes to
 * tick, lines to sign on. So this renders the page to a greyscale image and reads those shapes
 * back, the same way a person does: it never needs the text.
 *
 * The method, in order:
 *
 *  1. Ink: every pixel darker than mid-grey.
 *  2. Rules: ink that belongs to a long, thin horizontal or vertical run. Whole connected shapes
 *     that contain a rule count as structure, so the rounded corners of a table come with its
 *     lines and a cell does not leak out through them.
 *  3. Cells: each white region the structure encloses. Inside a cell, the label is ink and the
 *     answer space is the widest stretch of clear columns after it. A cell whose writing is
 *     centred is a column heading, not a question, and is left alone.
 *  4. Tick boxes: small, square, empty regions enclosed by a thin ring, with clear paper around.
 *     Three or more side by side are one boxed answer ("M&M CODE [][][][]"), typed as text.
 *  5. Lines to write on: a rule that stands alone, with no grid attached, and room above it.
 *
 * Pure: give it pixels, get back rectangles in PDF points (top-left origin, y down, scale 1).
 * `scale` is how many pixels the image has per point.
 */

import type { FieldRect } from "../pdf/formFields";

export interface GrayImage {
  width: number;
  height: number;
  /** One byte per pixel, 0 = black, 255 = white. */
  data: Uint8Array | Uint8ClampedArray;
}

export interface RasterSlot {
  rect: FieldRect;
  kind: "text" | "checkbox";
  /** Which rule found it: a table cell, a tick box, a row of character boxes, a line to write on. */
  source: "cell" | "box" | "comb" | "line" | "shade";
  /** For a row of character boxes, how many boxes: one character each. */
  cells?: number;
  /** Tall enough for several lines of writing. */
  multiline?: boolean;
  /** A box with nothing in it but room: unmistakably a blank, where a cell beside a label might be data. */
  empty?: boolean;
}

/**
 * Darker than this is ink. High on purpose: tick boxes are often drawn in a hairline that renders
 * as a pale grey, and a box whose outline breaks up into paper cannot enclose anything. Light
 * tints used to shade cells (90% grey and paler) still count as paper.
 */
const DARK = 200;

/** In points. Lines on forms are hairlines to a couple of points; anything thicker is a fill. */
const MAX_LINE_PT = 3;
/** The shortest run that counts as a rule: longer than any letter, shorter than a cell. */
const MIN_HRULE_PT = 16;
const MIN_VRULE_PT = 11;
/** Narrower than this is not room to write an answer. */
const MIN_FIELD_PT = 20;
/** Cells shorter than this are the inside of a letter or a gap between lines, not a cell. */
const MIN_CELL_H_PT = 7;
/** Taller than this, a cell with writing in it is a paragraph box, not a one-line question. */
const MAX_LINE_CELL_PT = 44;
/** Tick boxes: side length range, and how square they have to be. */
const MIN_TICK_PT = 5.5;
const MAX_TICK_PT = 24;
/** A line to write on gets at most this much room above it, and needs at least the minimum. */
const LINE_FIELD_PT = 16;
const MIN_LINE_ROOM_PT = 7;
/** A field taller than this takes several lines of writing. */
const MULTILINE_PT = 30;
/** Writing at the top of a box this tall, with this much clear room under it, labels that room. */
const LABEL_ON_TOP_BOX_PT = 22;
const MIN_ROOM_BELOW_PT = 9;

interface Comp {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  area: number;
  border: boolean;
}

/**
 * Label connected regions of pixels where `mask` is set, returning a label per pixel (0 = outside)
 * and each label's bounding box. `diag` joins diagonal neighbours too (8-connected).
 */
function label(
  W: number,
  H: number,
  mask: Uint8Array,
  diag: boolean,
  stack: Int32Array,
): { labels: Int32Array; comps: Comp[] } {
  const N = W * H;
  const labels = new Int32Array(N);
  const comps: Comp[] = [{ minX: 0, minY: 0, maxX: 0, maxY: 0, area: 0, border: false }];
  for (let start = 0; start < N; start++) {
    if (labels[start] || !mask[start]) continue;
    const id = comps.length;
    let minX = W;
    let minY = H;
    let maxX = -1;
    let maxY = -1;
    let area = 0;
    let border = false;
    let sp = 0;
    stack[sp++] = start;
    labels[start] = id;
    while (sp) {
      const i = stack[--sp];
      const y = (i / W) | 0;
      const x = i - y * W;
      area++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      const l = x > 0;
      const r = x < W - 1;
      const u = y > 0;
      const d = y < H - 1;
      if (!l || !r || !u || !d) border = true;
      let j: number;
      if (l && mask[(j = i - 1)] && !labels[j]) (labels[j] = id), (stack[sp++] = j);
      if (r && mask[(j = i + 1)] && !labels[j]) (labels[j] = id), (stack[sp++] = j);
      if (u && mask[(j = i - W)] && !labels[j]) (labels[j] = id), (stack[sp++] = j);
      if (d && mask[(j = i + W)] && !labels[j]) (labels[j] = id), (stack[sp++] = j);
      if (diag) {
        if (l && u && mask[(j = i - W - 1)] && !labels[j]) (labels[j] = id), (stack[sp++] = j);
        if (r && u && mask[(j = i - W + 1)] && !labels[j]) (labels[j] = id), (stack[sp++] = j);
        if (l && d && mask[(j = i + W - 1)] && !labels[j]) (labels[j] = id), (stack[sp++] = j);
        if (r && d && mask[(j = i + W + 1)] && !labels[j]) (labels[j] = id), (stack[sp++] = j);
      }
    }
    comps.push({ minX, minY, maxX, maxY, area, border });
  }
  return { labels, comps };
}

/** Runs of consecutive true values in `flags[from..to)`, as [start, end) pairs. */
function runs(flags: Uint8Array, from: number, to: number): [number, number][] {
  const out: [number, number][] = [];
  let s = -1;
  for (let x = from; x < to; x++) {
    if (flags[x]) {
      if (s < 0) s = x;
    } else if (s >= 0) {
      out.push([s, x]);
      s = -1;
    }
  }
  if (s >= 0) out.push([s, to]);
  return out;
}

/**
 * How far a page is tilted, in radians: positive when its lines run downhill to the right.
 *
 * A scan is rarely square to the glass. Projected onto the right angle, a page's rows of ink
 * stack up into sharp peaks (its rules and lines of text); at a wrong one they smear. So try
 * angles and keep the one whose projection is most peaked.
 */
export function measureTilt(img: GrayImage, inkBelow: number): number {
  const { width: W, height: H, data } = img;
  // A sample of the ink, enough to measure by and quick to project.
  // Every k-th inked pixel in reading order. Not every k-th row: sampling rows on a grid makes
  // the square projection look sharpest whatever the page's real tilt.
  let inked = 0;
  for (let i = 0; i < W * H; i++) if (data[i] < inkBelow) inked++;
  const k = Math.max(1, Math.ceil(inked / 200_000));
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0, n = 0; i < W * H; i++) {
    if (data[i] >= inkBelow || n++ % k) continue;
    xs.push((i % W) - W / 2);
    ys.push(Math.floor(i / W));
  }
  if (xs.length < 200) return 0;
  const bins = new Float64Array(H + W);
  const score = (a: number) => {
    bins.fill(0);
    const t = Math.tan(a);
    const off = W / 2;
    for (let i = 0; i < xs.length; i++) bins[Math.round(ys[i] - xs[i] * t + off)]++;
    let s = 0;
    for (let i = 0; i < bins.length; i++) s += bins[i] * bins[i];
    return s;
  };
  const deg = Math.PI / 180;
  let best = 0;
  let bestScore = score(0);
  for (const [from, to, by] of [
    [-4, 4, 0.2],
    [-0.2, 0.2, 0.025],
  ]) {
    const centre = best;
    for (let d = from; d <= to + 1e-9; d += by) {
      const a = centre + d * deg;
      const sc = score(a);
      if (sc > bestScore * 1.0001) {
        bestScore = sc;
        best = a;
      }
    }
  }
  return best;
}

/** The page turned back square: each pixel taken from where the tilt put it. */
function straighten(img: GrayImage, tilt: number, paper: number): GrayImage {
  const { width: W, height: H, data } = img;
  const out = new Uint8Array(W * H);
  const cos = Math.cos(tilt);
  const sin = Math.sin(tilt);
  const cx = W / 2;
  const cy = H / 2;
  for (let y = 0; y < H; y++) {
    const dy = y - cy;
    for (let x = 0; x < W; x++) {
      const dx = x - cx;
      const sx = Math.round(cx + dx * cos - dy * sin);
      const sy = Math.round(cy + dx * sin + dy * cos);
      out[y * W + x] = sx >= 0 && sy >= 0 && sx < W && sy < H ? data[sy * W + sx] : paper;
    }
  }
  return { width: W, height: H, data: out };
}

/** The commonest light tone: the paper. Pure white for a clean PDF, a grey for most scans. */
function paperToneOf(data: GrayImage["data"]): number {
  const hist = new Uint32Array(256);
  for (let i = 0; i < data.length; i++) hist[data[i]]++;
  let tone = 255;
  for (let v = 128, most = 0; v < 256; v++) {
    if (hist[v] > most) {
      most = hist[v];
      tone = v;
    }
  }
  return tone;
}

/** Tilts smaller than this are left alone: they move nothing by more than a pixel or two. */
const MIN_TILT = (0.08 * Math.PI) / 180;

export function detectFromRaster(img: GrayImage, scale: number): RasterSlot[] {
  // A tilted page is straightened first, and what is found is turned back onto the page as it is.
  const paper = paperToneOf(img.data);
  const tilt = measureTilt(img, Math.min(DARK, Math.round(paper * 0.8)));
  if (Math.abs(tilt) < MIN_TILT) return detectSquare(img, scale, paper);
  const found = detectSquare(straighten(img, tilt, paper), scale, paper);
  const cx = img.width / 2 / scale;
  const cy = img.height / 2 / scale;
  const cos = Math.cos(tilt);
  const sin = Math.sin(tilt);
  return found.map((s) => {
    const mx = s.rect.x + s.rect.w / 2 - cx;
    const my = s.rect.y + s.rect.h / 2 - cy;
    const x = cx + mx * cos - my * sin;
    const y = cy + mx * sin + my * cos;
    return { ...s, rect: { ...s.rect, x: x - s.rect.w / 2, y: y - s.rect.h / 2 } };
  });
}

function detectSquare(img: GrayImage, scale: number, paperTone: number): RasterSlot[] {
  const { width: W, height: H, data } = img;
  const N = W * H;
  const px = (pt: number) => Math.max(1, Math.round(pt * scale));
  const T = px(MAX_LINE_PT);

  // --- 1. Ink, and how far each ink pixel's horizontal and vertical runs reach.
  //
  // Ink is judged against the paper, which on a scan is a grey that varies with the scanner.
  const inkBelow = Math.min(DARK, Math.round(paperTone * 0.8));
  const dark = new Uint8Array(N);
  for (let i = 0; i < N; i++) dark[i] = data[i] < inkBelow ? 1 : 0;
  const stack = new Int32Array(N);
  // Specks: dust and scanner noise, a pixel or two of ink by themselves. Left in, one speck in an
  // empty box makes it look written in. Nothing a form prints is that small.
  // They are kept aside, though: a row of them, evenly spaced, is a dotted line.
  const specks: Comp[] = [];
  {
    const tiny = Math.max(2, Math.round(scale * scale));
    const all = label(W, H, dark, true, stack);
    for (let id = 1; id < all.comps.length; id++) if (all.comps[id].area <= tiny) specks.push(all.comps[id]);
    for (let i = 0; i < N; i++) if (dark[i] && all.comps[all.labels[i]].area <= tiny) dark[i] = 0;
  }

  const hlen = new Uint16Array(N);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    let x = 0;
    while (x < W) {
      if (!dark[row + x]) {
        x++;
        continue;
      }
      let e = x;
      while (e < W && dark[row + e]) e++;
      const len = Math.min(e - x, 65535);
      for (let k = x; k < e; k++) hlen[row + k] = len;
      x = e;
    }
  }
  const vlen = new Uint16Array(N);
  for (let x = 0; x < W; x++) {
    let y = 0;
    while (y < H) {
      if (!dark[y * W + x]) {
        y++;
        continue;
      }
      let e = y;
      while (e < H && dark[e * W + x]) e++;
      const len = Math.min(e - y, 65535);
      for (let k = y; k < e; k++) vlen[k * W + x] = len;
      y = e;
    }
  }

  // --- 2. Rules, and the structure they belong to.
  const LH = px(MIN_HRULE_PT);
  const LV = px(MIN_VRULE_PT);
  const inkComps = label(W, H, dark, true, stack);
  const hasRule = new Uint8Array(inkComps.comps.length);
  for (let i = 0; i < N; i++) {
    if (!dark[i]) continue;
    const hl = hlen[i];
    const vl = vlen[i];
    if ((hl >= LH && vl <= T) || (vl >= LV && hl <= T) || (hl >= LH && vl >= LV)) hasRule[inkComps.labels[i]] = 1;
  }
  // Paper, as far as the cells are concerned: everything that is not structure.
  const open = new Uint8Array(N);
  for (let i = 0; i < N; i++) open[i] = dark[i] && hasRule[inkComps.labels[i]] ? 0 : 1;
  // Tick boxes are read from ink thickened by a pixel all round, which closes the gaps a
  // hairline outline leaves where it fades out. Boxes come out a pixel small each side; that is
  // given back below.
  const thick = new Uint8Array(N);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (!dark[i]) continue;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= H) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx >= 0 && nx < W) thick[ny * W + nx] = 1;
        }
      }
    }
  }
  const light = new Uint8Array(N);
  for (let i = 0; i < N; i++) light[i] = thick[i] ^ 1;

  // --- 4 (first, because cells need to know where the tick boxes are). Enclosed paper regions.
  const paper = label(W, H, light, false, stack);
  const squares: { c: Comp; id: number }[] = [];
  for (let id = 1; id < paper.comps.length; id++) {
    const c = paper.comps[id];
    if (c.border) continue;
    const w = c.maxX - c.minX + 1;
    const h = c.maxY - c.minY + 1;
    if (w < px(MIN_TICK_PT) - 2 || h < px(MIN_TICK_PT) - 2 || w > px(MAX_TICK_PT) || h > px(MAX_TICK_PT)) continue;
    if (Math.max(w, h) / Math.min(w, h) > 1.5) continue;
    // Solid inside: a square or a circle, not the hollow of a letter or a sliver between lines.
    if (c.area / (w * h) < 0.7) continue;
    squares.push({ c, id });
  }

  const slots: RasterSlot[] = [];
  const toPt = (x0: number, y0: number, x1: number, y1: number): FieldRect => ({
    x: x0 / scale,
    y: y0 / scale,
    w: (x1 - x0) / scale,
    h: (y1 - y0) / scale,
  });

  // A row of three or more same-sized boxes, edge to edge, is one answer typed a letter per box.
  const used = new Set<number>();
  const byX = [...squares].sort((a, b) => a.c.minX - b.c.minX);
  for (const s of byX) {
    if (used.has(s.id)) continue;
    const h = s.c.maxY - s.c.minY + 1;
    const group = [s];
    let last = s;
    for (const t of byX) {
      if (t.c.minX <= last.c.maxX || used.has(t.id)) continue;
      const lw = last.c.maxX - last.c.minX + 1;
      const th = t.c.maxY - t.c.minY + 1;
      const sameRow =
        Math.abs((t.c.minY + t.c.maxY) / 2 - (last.c.minY + last.c.maxY) / 2) <= px(2.5) &&
        Math.abs(th - h) <= Math.max(px(2), h * 0.25);
      if (!sameRow) continue;
      if (t.c.minX - last.c.maxX > lw * 0.6 + px(3)) break; // too far: the row of boxes ended
      group.push(t);
      last = t;
    }
    // Three or more; or two sharing a wall, as the day and month of a date in boxes are.
    const pair = group.length === 2 && group[1].c.minX - group[0].c.maxX <= T + 3;
    if (group.length >= 3 || pair) {
      for (const g of group) used.add(g.id);
      const x0 = Math.min(...group.map((g) => g.c.minX));
      const x1 = Math.max(...group.map((g) => g.c.maxX)) + 1;
      const y0 = Math.min(...group.map((g) => g.c.minY));
      const y1 = Math.max(...group.map((g) => g.c.maxY)) + 1;
      slots.push({ rect: toPt(x0 - 1, y0 - 1, x1 + 1, y1 + 1), kind: "text", source: "comb", cells: group.length });
    }
  }

  // The rest are tick boxes if a thin ring encloses them and paper surrounds most of that ring.
  // Tick boxes sit right against labels and cell borders, so "most" is two sides of four:
  // enough to tell a box from the hollow of a letter, which has more letters on both sides.
  const ticks: Comp[] = [];
  for (const s of squares) {
    if (used.has(s.id)) continue;
    const { minX, minY, maxX, maxY } = s.c;
    const sides: { x: number; y: number; dx: number; dy: number; along: "x" | "y" }[] = [
      { x: minX, y: minY, dx: 0, dy: -1, along: "x" },
      { x: minX, y: maxY, dx: 0, dy: 1, along: "x" },
      { x: minX, y: minY, dx: -1, dy: 0, along: "y" },
      { x: maxX, y: minY, dx: 1, dy: 0, along: "y" },
    ];
    let thin = 0;
    let clearSides = 0;
    for (const side of sides) {
      const len = side.along === "x" ? maxX - minX + 1 : maxY - minY + 1;
      // Ring thickness at the middle of this side.
      const mx = side.along === "x" ? (minX + maxX) >> 1 : side.x;
      const my = side.along === "y" ? (minY + maxY) >> 1 : side.y;
      let ink = 0;
      let x = mx + side.dx;
      let y = my + side.dy;
      while (x >= 0 && y >= 0 && x < W && y < H && thick[y * W + x] && ink <= T + 1) {
        ink++;
        x += side.dx;
        y += side.dy;
      }
      if (ink < 1 || ink > T + 1) continue;
      thin++;
      // Paper a little way past the ring, along the middle 80% of the side.
      const off = ink + px(1);
      let clear = 0;
      let total = 0;
      for (let k = Math.round(len * 0.1); k < len - Math.round(len * 0.1); k++) {
        const qx = side.along === "x" ? minX + k : side.x + side.dx * off;
        const qy = side.along === "y" ? minY + k : side.y + side.dy * off;
        if (qx < 0 || qy < 0 || qx >= W || qy >= H) continue;
        total++;
        if (!thick[qy * W + qx]) clear++;
      }
      if (total && clear / total >= 0.8) clearSides++;
    }
    // One side may run into a cell's rule (a box drawn against a border), so three thin sides do.
    if (thin < 3 || clearSides < 2) continue;
    ticks.push(s.c);
    slots.push({ rect: toPt(minX - 1, minY - 1, maxX + 2, maxY + 2), kind: "checkbox", source: "box" });
  }

  // --- 3. Cells: white regions the structure encloses.
  //
  // Two passes: measure every cell first (where its writing is, where it is clear), then decide,
  // because whether a cell holds an answer can depend on the cell beside it.
  const cells = label(W, H, open, false, stack);
  const colFree = new Uint8Array(W);
  const minW = px(MIN_FIELD_PT);
  interface CellInfo {
    c: Comp;
    x0: number;
    x1: number;
    y0: number;
    y1: number;
    /** Clear stretches of columns, [start, end). Empty when the cell has no writing at all. */
    free: [number, number][];
    empty: boolean;
    /** Width of the writing before the first stretch wide enough to answer in. */
    labelW: number;
    /** The rows the writing spans, top and bottom; -1 when the cell is empty. */
    inkTop: number;
    inkBottom: number;
  }
  const info = new Map<number, CellInfo>();
  for (let id = 1; id < cells.comps.length; id++) {
    const c = cells.comps[id];
    if (c.border) continue;
    const h = c.maxY - c.minY + 1;
    const w = c.maxX - c.minX + 1;
    if (h < px(MIN_CELL_H_PT) || w < px(MIN_FIELD_PT)) continue;
    // The cell must be mostly its own bounding box: a ragged region is the gaps around shapes.
    if (c.area < w * h * 0.5) continue;

    const pad = px(1.5);
    const y0 = c.minY + pad;
    const y1 = c.maxY - pad;
    const x0 = c.minX + pad;
    const x1 = c.maxX - pad;
    if (y1 <= y0 || x1 <= x0) continue;

    // A column is free when every pixel of it, top to bottom inside the cell, is this cell's paper.
    let anyInk = false;
    for (let x = x0; x <= x1; x++) {
      let free = 1;
      for (let y = y0; y <= y1; y++) {
        if (cells.labels[y * W + x] !== id || dark[y * W + x]) {
          free = 0;
          break;
        }
      }
      colFree[x] = free;
      if (!free) anyInk = true;
    }
    const free = anyInk ? runs(colFree, x0, x1 + 1) : [];
    let inkTop = -1;
    let inkBottom = -1;
    if (anyInk) {
      for (let y = y0; y <= y1; y++) {
        let ink = false;
        for (let x = x0; x <= x1; x++) {
          if (cells.labels[y * W + x] === id && dark[y * W + x]) {
            ink = true;
            break;
          }
        }
        if (ink) {
          if (inkTop < 0) inkTop = y;
          inkBottom = y;
        }
      }
    }
    let labelW = 0;
    if (anyInk) {
      const firstWide = free.find(([a, b]) => a !== x0 && b - a >= minW);
      const lead = free[0]?.[0] === x0 ? free[0][1] - x0 : 0;
      labelW = (firstWide ? firstWide[0] : x1 + 1) - x0 - lead;
    }
    info.set(id, { c, x0, x1, y0, y1, free, empty: !anyInk, labelW, inkTop, inkBottom });
  }

  /** The cell that follows this one on its row, across the rule between them. */
  const cellRight = (id: number, cell: Comp): CellInfo | null | undefined => {
    const y = (cell.minY + cell.maxY) >> 1;
    for (let x = cell.maxX + 1; x < Math.min(W, cell.maxX + 3 * T + 4); x++) {
      const other = cells.labels[y * W + x];
      if (other && other !== id) {
        const o = cells.comps[other];
        if (o.border || o.maxY - o.minY > (cell.maxY - cell.minY) * 2.5) return null;
        return info.get(other) ?? null;
      }
    }
    return undefined; // the end of the row
  };

  /** Whether a solid filled block (not just a rule) closes this cell on its left. */
  const solidLeftOf = (cell: Comp): boolean => {
    // How much of a column, over the cell's height, is ink.
    const inked = (x: number) => {
      if (x < 0) return 0;
      let n = 0;
      for (let y = cell.minY; y <= cell.maxY; y++) n += dark[y * W + x];
      return n / (cell.maxY - cell.minY + 1);
    };
    let x = cell.minX - 1;
    while (x > cell.minX - 6 && inked(x) < 0.7) x--;
    // Solid: dark top to bottom both where it meets the cell and well past where a rule would
    // have ended. Read down columns, so the heading's own white lettering does not interrupt it.
    return inked(x) >= 0.7 && inked(x - 3 * T) >= 0.7;
  };

  /** The cell directly under this one, if the rule between them is all that separates them. */
  const cellBelow = (id: number, cell: Comp): CellInfo | null => {
    const x = (cell.minX + cell.maxX) >> 1;
    for (let y = cell.maxY + 1; y < Math.min(H, cell.maxY + 3 * T + 4); y++) {
      const other = cells.labels[y * W + x];
      if (other && other !== id) return info.get(other) ?? null;
    }
    return null;
  };

  /*
   * Column headings. A table's heading row has writing in its cells and empty cells of exactly
   * the same width under them. One such cell could be a question with room continued below, so it
   * takes two in a row to call it a heading row.
   */
  const headings = new Set<number>();
  {
    const tops: { top: number; bottom: number; id: number }[] = [];
    for (const [id, cell] of info) {
      if (cell.empty) continue;
      const below = cellBelow(id, cell.c);
      const aligned =
        !!below &&
        below.empty &&
        Math.abs(below.c.minX - cell.c.minX) <= px(3) &&
        Math.abs(below.c.maxX - cell.c.maxX) <= px(3);
      if (!aligned) continue;
      tops.push({ top: cell.c.minY, bottom: cell.c.maxY, id });
    }
    // Cells of one heading row share their top and bottom, to within a few pixels.
    for (const t of tops) {
      const row = tops.filter((o) => Math.abs(o.top - t.top) <= px(3) && Math.abs(o.bottom - t.bottom) <= px(3));
      if (row.length >= 2) headings.add(t.id);
    }
  }

  const push = (x0: number, y0: number, x1: number, y1: number, source: RasterSlot["source"], empty = false) => {
    const multiline = y1 - y0 > px(MULTILINE_PT);
    slots.push({
      rect: toPt(x0, y0, x1, y1),
      kind: "text",
      source,
      ...(multiline ? { multiline } : {}),
      ...(empty ? { empty } : {}),
    });
  };

  for (const [id, cell] of info) {
    const { c, x0, x1, y0, y1, free } = cell;
    const w = c.maxX - c.minX + 1;
    const h = c.maxY - c.minY + 1;

    if (cell.empty) {
      // An empty cell is the answer space itself. Skip the inside of a tick box, found above.
      if (ticks.some((t) => t.minX >= c.minX - 2 && t.maxX <= c.maxX + 2 && t.minY >= c.minY - 2 && t.maxY <= c.maxY + 2))
        continue;
      if (w <= px(MAX_TICK_PT) && h <= px(MAX_TICK_PT)) continue;
      // The rest of a section heading's bar: blank, and right up against a solid black block
      // ("HOUSEHOLD INCOME DETAILS: ____"). A heading, not a question.
      if (solidLeftOf(c)) continue;
      push(x0, y0, x1 + 1, y1 + 1, "cell", true);
      continue;
    }
    if (headings.has(id)) continue;

    /*
     * A label along the top of a box, with the room to write under it: "1  Name (as shown on your
     * income tax return)" over a blank. The answer is that room, the box's full width. The same
     * with the label underneath, as captions under signature boxes are.
     */
    // Only in a box proper: a clean rectangle, not the space between the shapes of a logo.
    if (h >= px(LABEL_ON_TOP_BOX_PT) && c.area >= w * h * 0.92) {
      const gap = px(2);
      if (y1 - cell.inkBottom >= px(MIN_ROOM_BELOW_PT) + gap) {
        push(x0, cell.inkBottom + gap, x1 + 1, y1 + 1, "cell", true);
        continue;
      }
      if (cell.inkTop - y0 >= px(MIN_ROOM_BELOW_PT) + gap) {
        push(x0, y0, x1 + 1, cell.inkTop - gap, "cell", true);
        continue;
      }
    }
    if (h > px(MAX_LINE_CELL_PT)) continue; // a paragraph with room around it is not a one-line question
    if (!free.length) continue;
    // Writing that starts well in from the left edge is centred: a column heading.
    const lead = free[0][0] === x0 ? free[0][1] - free[0][0] : 0;
    if (lead >= minW) continue;

    // When the next cell along has no label of its own (it is blank, or holds just a currency
    // sign), this cell is that answer's label, and the room left after its text is padding:
    // "GROSS REMUNERATION | R ____", "BASIC MONTHLY | ____".
    const next = cellRight(id, c);
    // A cell whose own writing is only a currency sign is an answer cell already, never a label.
    const labelsNext = cell.labelW > px(10) && !!next && (next.empty || next.labelW <= px(10));

    // Answers go before any tick box in the cell; the space after one belongs to its label.
    const firstTick = ticks
      .filter((t) => t.minY >= c.minY - 2 && t.maxY <= c.maxY + 2 && t.minX >= c.minX && t.maxX <= c.maxX)
      .reduce((m, t) => Math.min(m, t.minX), Infinity);

    for (const [a, b] of free) {
      if (a === x0) continue; // the margin before the label
      if (b - a < minW) continue;
      if (b === x1 + 1 && labelsNext) continue;
      if (b > firstTick) continue;
      const gap = px(1);
      push(a + gap, y0, b - gap, y1 + 1, "cell");
    }
  }

  // --- 5. Lines to write on.
  //
  // A solid rule that is a whole shape by itself, or a row of dots or dashes, with room above it.
  // Each clear stretch above the line is an answer: one line can carry several labels sitting on
  // it ("City ______ State ____ ZIP ____"), and text that a line merely underlines leaves no
  // stretch wide enough to count.
  const lines: { minX: number; maxX: number; y: number }[] = [];
  const bits: Comp[] = [];
  for (let id = 1; id < inkComps.comps.length; id++) {
    const c = inkComps.comps[id];
    const w = c.maxX - c.minX + 1;
    const h = c.maxY - c.minY + 1;
    if (hasRule[id]) {
      if (h <= T + 1 && w >= px(MIN_FIELD_PT) * 1.5) lines.push({ minX: c.minX, maxX: c.maxX, y: c.minY });
    } else if (h <= Math.max(T, px(2)) && w <= px(8)) {
      bits.push(c); // a dot or a dash: perhaps part of a dotted line
    }
  }
  // Dots and dashes in a row at one height: a dotted line. On a scan some dots fade out, so
  // a gap of a few missing dots does not end it.
  for (const sp of specks) if (sp.maxY - sp.minY <= px(2) && sp.maxX - sp.minX <= px(2)) bits.push(sp);
  const midY = (c: Comp) => (c.minY + c.maxY) / 2;
  bits.sort((a, b) => midY(a) - midY(b));
  const flush = (run: Comp[]) => {
    if (run.length < 6) return;
    const x0 = run[0].minX;
    const x1 = run[run.length - 1].maxX;
    if (x1 - x0 < px(MIN_FIELD_PT) * 1.5) return;
    // Most of the length must be dotted, not a few specks far apart.
    if (run.length < (x1 - x0) / px(9)) return;
    lines.push({ minX: x0, maxX: x1, y: Math.min(...run.map((r) => r.minY)) });
  };
  for (let k = 0; k < bits.length; ) {
    let e = k;
    while (e < bits.length && midY(bits[e]) - midY(bits[k]) <= px(1.5)) e++;
    const band = bits.slice(k, e).sort((a, b) => a.minX - b.minX);
    let run: Comp[] = [];
    for (const b of band) {
      if (run.length && b.minX - run[run.length - 1].maxX > px(9)) {
        flush(run);
        run = [];
      }
      run.push(b);
    }
    flush(run);
    k = e;
  }

  /*
   * A long line with writing right under it, across most of its length, is a divider over a
   * paragraph. A line to write on has room under it, or at most a short caption ("Signature").
   */
  const paragraphUnder = (line: { minX: number; maxX: number; y: number }) => {
    const w = line.maxX - line.minX + 1;
    if (w < W * 0.5) return false;
    let inked = 0;
    let first = -1;
    let last = -1;
    for (let x = line.minX; x <= line.maxX; x++) {
      for (let y = line.y + T + 1; y < Math.min(H, line.y + px(16)); y++) {
        if (dark[y * W + x]) {
          inked++;
          if (first < 0) first = x;
          last = x;
          break;
        }
      }
    }
    // Writing from near the start to past the middle, densely enough to be words, not one caption.
    return first >= 0 && first - line.minX < w * 0.1 && last - line.minX > w * 0.5 && inked > w * 0.25;
  };

  /*
   * A rule under a heading: the writing at its start is far taller than a label's. "Full name
   * ______" is a field; a title with a rule under it is a heading.
   */
  const headingOver = (line: { minX: number; y: number }, upTo: number) => {
    if (upTo - line.minX < px(4)) return false;
    let top = line.y - 1;
    let seen = false;
    // Climb while some column of the stretch before the answer still has ink in this row.
    for (let y = line.y - 2; y >= Math.max(0, line.y - px(40)); y--) {
      let ink = false;
      for (let x = line.minX; x < upTo; x++)
        if (dark[y * W + x]) {
          ink = true;
          break;
        }
      if (ink) {
        seen = true;
        top = y;
      } else if (seen) break;
    }
    return seen && line.y - top > px(14);
  };

  for (const line of lines) {
    const w = line.maxX - line.minX + 1;
    // Columns with ink just above the line: a label sitting on it, or the text it underlines.
    const near = Math.max(0, line.y - px(10));
    for (let x = line.minX; x <= line.maxX; x++) {
      let free = 1;
      for (let y = near; y < line.y - 1; y++) {
        if (dark[y * W + x]) {
          free = 0;
          break;
        }
      }
      colFree[x] = free;
    }
    for (const [a, b] of runs(colFree, line.minX, line.maxX + 1)) {
      if (b - a < px(MIN_FIELD_PT) * 1.5) continue;
      // A page-wide rule with nothing written along it is a divider, not a line to write on.
      if (w > W * 0.9 && a - line.minX < px(MIN_FIELD_PT) && line.maxX + 1 - b < px(MIN_FIELD_PT)) continue;
      if (paragraphUnder(line)) continue;
      if (headingOver(line, a)) continue;
      // As much room as there is above, up to a line's height: never over the text above it.
      let top = line.y - 1;
      const limit = Math.max(0, line.y - px(LINE_FIELD_PT));
      scan: while (top > limit) {
        for (let x = a; x < b; x++) if (dark[(top - 1) * W + x]) break scan;
        top--;
      }
      if (line.y - 1 - top < px(MIN_LINE_ROOM_PT)) continue;
      slots.push({ rect: toPt(a, top, b, line.y - 1), kind: "text", source: "line" });
    }
  }

  // --- 6. Shaded fields: an empty tinted rectangle, with or without a border.
  // Judged on the tone averaged over a few pixels, so a scan's grain does not riddle it with holes.
  const tint = new Uint8Array(N);
  {
    const r = 2;
    const sum = new Uint32Array((W + 1) * (H + 1));
    for (let y = 0; y < H; y++) {
      let row = 0;
      for (let x = 0; x < W; x++) {
        row += data[y * W + x];
        sum[(y + 1) * (W + 1) + x + 1] = sum[y * (W + 1) + x + 1] + row;
      }
    }
    for (let y = 0; y < H; y++) {
      const ya = Math.max(0, y - r);
      const yb = Math.min(H, y + r + 1);
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (dark[i]) continue;
        const xa = Math.max(0, x - r);
        const xb = Math.min(W, x + r + 1);
        const total = sum[yb * (W + 1) + xb] - sum[ya * (W + 1) + xb] - sum[yb * (W + 1) + xa] + sum[ya * (W + 1) + xa];
        if (total / ((yb - ya) * (xb - xa)) < paperTone - 10) tint[i] = 1;
      }
    }
  }
  const shades = label(W, H, tint, false, stack);
  for (let id = 1; id < shades.comps.length; id++) {
    const c = shades.comps[id];
    const w = c.maxX - c.minX + 1;
    const h = c.maxY - c.minY + 1;
    if (w < px(MIN_FIELD_PT) || h < px(MIN_CELL_H_PT) || h > px(120)) continue;
    // A filled rectangle, not the soft edge around a line or a letter.
    if (c.area < w * h * 0.9) continue;
    let ink = false;
    for (let y = c.minY; y <= c.maxY && !ink; y++)
      for (let x = c.minX; x <= c.maxX; x++)
        if (dark[y * W + x]) {
          ink = true;
          break;
        }
    if (ink) continue; // shading behind a label or a heading
    push(c.minX, c.minY, c.maxX + 1, c.maxY + 1, "shade");
  }

  slots.sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x);
  return slots;
}
