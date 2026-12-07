import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

/*
 * Choosing a colour: a swatch that opens a panel of presets, a dropper, and a colour wheel.
 *
 * The dropper is Bode's own. The one inside the system colour dialog does not work in the app's
 * window, and the colour wanted is nearly always one already on the page: the paper behind a
 * blank, the ink of a heading. So the dropper reads the page as drawn, with a loupe under the
 * pointer showing the colour that a click will take.
 */

export type Side = "bottom" | "top" | "left" | "right";

/**
 * Where a panel goes beside `anchor`, now that its size is known: centred on the anchor, away from
 * the bar's edge, and moved along as needed to stay inside the window.
 */
export function placeBeside(anchor: HTMLElement, panel: HTMLElement, side: Side, gap = 10): React.CSSProperties {
  const a = anchor.getBoundingClientRect();
  const w = panel.offsetWidth;
  const h = panel.offsetHeight;
  const M = 8;
  const clampX = (x: number) => Math.max(M, Math.min(x, window.innerWidth - w - M));
  const clampY = (y: number) => Math.max(M, Math.min(y, window.innerHeight - h - M));
  if (side === "bottom") return { left: clampX(a.left + a.width / 2 - w / 2), top: clampY(a.top - gap - h) };
  if (side === "top") return { left: clampX(a.left + a.width / 2 - w / 2), top: clampY(a.bottom + gap) };
  if (side === "left") return { left: clampX(a.right + gap), top: clampY(a.top + a.height / 2 - h / 2) };
  return { left: clampX(a.left - gap - w), top: clampY(a.top + a.height / 2 - h / 2) };
}

/** Close on Esc or on a press outside both the anchor and the panel. */
export function useDismiss(open: boolean, anchor: HTMLElement | null, panel: React.RefObject<HTMLElement | null>, onClose: () => void) {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent | TouchEvent) => {
      const t = e.target as Node;
      if (!anchor?.contains(t) && !panel.current?.contains(t)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    // mousedown rather than click, so a press outside also lands on whatever is underneath.
    document.addEventListener("mousedown", onDown);
    document.addEventListener("touchstart", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("touchstart", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, anchor, panel, onClose]);
}

const hex2 = (n: number) => n.toString(16).padStart(2, "0");

/** The colour drawn at a point of the screen: a page's pixels, or failing that an element's background. */
export function colorAt(x: number, y: number, skip: Element[] = []): string | null {
  for (const el of document.elementsFromPoint(x, y)) {
    if (skip.some((s) => s === el || s.contains(el))) continue;
    if (el instanceof HTMLCanvasElement) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      try {
        const ctx = el.getContext("2d");
        if (!ctx) continue;
        const px = Math.min(el.width - 1, Math.max(0, Math.floor(((x - r.left) * el.width) / r.width)));
        const py = Math.min(el.height - 1, Math.max(0, Math.floor(((y - r.top) * el.height) / r.height)));
        const [red, g, b, a] = ctx.getImageData(px, py, 1, 1).data;
        if (a === 0) continue; // a clear part of an overlay canvas: look underneath
        return `#${hex2(red)}${hex2(g)}${hex2(b)}`;
      } catch {
        continue;
      }
    }
    const bg = getComputedStyle(el).backgroundColor;
    const m = bg.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?/);
    if (m && (m[4] === undefined || Number(m[4]) > 0.5))
      return `#${hex2(Number(m[1]))}${hex2(Number(m[2]))}${hex2(Number(m[3]))}`;
  }
  return null;
}

/**
 * Pick a colour off the screen. Resolves with the colour clicked, or null on Esc or right-click.
 * A loupe follows the pointer showing the colour under it, so the click is never a guess.
 */
export function pickFromScreen(): Promise<string | null> {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    Object.assign(overlay.style, {
      position: "fixed",
      inset: "0",
      zIndex: "2147483646",
      cursor: "crosshair",
      background: "transparent",
    });
    const loupe = document.createElement("div");
    Object.assign(loupe.style, {
      position: "fixed",
      zIndex: "2147483647",
      pointerEvents: "none",
      display: "none",
      alignItems: "center",
      gap: "6px",
      padding: "4px 8px 4px 4px",
      borderRadius: "999px",
      background: "rgba(20,20,24,.85)",
      color: "#fff",
      font: "600 11px ui-monospace, monospace",
      boxShadow: "0 4px 16px rgba(0,0,0,.35)",
    });
    const dot = document.createElement("span");
    Object.assign(dot.style, {
      width: "26px",
      height: "26px",
      borderRadius: "50%",
      border: "2px solid #fff",
      display: "inline-block",
    });
    const text = document.createElement("span");
    loupe.append(dot, text);
    document.body.append(overlay, loupe);

    let current: string | null = null;
    const show = (x: number, y: number) => {
      current = colorAt(x, y, [overlay, loupe]);
      loupe.style.display = "flex";
      loupe.style.left = `${Math.min(x + 16, window.innerWidth - 120)}px`;
      loupe.style.top = `${Math.min(y + 16, window.innerHeight - 40)}px`;
      dot.style.background = current ?? "transparent";
      text.textContent = current ? current.toUpperCase() : "—";
    };
    const finish = (value: string | null) => {
      overlay.remove();
      loupe.remove();
      window.removeEventListener("keydown", onKey, true);
      resolve(value);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        finish(null);
      }
    };
    overlay.addEventListener("pointermove", (e) => show(e.clientX, e.clientY));
    overlay.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.button !== 0) return finish(null);
      show(e.clientX, e.clientY);
      finish(current);
    });
    overlay.addEventListener("contextmenu", (e) => e.preventDefault());
    window.addEventListener("keydown", onKey, true);
  });
}

/** General colours for ink, text and backgrounds. */
export const INK_PALETTE = [
  "#000000", "#4b5563", "#9ca3af", "#ffffff",
  "#ef4444", "#f97316", "#eab308", "#22c55e",
  "#06b6d4", "#3b82f6", "#8b5cf6", "#ec4899",
];

const DropperIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="m14 7 3 3" />
    <path d="M5 19l-1 1" />
    <path d="M17.5 3.5a2.1 2.1 0 0 1 3 3L18 9l-3-3z" />
    <path d="M15 6 6 15l-1 4 4-1 9-9" />
  </svg>
);

/** The panel: presets, the dropper, a colour wheel, and (for backgrounds) none. */
export function ColorPanel({
  anchorEl,
  side,
  value,
  palette = INK_PALETTE,
  onChange,
  onClose,
}: {
  anchorEl: HTMLElement | null;
  side: Side;
  value: string;
  palette?: string[];
  onChange: (c: string) => void;
  onClose: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<React.CSSProperties>({});
  const [picking, setPicking] = useState(false);
  useLayoutEffect(() => {
    if (anchorEl && panel.current) setPos(placeBeside(anchorEl, panel.current, side));
  }, [anchorEl, side]);
  useDismiss(!picking, anchorEl, panel, onClose);

  const dropper = async () => {
    setPicking(true);
    const c = await pickFromScreen();
    setPicking(false);
    if (c) onChange(c);
  };

  if (picking) return null; // out of the way of the page being picked from

  return createPortal(
    <div
      ref={panel}
      style={{ ...pos, visibility: "left" in pos ? "visible" : "hidden" }}
      className="glass animate-fade-in fixed z-50 rounded-xl border border-border bg-surface p-2 shadow-2xl"
    >
      <div className="grid grid-cols-4 gap-1.5">
        {palette.map((c) => {
          const on = c.toLowerCase() === value.toLowerCase();
          return (
            <button
              key={c}
              title={c}
              onClick={() => onChange(c)}
              style={{ background: c }}
              className={`h-7 w-7 rounded-full border-2 shadow-inner ${on ? "border-accent" : "border-black/10"}`}
            />
          );
        })}
      </div>
      <div className="mt-2 flex flex-col gap-0.5">
        <button
          onClick={dropper}
          className="flex items-center gap-2 rounded-lg px-1.5 py-1.5 text-left text-xs text-text hover-tint"
        >
          <span className="flex h-5 w-5 shrink-0 items-center justify-center text-muted">
            <DropperIcon />
          </span>
          Pick from page
        </button>
        <label className="flex cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1.5 text-xs text-text hover-tint">
          <span
            className="h-5 w-5 shrink-0 rounded-full border border-black/10 shadow-inner"
            style={{
              // A colour wheel, so "anything else" reads as a choice rather than as one more swatch.
              background: "conic-gradient(#f87171, #fbbf24, #a3e635, #34d399, #22d3ee, #818cf8, #e879f9, #f87171)",
            }}
          />
          Custom…
          <input type="color" value={value} onChange={(e) => onChange(e.target.value)} className="sr-only" />
        </label>
      </div>
    </div>,
    document.body,
  );
}

/** A round swatch showing a colour; pressing it opens the panel to change it. */
export function ColorSwatch({
  value,
  onChange,
  title,
  side,
  palette,
}: {
  value: string;
  onChange: (c: string) => void;
  title: string;
  side: Side;
  palette?: string[];
}) {
  const btn = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        ref={btn}
        title={title}
        aria-label={title}
        onClick={() => setOpen((o) => !o)}
        className="h-7 w-7 shrink-0 cursor-pointer rounded-full border-2 border-white/30 shadow-inner"
        style={{ background: value }}
      />
      {open && (
        <ColorPanel
          anchorEl={btn.current}
          side={side}
          value={value}
          palette={palette}
          onChange={onChange}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
