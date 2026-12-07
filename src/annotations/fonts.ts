import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import fontkit from "@pdf-lib/fontkit";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, decodePDFRawStream } from "pdf-lib";
import { completeFont, parseCidToGid, parseToUnicode } from "./pdfFontRepair";
import type { PdfDocument } from "../pdf/pdfWorker";

/*
 * Fonts for text boxes.
 *
 * New writing should look like the document it is written on, so a text box can be set in the
 * exact font the PDF's own text uses. That font is found in one of two places:
 *
 * - Installed on this computer under the same name (Calibri, Arial, Times New Roman: what most
 *   documents are set in). The whole font, so anything typed can be drawn.
 * - Inside the PDF itself, for a font this computer does not have. A PDF usually carries only the
 *   letters it already uses, so a box whose text needs a letter that is not there falls back.
 *
 * The fallback, and the choice for anyone who wants something plain, are the three families every
 * PDF reader has built in: Helvetica, Times and Courier, named by look (sans, serif, mono). Each
 * named font also records which of the three it is closest to, which is what it falls back to.
 */

export type FontFamily = "sans" | "serif" | "mono";

export interface TextFont {
  /** The built-in family this is, or is closest to. */
  family: FontFamily;
  bold?: boolean;
  italic?: boolean;
  /** A document's own font, by its PostScript name without the subset tag ("Calibri-Bold"). */
  name?: string;
  /** How to show that name to a person ("Calibri Bold"). */
  label?: string;
}

export const FAMILIES: { id: FontFamily; label: string }[] = [
  { id: "sans", label: "Sans" },
  { id: "serif", label: "Serif" },
  { id: "mono", label: "Mono" },
];

const STACKS: Record<FontFamily, string> = {
  sans: "Helvetica, Arial, 'Liberation Sans', sans-serif",
  serif: "'Times New Roman', Times, 'Liberation Serif', serif",
  mono: "'Courier New', Courier, 'Liberation Mono', monospace",
};

/**
 * A PostScript name without its subset tag: "ABCDEF+Calibri-Bold" -> "Calibri-Bold". pdf-lib,
 * which Bode saves with, tags the end instead: "ArialMT-9742" -> "ArialMT".
 */
export const stripSubset = (name: string) => name.replace(/^[A-Z]{6}\+/, "").replace(/-\d{3,}$/, "");

/** A font name as a person would write it: "TimesNewRomanPS-BoldItalicMT" -> "Times New Roman Bold Italic". */
export function fontLabel(name: string): string {
  const [base, style = ""] = stripSubset(name).split(/[-,]/, 2);
  const spaced = (s: string) =>
    s
      .replace(/(PSMT|PS|MT)$/, "")
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .trim();
  const st = spaced(style).replace(/^(Regular|Roman|Normal|Book)$/i, "");
  return [spaced(base), st].filter(Boolean).join(" ");
}

/** Read a font's name the way a person would: what kind of letters, and how heavy. */
export function classifyFont(name: string, generic?: string): TextFont {
  const n = stripSubset(name).toLowerCase();
  const g = (generic ?? "").toLowerCase();
  let family: FontFamily = "sans";
  if (/courier|mono|consol|menlo|typewriter|lucidaconsole|inconsolata/.test(n) || g === "monospace")
    family = "mono";
  else if (
    /times|serif|georgia|garamond|roman|minion|cambria|palatino|book|baskerville|caslon|bodoni|didot|century|cmr|nimbusrom|tinos|merriweather|charter/.test(
      n.replace(/sans/g, ""),
    ) ||
    (g === "serif" && !/sans|arial|helvet|calibri|verdana|segoe|roboto/.test(n))
  )
    family = "serif";
  return {
    family,
    ...(/bold|black|heavy|semibold|demi|-bd\b|,bold/.test(n) ? { bold: true } : {}),
    ...(/italic|oblique|-it\b|,italic/.test(n) ? { italic: true } : {}),
  };
}

/** The same font in another weight or slant: "Calibri" made bold is "Calibri-Bold". */
export function restyle(font: TextFont, style: { bold?: boolean; italic?: boolean }, known: TextFont[]): TextFont {
  const next = { ...font, ...style };
  if (!font.name) return next;
  const base = stripSubset(font.name).split(/[-,]/)[0].replace(/(PSMT|PS|MT)$/, "");
  // One the document itself uses, if it has that style...
  const same = known.find(
    (k) =>
      k.name &&
      stripSubset(k.name).split(/[-,]/)[0].replace(/(PSMT|PS|MT)$/, "") === base &&
      !!k.bold === !!next.bold &&
      !!k.italic === !!next.italic,
  );
  if (same) return { ...same };
  // ...or the usual name for it, which finds the installed font.
  const suffix = `${next.bold ? "Bold" : ""}${next.italic ? "Italic" : ""}`;
  const name = suffix ? `${base}-${suffix}` : base;
  return { ...next, name, label: fontLabel(name) };
}

// --- Exact fonts: finding them, showing them, checking they can draw a text -------------------

interface Loaded {
  bytes: Uint8Array;
  /** Parsed, to ask which letters it has. */
  font: { hasGlyphForCodePoint: (cp: number) => boolean; directory?: { tables?: Record<string, unknown> } };
  /** The name it is registered under for the screen. */
  css: string;
}

const loading = new Map<string, Promise<Loaded | null>>();
const loaded = new Map<string, Loaded>();

/** Which exact fonts are ready to draw with. Components read this to redraw when one arrives. */
export const useExactFonts = create<{ ready: Record<string, true> }>(() => ({ ready: {} }));

/** Where the open document's bytes come from, to take fonts out of it. */
let pdfSource: (() => Promise<Uint8Array | null>) | null = null;

function parse(bytes: Uint8Array): Loaded["font"] | null {
  try {
    const f = fontkit.create(bytes) as unknown as Loaded["font"] & { numGlyphs?: number };
    // A font that cannot map a single letter is no use for typing in (a symbol font, or a PDF
    // font whose character map was left out).
    if (!f || typeof f.hasGlyphForCodePoint !== "function") return null;
    const anyLetter = [..."eaoinstrAEOINST0123456789"].some((c) => f.hasGlyphForCodePoint(c.codePointAt(0)!));
    return anyLetter ? f : null;
  } catch {
    return null;
  }
}

/** The installed font this name refers to, if there is one. */
async function fromSystem(font: TextFont): Promise<Uint8Array | null> {
  if (!font.name) return null;
  try {
    const family = stripSubset(font.name).split(/[-,]/)[0].replace(/(PSMT|PS|MT)$/, "");
    const raw = await invoke<ArrayBuffer | number[]>("system_font", {
      postscript: font.name,
      family,
      bold: !!font.bold,
      italic: !!font.italic,
    });
    const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : Uint8Array.from(raw ?? []);
    return bytes.length ? bytes : null;
  } catch {
    return null; // no backend (the browser build), or nothing installed by that name
  }
}

/**
 * The font program the PDF itself carries under this name, made usable for typing: when the PDF
 * left out its letter-to-glyph table, it is rebuilt from the PDF's own (see pdfFontRepair).
 */
export async function fromPdf(pdfBytes: Uint8Array, name: string): Promise<Uint8Array | null> {
  try {
    const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true, updateMetadata: false });
    const ctx = doc.context;
    const want = stripSubset(name);
    const dictAt = (v: unknown) => {
      const o = v instanceof PDFRef ? ctx.lookup(v) : v;
      return o instanceof PDFDict ? o : undefined;
    };
    const streamBytes = (v: unknown) => {
      const o = v instanceof PDFRef ? ctx.lookup(v) : v;
      return o instanceof PDFRawStream ? decodePDFRawStream(o).decode() : null;
    };
    for (const [, obj] of ctx.enumerateIndirectObjects()) {
      if (!(obj instanceof PDFDict) || obj.get(PDFName.of("Type")) !== PDFName.of("Font")) continue;
      // A composite font keeps its program one level down, in its descendant.
      const composite = obj.get(PDFName.of("Subtype")) === PDFName.of("Type0");
      const descendants = composite ? obj.lookup(PDFName.of("DescendantFonts")) : undefined;
      const cid = composite && descendants instanceof PDFArray ? dictAt(descendants.get(0)) : undefined;
      const fontDict = cid ?? obj;
      const descriptor = dictAt(fontDict.get(PDFName.of("FontDescriptor")));
      const fontName = descriptor?.get(PDFName.of("FontName"));
      if (!descriptor || !(fontName instanceof PDFName) || stripSubset(fontName.decodeText()) !== want) continue;

      // TrueType, or OpenType. Bare CFF and Type 1 programs are not fonts on their own.
      let program = streamBytes(descriptor.get(PDFName.of("FontFile2")));
      if (!program) {
        const ff3 = descriptor.get(PDFName.of("FontFile3"));
        const s3 = ff3 instanceof PDFRef ? ctx.lookup(ff3) : ff3;
        if (s3 instanceof PDFRawStream && s3.dict.get(PDFName.of("Subtype")) === PDFName.of("OpenType"))
          program = decodePDFRawStream(s3).decode();
      }
      if (!program) continue;
      // What it is called and how heavy, for the tables the PDF may have left out.
      const style = classifyFont(want);
      const styleName = [style.bold ? "Bold" : "", style.italic ? "Italic" : ""].join(" ").trim() || "Regular";
      const info = {
        family: fontLabel(want.split(/[-,]/)[0]),
        style: styleName,
        postscript: want,
        bold: !!style.bold,
        italic: !!style.italic,
      };
      if (parse(program)) return completeFont(program, info);

      // No usable letter table of its own: build one from the PDF's, for a composite TrueType font.
      if (!composite) continue;
      const toUnicode = streamBytes(obj.get(PDFName.of("ToUnicode")));
      if (!toUnicode) continue;
      const letters = parseToUnicode(new TextDecoder("latin1").decode(toUnicode));
      const gidMap = fontDict.get(PDFName.of("CIDToGIDMap"));
      const gidOf = parseCidToGid(gidMap instanceof PDFName ? null : streamBytes(gidMap));
      const map = new Map<number, number>();
      for (const [code, letter] of letters) {
        const gid = gidOf(code);
        if (gid > 0 && !map.has(letter)) map.set(letter, gid);
      }
      if (!map.size) continue;
      const repaired = completeFont(program, info, map);
      if (parse(repaired)) return repaired;
    }
  } catch {
    // An encrypted or damaged file: no font from it.
  }
  return null;
}

/**
 * Load a document font: from this computer, or failing that from the PDF. Remembered, and
 * registered with the page so text boxes can show it.
 */
export function loadExactFont(font: TextFont, source = pdfSource): Promise<Loaded | null> {
  const name = font.name;
  if (!name) return Promise.resolve(null);
  let p = loading.get(name);
  if (!p) {
    p = (async () => {
      let bytes = await fromSystem(font);
      let parsed = bytes ? parse(bytes) : null;
      if (!parsed) {
        const pdf = source ? await source() : null;
        bytes = pdf ? await fromPdf(pdf, name) : null;
        parsed = bytes ? parse(bytes) : null;
      }
      if (!bytes || !parsed) return null;
      const css = `bode-font-${name.replace(/[^A-Za-z0-9]/g, "")}`;
      const entry: Loaded = { bytes, font: parsed, css };
      if (typeof FontFace !== "undefined" && typeof document !== "undefined") {
        try {
          const face = new FontFace(css, new Uint8Array(bytes));
          await face.load();
          document.fonts.add(face);
        } catch {
          return null; // the browser will not draw it, so the screen could not match the file
        }
      }
      loaded.set(name, entry);
      useExactFonts.setState((s) => ({ ready: { ...s.ready, [name]: true } }));
      return entry;
    })();
    loading.set(name, p);
  }
  return p;
}

/** Whether a loaded font has every letter of `text`. */
function covers(entry: Loaded, text: string): boolean {
  for (const ch of text) {
    if (/\s/.test(ch)) continue;
    if (!entry.font.hasGlyphForCodePoint(ch.codePointAt(0)!)) return false;
  }
  return true;
}

/**
 * The exact font's bytes, if it is loaded and can draw all of `text`; otherwise null, and the box
 * uses its built-in family. Whether a CFF font: those are embedded whole rather than cut down.
 */
export function exactFontFor(font: TextFont | undefined, text: string): { bytes: Uint8Array; cff: boolean } | null {
  const entry = font?.name ? loaded.get(font.name) : undefined;
  if (!entry || !covers(entry, text)) return null;
  return { bytes: entry.bytes, cff: !!entry.font.directory?.tables?.["CFF "] };
}

/** The CSS for a font, as a text box draws it: the exact font when it can draw this text. */
export function cssFont(
  font: TextFont,
  text = "",
): {
  fontFamily: string;
  fontWeight: number;
  fontStyle: string;
} {
  const entry = font.name ? loaded.get(font.name) : undefined;
  if (entry && covers(entry, text))
    // The face is already the weight and slant it is: asking for bold again would thicken it.
    return { fontFamily: `"${entry.css}", ${STACKS[font.family]}`, fontWeight: 400, fontStyle: "normal" };
  return {
    fontFamily: STACKS[font.family],
    fontWeight: font.bold ? 700 : 400,
    fontStyle: font.italic ? "italic" : "normal",
  };
}

// --- The document's own fonts ------------------------------------------------------------------

interface TextItemLike {
  str?: string;
  fontName?: string;
}

/**
 * The fonts a document's text is set in, most-used first: the first is its body text, which is
 * what new writing should look like. Read from the first few pages.
 */
export async function documentFonts(doc: PdfDocument, pages = 3): Promise<TextFont[]> {
  const weight = new Map<string, { chars: number; generic?: string; page: number }>();
  for (let n = 1; n <= Math.min(pages, doc.numPages); n++) {
    const page = await doc.getPage(n);
    const content = await page.getTextContent();
    for (const item of content.items as TextItemLike[]) {
      if (!item.fontName || !item.str?.trim()) continue;
      const w = weight.get(item.fontName) ?? {
        chars: 0,
        generic: (content.styles as Record<string, { fontFamily?: string }>)[item.fontName]?.fontFamily,
        page: n,
      };
      w.chars += item.str.trim().length;
      weight.set(item.fontName, w);
    }
  }
  const ranked = [...weight].sort((a, b) => b[1].chars - a[1].chars).slice(0, 12);

  // A font's real name lives with the loaded font, which drawing the page loads. Usually that has
  // happened already; when not, the page's drawing instructions load it too.
  const out: TextFont[] = [];
  const seen = new Set<string>();
  for (const [id, info] of ranked) {
    const page = await doc.getPage(info.page);
    const named = (): string | null => {
      try {
        if (!page.commonObjs.has(id)) return null;
        return (page.commonObjs.get(id) as { name?: string } | null)?.name ?? null;
      } catch {
        return null;
      }
    };
    let name = named();
    if (!name) {
      try {
        await page.getOperatorList();
        name = named();
      } catch {
        // pdf.js's guess at the family is still something to go on.
      }
    }
    const font = fontFromPdf(name, info.generic);
    const key = font.name || `generic:${font.family}${font.bold ? "b" : ""}${font.italic ? "i" : ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(font);
  }
  return out;
}

/**
 * A text box font for text the PDF sets in the font called `name` ("ABCDEF+Calibri-Bold"), with
 * pdf.js's guess at its family (`generic`) to go on when the name says little or is missing.
 */
export function fontFromPdf(name: string | null | undefined, generic?: string): TextFont {
  const style = classifyFont(name ?? "", generic);
  const clean = name ? stripSubset(name) : "";
  return clean ? { ...style, name: clean, label: fontLabel(clean) } : style;
}

/** The font most of a document's text is set in. */
export async function documentFont(doc: PdfDocument, pages = 3): Promise<TextFont | null> {
  return (await documentFonts(doc, pages))[0] ?? null;
}

/** The open document's fonts, once worked out; empty before then, or when it has no text. */
export const useDocumentFont = create<{ font: TextFont | null; fonts: TextFont[] }>(() => ({
  font: null,
  fonts: [],
}));

let watching: PdfDocument | null = null;

/** Work out the fonts of `doc`, and load its main one, if it is not the one already known. */
export function watchDocumentFont(doc: PdfDocument | null, source?: () => Promise<Uint8Array | null>) {
  if (doc === watching) return;
  watching = doc;
  pdfSource = source ?? null;
  useDocumentFont.setState({ font: null, fonts: [] });
  if (!doc) return;
  documentFonts(doc).then(
    (fonts) => {
      if (watching !== doc) return;
      useDocumentFont.setState({ font: fonts[0] ?? null, fonts });
      // The main font is the one new boxes use: have it ready before anyone types.
      if (fonts[0]?.name) void loadExactFont(fonts[0]);
    },
    () => {},
  );
}

/** The font a new box is written in: the reader's choice, else the document's own. */
export function fontForNewText(chosen: TextFont | null): TextFont | undefined {
  return chosen ?? useDocumentFont.getState().font ?? undefined;
}

// --- Fonts installed on this computer -----------------------------------------------------------

export interface SystemFamily {
  family: string;
  faces: { postscript: string; bold: boolean; italic: boolean }[];
}

/** Every installed font family, once listed; null until then. */
export const useSystemFonts = create<{ families: SystemFamily[] | null }>(() => ({ families: null }));

let listing = false;

/** List the installed fonts, once. The font menu asks when it is first opened. */
export function loadSystemFonts() {
  if (listing) return;
  listing = true;
  invoke<SystemFamily[]>("list_fonts").then(
    (families) => useSystemFonts.setState({ families: Array.isArray(families) ? families : [] }),
    () => useSystemFonts.setState({ families: [] }),
  );
}

/** An installed family as a text box font, in the given style when it has that face. */
export function systemFont(fam: SystemFamily, style: { bold?: boolean; italic?: boolean } = {}): TextFont {
  const want = (f: SystemFamily["faces"][number]) => f.bold === !!style.bold && f.italic === !!style.italic;
  const face = fam.faces.find(want) ?? fam.faces.find((f) => !f.bold && !f.italic) ?? fam.faces[0];
  const look = classifyFont(fam.family);
  const suffix = [face.bold ? "Bold" : "", face.italic ? "Italic" : ""].join(" ").trim();
  return {
    family: look.family,
    ...(face.bold ? { bold: true } : {}),
    ...(face.italic ? { italic: true } : {}),
    name: face.postscript,
    label: suffix ? `${fam.family} ${suffix}` : fam.family,
  };
}

/** Every installed face as a font, for finding the bold or italic of one. */
export function systemFaces(families: SystemFamily[] | null): TextFont[] {
  return (families ?? []).flatMap((fam) => fam.faces.map((f) => systemFont(fam, f)));
}
