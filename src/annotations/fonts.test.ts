import { describe, expect, it, vi } from "vitest";
import { PDFDocument, StandardFonts } from "pdf-lib";

vi.mock("../pdf/pdfWorker", () => ({ pdfjs: {} }));
import { classifyFont, documentFont, fontFromPdf, fontLabel, fromPdf, restyle } from "./fonts";
import fontkit from "@pdf-lib/fontkit";
import { standardFontOf } from "../pdf/exportPdf";

vi.mock("@tauri-apps/api/core", () => ({ invoke: async () => null }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: async () => null }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));

describe("classifyFont", () => {
  it.each([
    ["ABCDEF+TimesNewRomanPSMT", undefined, { family: "serif" }],
    ["Garamond-Bold", undefined, { family: "serif", bold: true }],
    ["ArialMT", undefined, { family: "sans" }],
    ["Calibri-BoldItalic", undefined, { family: "sans", bold: true, italic: true }],
    ["OpenSans-Regular", "serif", { family: "sans" }], // "sans" in the name beats a wrong guess
    ["CourierNewPSMT", undefined, { family: "mono" }],
    ["", "serif", { family: "serif" }], // no name: pdf.js's own guess at the family
    ["Helvetica-Oblique", undefined, { family: "sans", italic: true }],
  ])("%s reads as %j", (name, generic, want) => {
    expect(classifyFont(name, generic)).toEqual(want);
  });
});

describe("standardFontOf", () => {
  it("maps every choice onto a font a saved PDF can carry", () => {
    expect(standardFontOf({ family: "serif" })).toBe(StandardFonts.TimesRoman);
    expect(standardFontOf({ family: "sans", bold: true })).toBe(StandardFonts.HelveticaBold);
    expect(standardFontOf({ family: "mono", bold: true, italic: true })).toBe(StandardFonts.CourierBoldOblique);
    expect(standardFontOf({ family: "serif", italic: true })).toBe(StandardFonts.TimesRomanItalic);
  });
});

describe("documentFont", () => {
  it("picks the font most of the text is set in, not the heading's", async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([400, 400]);
    const heading = await pdf.embedFont(StandardFonts.HelveticaBold);
    const body = await pdf.embedFont(StandardFonts.TimesRoman);
    page.drawText("Application", { x: 20, y: 370, size: 18, font: heading });
    for (let i = 0; i < 6; i++)
      page.drawText("The quick brown fox jumps over the lazy dog.", { x: 20, y: 330 - i * 16, size: 10, font: body });
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const doc = await pdfjs.getDocument({ data: await pdf.save() }).promise;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(await documentFont(doc as any)).toEqual({ family: "serif", name: "Times-Roman", label: "Times" });
  });
});

describe("fontLabel", () => {
  it.each([
    ["ABCDEF+TimesNewRomanPS-BoldItalicMT", "Times New Roman Bold Italic"],
    ["ArialMT", "Arial"],
    ["Calibri-Bold", "Calibri Bold"],
    ["Arial,Bold", "Arial Bold"],
    ["Georgia", "Georgia"],
    ["Times-Roman", "Times"],
  ])("%s is shown as %s", (name, label) => expect(fontLabel(name)).toBe(label));
});

describe("restyle", () => {
  const calibri = { family: "sans" as const, name: "Calibri", label: "Calibri" };
  it("takes the document's own bold when it has one", () => {
    const bold = { family: "sans" as const, bold: true, name: "Calibri-Bold", label: "Calibri Bold" };
    expect(restyle(calibri, { bold: true }, [calibri, bold])).toEqual(bold);
  });
  it("otherwise names the style so the installed font can be found", () => {
    expect(restyle(calibri, { bold: true, italic: true }, [calibri])).toMatchObject({
      name: "Calibri-BoldItalic",
      bold: true,
      italic: true,
    });
    expect(restyle({ family: "serif" }, { italic: true }, [])).toEqual({ family: "serif", italic: true });
  });
});

// Node's fs, without type declarations for it in this project.
const fsName = "node:fs";
const fs = (await import(/* @vite-ignore */ fsName)) as {
  readFileSync: (p: string) => Uint8Array;
  existsSync: (p: string) => boolean;
};
const { readFileSync, existsSync } = fs;

const ARIAL = "C:/Windows/Fonts/arial.ttf";
describe.skipIf(!existsSync(ARIAL))("fonts carried in a PDF", () => {
  it("are taken back out of it, cut down to what the document used", async () => {
    const pdf = await PDFDocument.create();
    pdf.registerFontkit(fontkit);
    const arial = await pdf.embedFont(readFileSync(ARIAL), { subset: true });
    pdf.addPage([200, 200]).drawText("Hello", { x: 10, y: 100, size: 12, font: arial });
    const bytes = await pdf.save();
    const out = await fromPdf(bytes, "ABCDEF+ArialMT");
    expect(out).not.toBeNull();
    const f = fontkit.create(out!);
    expect(f.hasGlyphForCodePoint("H".codePointAt(0)!)).toBe(true);
    expect(await fromPdf(bytes, "Calibri")).toBeNull();
  });
});

describe("fontFromPdf", () => {
  it("names the exact font a run of text is set in, without its subset tag", () => {
    expect(fontFromPdf("ABCDEF+Calibri-Bold", "sans-serif")).toEqual({
      family: "sans",
      bold: true,
      name: "Calibri-Bold",
      label: "Calibri Bold",
    });
    expect(fontFromPdf("TimesNewRomanPS-ItalicMT")).toMatchObject({ family: "serif", italic: true, name: "TimesNewRomanPS-ItalicMT" });
  });

  it("falls back to pdf.js's guess at the family when the name is unknown", () => {
    expect(fontFromPdf(undefined, "monospace")).toEqual({ family: "mono" });
    expect(fontFromPdf("", "serif").name).toBeUndefined();
  });
});
