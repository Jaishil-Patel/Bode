import { useEffect, useMemo, useState } from "react";
import { useViewer } from "../store/viewerStore";
import { useSettings } from "../settings/useSettings";
import { useAnnotations, type Annotation } from "../annotations/useAnnotations";
import { hasAcroForm } from "../pdf/formFields";
import { centreInside, pageSlots, useFormMode, type SlotRef } from "./useFormMode";
import type { DetectedSlot } from "../pdf/detectFields";
import { IconCheck, IconChevronDown, IconChevronUp, IconClose, IconForm } from "../components/icons";

/*
 * The bar along the bottom while a form is being filled in, and the suggestion to start.
 *
 * Filling a form is a job with an end: so the bar says how far along it is ("12 of 158"), and its
 * one big button goes to the next blank nobody has answered yet, on whatever page that is. Done
 * leaves fill mode; the answers stay where they were typed.
 *
 * Before that, a flat PDF that looks like a form says so, once, with the button to start. A PDF
 * with real form fields needs no suggestion: its fields are live the moment it opens.
 */

/** Read at most this many pages to list a form's blanks. A form is rarely longer than a few. */
const MAX_PAGES = 60;
/**
 * A first page is a form worth suggesting fill mode for when it has this many blanks, and at least
 * a few that could only be blanks. Text with room after it in a table cell is a label and its
 * answer space on a form, but just as much a filled-in invoice; tick boxes, lines to write on,
 * empty boxes and rows of character boxes are not.
 */
const SUGGEST_AT = 8;
const SUGGEST_UNMISTAKABLE = 3;

export function unmistakable(s: DetectedSlot): boolean {
  // Dot leaders are left out too: a table of contents is full of them.
  return s.kind === "checkbox" || !!s.empty || !["cell", "gap", "leader"].includes(s.source);
}

const GLASS =
  "glass rounded-full border border-white/15 shadow-2xl ring-1 ring-black/5 backdrop-blur-2xl backdrop-saturate-150";

const BAR_POS: React.CSSProperties = {
  bottom: "calc(env(safe-area-inset-bottom) + 1.25rem)",
  left: "50%",
  transform: "translateX(-50%)",
  background: "var(--glass-fill)",
};

/** Whether a blank has an answer: its own, or a text box or signature someone put on it. */
function isFilled(ref: SlotRef, annos: Annotation[]): boolean {
  return annos.some((a) => {
    if (a.pageIndex !== ref.pageIndex) return false;
    if (a.type === "text") {
      if (a.formSlot === ref.slot.key) return a.text.trim() !== "";
      return centreInside(ref.slot.rect, { x: a.x, y: a.y, w: a.w, h: a.h ?? a.fontSize * 1.4 }) && a.text.trim() !== "";
    }
    if (a.type === "signature") return centreInside(ref.slot.rect, a);
    return false;
  });
}

export default function FormBar() {
  const doc = useViewer((s) => s.doc);
  const pages = useViewer((s) => s.pages);
  const filePath = useViewer((s) => s.filePath);
  const docKey = useSettings((s) => (filePath ? s.docKey(filePath) : null));
  const annos = useAnnotations((s) => (docKey ? s.byFile[docKey] : undefined));
  const { active, order, complete, setOrder, setActive, dismissed, dismiss, focusSlot } = useFormMode();

  // Whether the PDF carries a real form: then its own fields are what gets filled.
  const [acro, setAcro] = useState<boolean | null>(null);
  useEffect(() => {
    setAcro(null);
    if (!doc) return;
    let cancelled = false;
    hasAcroForm(doc).then((v) => !cancelled && setAcro(v), () => !cancelled && setAcro(false));
    return () => {
      cancelled = true;
    };
  }, [doc]);

  // A new document starts out of fill mode, with nothing listed.
  useEffect(() => {
    setActive(false);
    setOrder([], false);
  }, [doc, setActive, setOrder]);

  // In fill mode, list every blank, page by page, so Tab and "next blank" can cross pages.
  useEffect(() => {
    if (!active || !doc || acro !== false) return;
    let cancelled = false;
    (async () => {
      const found: SlotRef[] = [];
      const n = Math.min(pages.length, MAX_PAGES);
      for (let i = 0; i < n; i++) {
        const slots = await pageSlots(doc, pages[i].srcPage, i, pages[i].rotation);
        if (cancelled) return;
        for (const slot of slots) found.push({ pageIndex: i, slot });
        setOrder([...found], i === n - 1);
      }
      if (n === 0) setOrder([], true);
    })();
    return () => {
      cancelled = true;
    };
  }, [active, doc, pages, acro, setOrder]);

  // Out of fill mode: does the first page look like a form? Asked once the document has settled.
  const [looksLikeForm, setLooksLikeForm] = useState(false);
  useEffect(() => {
    setLooksLikeForm(false);
    if (!doc || active || acro !== false || !pages.length) return;
    if (docKey && dismissed.has(docKey)) return;
    let cancelled = false;
    const t = window.setTimeout(() => {
      pageSlots(doc, pages[0].srcPage, 0, pages[0].rotation).then((slots) => {
        if (!cancelled)
          setLooksLikeForm(slots.length >= SUGGEST_AT && slots.filter(unmistakable).length >= SUGGEST_UNMISTAKABLE);
      });
    }, 900);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
  }, [doc, pages, active, acro, docKey, dismissed]);

  // Esc, with the cursor not in a blank, leaves fill mode.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return;
      if (useViewer.getState().search.open) return; // Esc closes the find bar first
      setActive(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, setActive]);

  const filled = useMemo(() => order.map((r) => isFilled(r, annos ?? [])), [order, annos]);
  const done = filled.filter(Boolean).length;

  if (!doc) return null;

  if (!active) {
    if (!looksLikeForm) return null;
    return (
      <div
        className={`${GLASS} animate-fade-in fixed z-40 flex items-center gap-1 py-1 pl-3 pr-1 text-sm text-text`}
        style={BAR_POS}
        role="status"
      >
        <IconForm />
        <span className="ml-1 mr-2 whitespace-nowrap">This looks like a form</span>
        <button
          onClick={() => {
            setActive(true);
            setLooksLikeForm(false);
          }}
          className="whitespace-nowrap rounded-full bg-accent px-3 py-1.5 text-sm font-medium text-white hover:opacity-90"
        >
          Fill it in
        </button>
        <button
          onClick={() => {
            if (docKey) dismiss(docKey);
            setLooksLikeForm(false);
          }}
          title="Not now"
          aria-label="Not now"
          className="flex h-8 w-8 items-center justify-center rounded-full text-muted hover:bg-surface-2"
        >
          <IconClose />
        </button>
      </div>
    );
  }

  /** Go to a blank: bring its page up if it is elsewhere, and put the cursor in it. */
  const goTo = (i: number) => {
    const ref = order[i];
    if (!ref) return;
    focusSlot({ pageIndex: ref.pageIndex, key: ref.slot.key });
    // A page far off is not mounted, so its blank cannot take the cursor until it scrolls in.
    if (!document.querySelector(`[data-page="${ref.pageIndex + 1}"] [data-form-slot]`))
      useViewer.getState().goToPage(ref.pageIndex + 1);
  };

  /** Index of the blank the cursor was last in, or -1. */
  const currentIndex = () => {
    const cur = useFormMode.getState().current;
    return cur ? order.findIndex((o) => o.pageIndex === cur.pageIndex && o.slot.key === cur.key) : -1;
  };

  /** The next blank with no answer after the current one, wrapping round to the start. */
  const nextEmpty = (dir: 1 | -1) => {
    if (!order.length) return;
    const from = currentIndex();
    for (let k = 1; k <= order.length; k++) {
      const i = (((from < 0 && dir === 1 ? -1 : from) + dir * k) % order.length + order.length) % order.length;
      if (!filled[i]) return goTo(i);
    }
  };

  const total = order.length;
  const remaining = total - done;
  const btn = "flex h-8 items-center gap-1 rounded-full px-3 text-sm hover:bg-surface-2";

  return (
    <div
      className={`${GLASS} animate-fade-in fixed z-40 flex items-center gap-1 p-1 text-sm text-text`}
      style={BAR_POS}
      role="toolbar"
      aria-label="Fill form"
      // Clicks here must not pull the cursor out of the blank it is in.
      onMouseDown={(e) => {
        if ((e.target as HTMLElement).closest("button")) e.preventDefault();
      }}
    >
      <span className="flex items-center gap-2 pl-2 pr-1">
        <IconForm />
        {acro ? (
          <span className="whitespace-nowrap">Click a field to fill it in</span>
        ) : (
          <span className="whitespace-nowrap tabular-nums" title={complete ? undefined : "Still reading pages"}>
            {total === 0 && complete ? "No blanks found" : `${done} of ${total}${complete ? "" : "…"} filled`}
          </span>
        )}
      </span>
      {!acro && total > 0 && (
        <>
          <span className="mx-1 h-5 w-px bg-border" />
          <button onClick={() => nextEmpty(-1)} title="Previous empty blank" aria-label="Previous empty blank" className={btn}>
            <IconChevronUp />
          </button>
          <button
            onClick={() => nextEmpty(1)}
            disabled={remaining === 0}
            title="Next empty blank (Tab moves one blank at a time)"
            className="flex h-8 items-center gap-1 whitespace-nowrap rounded-full bg-accent px-3 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50"
          >
            {remaining === 0 ? "All filled" : "Next blank"}
            {remaining > 0 && <IconChevronDown />}
          </button>
        </>
      )}
      <span className="mx-1 h-5 w-px bg-border" />
      <button onClick={() => setActive(false)} title="Done (Esc)" className={btn}>
        <IconCheck />
        Done
      </button>
    </div>
  );
}
