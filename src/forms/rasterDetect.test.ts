import { describe, expect, it } from "vitest";
import { detectFromRaster, measureTilt, type GrayImage } from "./rasterDetect";

/*
 * Synthetic pages, drawn at 2 px per point like the real thing. Writing is stood in for by a row
 * of letter-sized blobs: what matters to the detector is where the ink is, not what it says.
 */
const S = 2;

function page(wPt = 300, hPt = 200, paper = 255) {
  const width = wPt * S;
  const height = hPt * S;
  const data = new Uint8Array(width * height).fill(paper);
  const img: GrayImage = { width, height, data };
  const fill = (x: number, y: number, w: number, h: number, v = 0) => {
    for (let yy = Math.round(y * S); yy < Math.round((y + h) * S); yy++)
      for (let xx = Math.round(x * S); xx < Math.round((x + w) * S); xx++)
        if (xx >= 0 && yy >= 0 && xx < width && yy < height) data[yy * width + xx] = v;
  };
  const d = {
    img,
    fill,
    hline: (x: number, y: number, w: number) => fill(x, y, w, 0.8),
    vline: (x: number, y: number, h: number) => fill(x, y, 0.8, h),
    box: (x: number, y: number, w: number, h: number) => {
      d.hline(x, y, w);
      d.hline(x, y + h, w + 0.8);
      d.vline(x, y, h);
      d.vline(x + w, y, h);
    },
    /** A word of `n` letters, 6 pt tall, starting at x. Returns where it ends. */
    word: (x: number, y: number, n: number) => {
      for (let i = 0; i < n; i++) fill(x + i * 4.5, y, 3, 6);
      return x + n * 4.5;
    },
  };
  return d;
}

const near = (a: number, b: number, tol = 2) => Math.abs(a - b) <= tol;

describe("detectFromRaster", () => {
  it("offers the room under a label written along the top of a box", () => {
    const p = page();
    p.box(20, 20, 260, 34);
    p.word(23, 22, 12);
    const slots = detectFromRaster(p.img, S);
    expect(slots).toHaveLength(1);
    const r = slots[0].rect;
    expect(r.y).toBeGreaterThan(28); // below the label
    expect(near(r.x, 21) && near(r.x + r.w, 279)).toBe(true); // the box's full width
    expect(slots[0].empty).toBe(true);
  });

  it("finds an empty cell, a tick box and a row of character boxes", () => {
    const p = page();
    p.box(20, 20, 200, 18); // empty cell
    p.box(20, 60, 9, 9); // tick box
    p.word(33, 61, 3);
    for (let i = 0; i < 6; i++) p.box(20 + i * 14, 100, 14, 16); // comb
    const slots = detectFromRaster(p.img, S);
    expect(slots.map((s) => [s.kind, s.source])).toEqual(
      expect.arrayContaining([
        ["text", "cell"],
        ["checkbox", "box"],
        ["text", "comb"],
      ]),
    );
    expect(slots.find((s) => s.source === "comb")?.cells).toBe(6);
    expect(slots).toHaveLength(3);
  });

  it("splits one line carrying several labels into one blank per label", () => {
    const p = page();
    p.hline(20, 60, 260);
    p.word(20, 52, 4); // City
    p.word(130, 52, 5); // State
    p.word(220, 52, 3); // ZIP
    const lines = detectFromRaster(p.img, S).filter((s) => s.source === "line");
    expect(lines).toHaveLength(3);
  });

  it("reads a dotted line as a line to write on", () => {
    const p = page();
    p.word(20, 52, 6);
    for (let x = 52; x < 280; x += 3) p.fill(x, 59, 1, 1);
    const slots = detectFromRaster(p.img, S);
    expect(slots).toHaveLength(1);
    expect(slots[0].source).toBe("line");
    expect(slots[0].rect.x).toBeGreaterThan(50);
  });

  it("finds a shaded box with no border, but not shading behind writing", () => {
    const p = page();
    p.fill(60, 20, 180, 16, 225); // a blank, tinted
    p.fill(20, 80, 260, 14, 225); // a tinted band...
    p.word(24, 84, 10); // ...with a heading on it
    const slots = detectFromRaster(p.img, S);
    expect(slots).toHaveLength(1);
    expect(slots[0].source).toBe("shade");
  });

  it("does not take a table's column headings for blanks", () => {
    const p = page();
    const cols = [20, 120, 200, 280];
    p.box(20, 20, 260, 16 + 3 * 16);
    for (const x of cols.slice(1, -1)) p.vline(x, 20, 64);
    for (let r = 0; r < 3; r++) p.hline(20, 36 + r * 16, 260);
    p.word(23, 25, 6);
    p.word(123, 25, 5);
    p.word(203, 25, 3);
    const slots = detectFromRaster(p.img, S);
    expect(slots).toHaveLength(9); // three rows of three empty cells, no headings
    expect(slots.every((s) => s.rect.y > 36)).toBe(true);
  });

  it("does not take a rule over a paragraph, or under a heading, for a line to write on", () => {
    const p = page();
    p.hline(20, 40, 260);
    for (let x = 20; x < 260; x += 35) p.word(x, 46, 7); // the paragraph under it
    // A heading in large type, with a rule under it.
    for (let i = 0; i < 8; i++) p.fill(20 + i * 10, 110, 7, 14);
    p.hline(20, 128, 260);
    expect(detectFromRaster(p.img, S)).toHaveLength(0);
  });

  it("ignores dust in an empty box", () => {
    const p = page(300, 200, 230);
    p.box(20, 20, 200, 18);
    p.fill(80, 27, 0.5, 0.5);
    p.fill(150, 30, 0.5, 0.5);
    const slots = detectFromRaster(p.img, S);
    expect(slots).toHaveLength(1);
    expect(slots[0].rect.w).toBeGreaterThan(190);
  });
});

describe("measureTilt", () => {
  it("measures how far a page of lines is turned", () => {
    const p = page(400, 400);
    const a = (0.6 * Math.PI) / 180;
    // Lines running slightly downhill to the right.
    for (let k = 0; k < 12; k++)
      for (let x = 20; x < 380; x += 0.5) p.fill(x, 30 + k * 28 + (x - 200) * Math.tan(a), 0.5, 1);
    expect(measureTilt(p.img, 200) * (180 / Math.PI)).toBeCloseTo(0.6, 1);
  });
});
