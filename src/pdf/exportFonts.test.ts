import { describe, expect, it, vi } from "vitest";
import { PDFDocument } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";

/*
 * Saving text boxes in a document's own font, end to end: a PDF carrying a cut-down font this
 * computer does not have, boxes written in it, and the saved file read back.
 */

let source: Uint8Array;
let written: Uint8Array | null = null;
vi.mock("../platform/files", () => ({
  readPdfBytes: async () => source,
  writePdfBytes: async (_: string, b: Uint8Array) => {
    written = b;
  },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: async () => "C:/out.pdf" }));
// What this computer "has installed": nothing, unless a test says otherwise.
let installed: Uint8Array | null = null;
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async () => (installed ? installed.slice().buffer : new ArrayBuffer(0)),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("./pdfWorker", () => ({ pdfjs: {} }));

const fsName = "node:fs";
const { readFileSync, existsSync } = (await import(/* @vite-ignore */ fsName)) as {
  readFileSync: (p: string) => Uint8Array;
  existsSync: (p: string) => boolean;
};
const GEORGIA = "C:/Windows/Fonts/georgia.ttf";

/** The PostScript names of the fonts the first page's text is drawn in. */
async function fontsUsed(bytes: Uint8Array): Promise<string[]> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({ data: bytes }).promise;
  const page = await doc.getPage(1);
  await page.getOperatorList();
  const text = await page.getTextContent();
  return (text.items as { fontName: string; str: string }[])
    .filter((i) => i.str.trim())
    .map((i) => `${i.str}=${(page.commonObjs.get(i.fontName) as { name: string }).name}`);
}

describe.skipIf(!existsSync(GEORGIA))("saving in a document's own font", () => {
  it("embeds the font from the PDF, and falls back for letters it does not carry", async () => {
    const src = await PDFDocument.create();
    src.registerFontkit(fontkit);
    const georgia = await src.embedFont(readFileSync(GEORGIA), { subset: true });
    src.addPage([400, 200]).drawText("Dear Sir, thank you.", { x: 20, y: 150, size: 12, font: georgia });
    source = await src.save();

    installed = null; // the font has to come out of the PDF
    const font = { family: "serif" as const, name: "Georgia", label: "Georgia" };
    const { exportAnnotatedPdf } = await import("./exportPdf");
    await exportAnnotatedPdf("C:/in.pdf", [
      // Every letter is in the document's text, so the cut-down font has them.
      { id: "a", pageIndex: 0, type: "text", color: "#000000", x: 20, y: 80, w: 300, fontSize: 12, text: "Dear thank you", font },
      // "Q" and "z" are not: this box falls back to the built-in serif.
      { id: "b", pageIndex: 0, type: "text", color: "#000000", x: 20, y: 120, w: 300, fontSize: 12, text: "Quiz", font },
    ] as never);

    const used = await fontsUsed(written!);
    expect(used.find((u) => u.startsWith("Dear thank you="))).toMatch(/Georgia/);
    expect(used.find((u) => u.startsWith("Quiz="))).toMatch(/Times/);
  });

  it("uses the installed font, which has every letter, when this computer has it", async () => {
    installed = readFileSync(GEORGIA);
    const src = await PDFDocument.create();
    src.addPage([400, 200]);
    source = await src.save();
    // A name the font module has not loaded yet, so it is looked up afresh.
    const font = { family: "serif" as const, name: "Georgia-Installed", label: "Georgia" };
    const { exportAnnotatedPdf } = await import("./exportPdf");
    await exportAnnotatedPdf("C:/in.pdf", [
      { id: "q", pageIndex: 0, type: "text", color: "#000000", x: 20, y: 80, w: 300, fontSize: 12, text: "Quiz", font },
    ] as never);
    expect((await fontsUsed(written!))[0]).toMatch(/^Quiz=.*Georgia/);
  });
});
