/*
 * Making a font taken out of a PDF usable for new writing.
 *
 * A PDF that carries a cut-down TrueType font usually draws it by glyph number, and keeps the
 * meaning of each glyph in the PDF ("this one is a capital H"), not in the font: the font's own
 * letter-to-glyph table (its `cmap`) is often left out. Without one, nothing can type with it.
 *
 * So the table is rebuilt from what the PDF knows: its ToUnicode map gives the letter for each
 * character code, and its CIDToGIDMap the glyph for each code. Written back into the font as an
 * ordinary Unicode `cmap`, the font works on screen and when saving like any other.
 */

/** Letter for each character code, from a ToUnicode CMap. Codes for several letters (ligatures) are skipped. */
export function parseToUnicode(cmap: string): Map<number, number> {
  const out = new Map<number, number>();
  const hex = (h: string) => parseInt(h, 16);
  // The letters a hex string spells, as UTF-16BE.
  const letters = (h: string): number[] => {
    const units: number[] = [];
    for (let i = 0; i + 4 <= h.length; i += 4) units.push(hex(h.slice(i, i + 4)));
    if (h.length === 2) units.push(hex(h));
    return [...String.fromCharCode(...units)].map((c) => c.codePointAt(0)!);
  };
  const one = (h: string) => {
    const l = letters(h);
    return l.length === 1 ? l[0] : null;
  };
  for (const block of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      const u = one(m[2]);
      if (u !== null) out.set(hex(m[1]), u);
    }
  }
  for (const block of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<[0-9a-fA-F]+>|\[[^\]]*\])/g)) {
      const lo = hex(m[1]);
      const hi = hex(m[2]);
      if (hi - lo > 0xffff) continue;
      if (m[3].startsWith("[")) {
        const items = [...m[3].matchAll(/<([0-9a-fA-F]+)>/g)].map((x) => one(x[1]));
        items.forEach((u, i) => u !== null && out.set(lo + i, u));
      } else {
        const start = one(m[3].slice(1, -1));
        if (start === null) continue;
        for (let c = lo; c <= hi; c++) out.set(c, start + (c - lo));
      }
    }
  }
  return out;
}

const u16 = (v: number) => [(v >> 8) & 255, v & 255];
const u32 = (v: number) => [(v >>> 24) & 255, (v >> 16) & 255, (v >> 8) & 255, v & 255];

/** A `cmap` table mapping letters to glyphs: format 4 for the common letters, 12 for all. */
export function buildCmap(map: Map<number, number>): Uint8Array {
  const pairs = [...map].filter(([, g]) => g > 0).sort((a, b) => a[0] - b[0]);

  // Format 12: groups of consecutive letters on consecutive glyphs.
  const groups: [number, number, number][] = [];
  for (const [u, g] of pairs) {
    const last = groups[groups.length - 1];
    if (last && u === last[1] + 1 && g === last[2] + (u - last[0])) last[1] = u;
    else groups.push([u, u, g]);
  }
  const f12 = [...u16(12), ...u16(0), ...u32(16 + 12 * groups.length), ...u32(0), ...u32(groups.length)];
  for (const [a, b, g] of groups) f12.push(...u32(a), ...u32(b), ...u32(g));

  // Format 4: the same for the Basic Multilingual Plane, one segment per letter run, as deltas.
  const bmp = groups.filter(([a]) => a <= 0xfffe).map(([a, b, g]) => [a, Math.min(b, 0xfffe), g] as const);
  const segs = [...bmp, [0xffff, 0xffff, 1] as const];
  const n = segs.length;
  const search = 2 * 2 ** Math.floor(Math.log2(n));
  const f4body = [
    ...u16(n * 2),
    ...u16(search),
    ...u16(Math.log2(search / 2)),
    ...u16(n * 2 - search),
    ...segs.flatMap(([, b]) => u16(b)),
    ...u16(0),
    ...segs.flatMap(([a]) => u16(a)),
    ...segs.flatMap(([a, , g]) => u16((g - a) & 0xffff)),
    ...segs.flatMap(() => u16(0)),
  ];
  const f4 = [...u16(4), ...u16(6 + f4body.length), ...u16(0), ...f4body];

  const header = [...u16(0), ...u16(2), ...u16(3), ...u16(1), ...u32(20), ...u16(3), ...u16(10), ...u32(20 + f4.length)];
  return Uint8Array.from([...header, ...f4, ...f12]);
}

const tag = (d: Uint8Array, o: number) => String.fromCharCode(d[o], d[o + 1], d[o + 2], d[o + 3]);

function checksum(bytes: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 4)
    sum = (sum + (((bytes[i] << 24) | ((bytes[i + 1] ?? 0) << 16) | ((bytes[i + 2] ?? 0) << 8) | (bytes[i + 3] ?? 0)) >>> 0)) >>> 0;
  return sum;
}

/** The tables of a font, by tag. */
function tablesOf(font: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(font.buffer, font.byteOffset, font.byteLength);
  const tables = new Map<string, Uint8Array>();
  for (let i = 0; i < view.getUint16(4); i++) {
    const rec = 12 + 16 * i;
    const off = view.getUint32(rec + 8);
    const len = view.getUint32(rec + 12);
    if (off + len <= font.length) tables.set(tag(font, rec), font.subarray(off, off + len));
  }
  return tables;
}

/** A `name` table: the font's family, style and PostScript name, which every reader asks for. */
function buildName(family: string, style: string, postscript: string): Uint8Array {
  const records: [number, string][] = [
    [1, family],
    [2, style],
    [4, style === "Regular" ? family : `${family} ${style}`],
    [6, postscript.replace(/[^\x21-\x7e]/g, "").replace(/[[\](){}<>/%]/g, "") || "Font"],
  ];
  const strings: number[] = [];
  const head = [...u16(0), ...u16(records.length), ...u16(6 + 12 * records.length)];
  for (const [id, text] of records) {
    const utf16 = [...text].flatMap((c) => u16(c.charCodeAt(0)));
    head.push(...u16(3), ...u16(1), ...u16(0x409), ...u16(id), ...u16(utf16.length), ...u16(strings.length));
    strings.push(...utf16);
  }
  return Uint8Array.from([...head, ...strings]);
}

/** A `post` table that names no glyphs (format 3): all that is needed to type with the font. */
const buildPost = (italic: boolean) =>
  Uint8Array.from([...u32(0x00030000), ...u32(italic ? (-12 << 16) >>> 0 : 0), ...u16(-100 & 0xffff), ...u16(50), ...u32(0), ...u32(0), ...u32(0), ...u32(0), ...u32(0)]);

/** An `OS/2` table: weight, slant and line metrics, taken from the font's own `hhea` and `head`. */
function buildOs2(tables: Map<string, Uint8Array>, bold: boolean, italic: boolean, letters: number[]): Uint8Array {
  const hhea = tables.get("hhea");
  const head = tables.get("head");
  const i16 = (t: Uint8Array | undefined, o: number, d: number) => (t && t.length >= o + 2 ? ((t[o] << 8) | t[o + 1]) << 16 >> 16 : d);
  const em = i16(head, 18, 1000) & 0xffff || 1000;
  const ascent = i16(hhea, 4, Math.round(em * 0.8));
  const descent = i16(hhea, 6, -Math.round(em * 0.2));
  const gap = i16(hhea, 8, 0);
  const s16 = (v: number) => u16(v & 0xffff);
  const first = Math.min(0xffff, letters.length ? Math.min(...letters) : 32);
  const last = Math.min(0xffff, letters.length ? Math.max(...letters) : 126);
  const fsSelection = (italic ? 1 : 0) | (bold ? 32 : 0) | (!bold && !italic ? 64 : 0) | 128;
  return Uint8Array.from([
    ...u16(4),
    ...s16(Math.round(em * 0.5)), // average width: a guess, and only a hint
    ...u16(bold ? 700 : 400),
    ...u16(5),
    ...u16(0), // embeddable without restriction: it is already in a PDF
    ...s16(em * 0.65), ...s16(em * 0.6), ...s16(0), ...s16(em * 0.075),
    ...s16(em * 0.65), ...s16(em * 0.6), ...s16(0), ...s16(em * 0.35),
    ...s16(em * 0.05), ...s16(em * 0.26),
    ...s16(0),
    ...new Array(10).fill(0),
    ...u32(1), ...u32(0), ...u32(0), ...u32(0), // Basic Latin
    ...[..."BODE"].map((c) => c.charCodeAt(0)),
    ...u16(fsSelection),
    ...u16(first),
    ...u16(last),
    ...s16(ascent), ...s16(descent), ...s16(gap),
    ...u16(Math.max(0, ascent)), ...u16(Math.max(0, -descent)),
    ...u32(1), ...u32(0), // Latin 1
    ...s16(Math.round(em * 0.5)), ...s16(Math.round(em * 0.7)),
    ...u16(0), ...u16(32), ...u16(1),
  ]);
}

/**
 * A font taken out of a PDF, made whole: a letter table from `letters` when given, and a name,
 * `OS/2` and `post` table wherever the PDF left them out.
 */
export function completeFont(
  font: Uint8Array,
  info: { family: string; style: string; postscript: string; bold: boolean; italic: boolean },
  letters?: Map<number, number>,
): Uint8Array {
  const tables = tablesOf(font);
  const extra = new Map<string, Uint8Array>();
  if (letters) extra.set("cmap", buildCmap(letters));
  if (!tables.has("name")) extra.set("name", buildName(info.family, info.style, info.postscript));
  if (!tables.has("post")) extra.set("post", buildPost(info.italic));
  if (!tables.has("OS/2")) extra.set("OS/2", buildOs2(tables, info.bold, info.italic, letters ? [...letters.keys()] : []));
  return extra.size ? withTables(font, extra) : font;
}

/** The font with its `cmap` replaced by (or given) `cmap`. Every other table is kept as it is. */
export function withCmap(font: Uint8Array, cmap: Uint8Array): Uint8Array {
  return withTables(font, new Map([["cmap", cmap]]));
}

/** The font with these tables added or replaced. Every other table is kept as it is. */
function withTables(font: Uint8Array, replace: Map<string, Uint8Array>): Uint8Array {
  const view = new DataView(font.buffer, font.byteOffset, font.byteLength);
  const tables = tablesOf(font);
  for (const [t, data] of replace) tables.set(t, data);
  const tags = [...tables.keys()].sort();
  const n = tags.length;
  const search = 16 * 2 ** Math.floor(Math.log2(n));
  const out: number[] = [
    ...u32(view.getUint32(0)), // the font's own version: TrueType outlines stay TrueType
    ...u16(n),
    ...u16(search),
    ...u16(Math.log2(search / 16)),
    ...u16(n * 16 - search),
  ];
  let offset = 12 + 16 * n;
  const body: number[] = [];
  for (const t of tags) {
    const data = tables.get(t)!;
    out.push(...[...t].map((c) => c.charCodeAt(0)), ...u32(checksum(data)), ...u32(offset), ...u32(data.length));
    body.push(...data);
    while (body.length % 4) body.push(0);
    offset = 12 + 16 * n + body.length;
  }
  return Uint8Array.from([...out, ...body]);
}

/** Glyph for each code from a CIDToGIDMap stream (two bytes a code); identity when there is none. */
export function parseCidToGid(bytes: Uint8Array | null): (cid: number) => number {
  if (!bytes) return (cid) => cid;
  return (cid) => (cid * 2 + 1 < bytes.length ? (bytes[cid * 2] << 8) | bytes[cid * 2 + 1] : 0);
}
