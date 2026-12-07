import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  cssFont,
  FAMILIES,
  fontLabel,
  loadSystemFonts,
  systemFont,
  useExactFonts,
  useSystemFonts,
  type TextFont,
} from "../annotations/fonts";
import { placeBeside, useDismiss, type Side } from "./ColorPicker";

/*
 * Choosing a text box's font.
 *
 * A button that shows the font by name, in that font, and opens a panel to search and pick from:
 * matching the document (the default), the fonts the document itself uses, the three built into
 * every PDF reader, and every font installed on this computer. Each is listed in its own letters,
 * so choosing is looking rather than reading names.
 */

const label = (f: TextFont) => f.label ?? FAMILIES.find((x) => x.id === f.family)?.label ?? f.family;

/** CSS to show a font's name in that font: by its installed name, else as the box would draw it. */
function preview(f: TextFont, installedFamily?: string): React.CSSProperties {
  const drawn = cssFont(f);
  if (installedFamily) return { fontFamily: `'${installedFamily}', ${drawn.fontFamily}` };
  // A document font is usually installed under its family name ("Calibri"); try that first.
  const family = f.name ? fontLabel(f.name.split(/[-,]/)[0]) : "";
  return {
    fontFamily: family ? `'${family}', ${drawn.fontFamily}` : drawn.fontFamily,
    fontWeight: f.bold ? 700 : 400,
    fontStyle: f.italic ? "italic" : "normal",
  };
}

const same = (a: TextFont | null, b: TextFont | null) =>
  !!a && !!b && (a.name || b.name ? a.name === b.name : a.family === b.family);

const Check = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} aria-hidden>
    <path d="M5 12l5 5L20 7" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

export default function FontPicker({
  value,
  docFont,
  docFonts,
  onChange,
  side,
  vertical,
}: {
  /** The font picked; null for "match the document". */
  value: TextFont | null;
  docFont: TextFont | null;
  docFonts: TextFont[];
  onChange: (f: TextFont | null) => void;
  side: Side;
  vertical: boolean;
}) {
  const btn = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [pos, setPos] = useState<React.CSSProperties>({});
  const families = useSystemFonts((s) => s.families);
  useExactFonts((s) => s.ready); // redraw names once their fonts load

  useLayoutEffect(() => {
    if (!open) return setPos({}); // placed afresh next time it opens
    if (!btn.current || !panel.current) return;
    setPos(placeBeside(btn.current, panel.current, side));
    loadSystemFonts();
  }, [open, side]);
  // Ready to type a name the moment it shows (not before: a hidden box cannot take the cursor).
  const placed = "left" in pos;
  useEffect(() => {
    if (open && placed) search.current?.focus();
  }, [open, placed]);
  useDismiss(open, btn.current, panel, () => setOpen(false));

  const shown = value ?? docFont;
  const q = query.trim().toLowerCase();
  const match = (text: string) => !q || text.toLowerCase().includes(q);

  const docNamed = docFonts.filter((f) => f.name && match(label(f)));
  const builtIn = FAMILIES.filter((f) => match(f.label));
  const installed = useMemo(() => (families ?? []).filter((f) => match(f.family)), [families, q]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (f: TextFont | null) => {
    onChange(f);
    setOpen(false);
    setQuery("");
  };

  const row = (key: string, text: string, style: React.CSSProperties, on: boolean, onPick: () => void, hint?: string) => (
    <button
      key={key}
      onClick={onPick}
      className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors hover:bg-surface-2 ${
        on ? "text-accent" : "text-text"
      }`}
      style={{ contentVisibility: "auto", containIntrinsicSize: "auto 32px" }}
    >
      <span className="min-w-0 flex-1 truncate" style={style}>
        {text}
      </span>
      {hint && <span className="shrink-0 text-[11px] text-muted">{hint}</span>}
      <span className="w-3.5 shrink-0">{on && <Check />}</span>
    </button>
  );

  const heading = (text: string) => (
    <div className="px-2 pb-1 pt-2 text-[11px] font-medium uppercase tracking-wide text-muted">{text}</div>
  );

  return (
    <>
      <button
        ref={btn}
        title={`Font: ${shown ? label(shown) : "Match document"}`}
        aria-label="Font"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={`flex h-7 shrink-0 items-center gap-1 rounded-full border border-white/15 bg-black/10 text-xs text-text transition-colors hover:bg-white/10 ${
          vertical ? "w-8 justify-center" : "max-w-36 px-2.5"
        }`}
      >
        <span className="truncate" style={shown ? preview(shown) : undefined}>
          {vertical ? "Aa" : shown ? label(shown) : "Match document"}
        </span>
        {!vertical && (
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} className="shrink-0 text-muted" aria-hidden>
            <path d="M6 9l6 6 6-6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
      </button>
      {open &&
        createPortal(
          <div
            ref={panel}
            style={{ ...pos, visibility: "left" in pos ? "visible" : "hidden" }}
            className="glass animate-fade-in fixed z-50 flex h-[min(26rem,70vh)] w-64 flex-col overflow-hidden rounded-xl border border-border bg-surface shadow-2xl"
          >
            <div className="border-b border-border p-2">
              <input
                ref={search}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== "Enter") return;
                  // Enter takes the first font that matches.
                  if (docNamed[0]) pick({ ...docNamed[0] });
                  else if (builtIn[0]) pick({ family: builtIn[0].id });
                  else if (installed[0]) pick(systemFont(installed[0]));
                }}
                placeholder="Search fonts"
                spellCheck={false}
                className="w-full rounded-lg border border-border bg-surface-2 px-2.5 py-1.5 text-sm text-text outline-none placeholder:text-muted focus:border-accent"
              />
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-1">
              {!q &&
                row(
                  "auto",
                  "Match document",
                  {},
                  value === null,
                  () => pick(null),
                  docFont ? label(docFont) : undefined,
                )}
              {docNamed.length > 0 && heading("In this document")}
              {docNamed.map((f) => row(`doc:${f.name}`, label(f), preview(f), value !== null && same(value, f), () => pick({ ...f })))}
              {builtIn.length > 0 && heading("Built in")}
              {builtIn.map((f) =>
                row(
                  f.id,
                  f.label,
                  { fontFamily: cssFont({ family: f.id }).fontFamily },
                  value !== null && !value.name && value.family === f.id,
                  () => pick({ family: f.id, bold: shown?.bold, italic: shown?.italic }),
                ),
              )}
              {heading("On this computer")}
              {families === null ? (
                <div className="px-2 py-1.5 text-xs text-muted">Listing fonts…</div>
              ) : installed.length === 0 ? (
                <div className="px-2 py-1.5 text-xs text-muted">{q ? "No fonts match" : "None found"}</div>
              ) : (
                installed.map((fam) =>
                  row(
                    `sys:${fam.family}`,
                    fam.family,
                    preview({ family: "sans" }, fam.family),
                    value !== null && !!value.name && fam.faces.some((f) => f.postscript === value.name),
                    () => pick(systemFont(fam, { bold: shown?.bold, italic: shown?.italic })),
                  ),
                )
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
