import { useEffect, useMemo, useRef, useState } from "react";
import { cssFont, useDocumentFont, useExactFonts } from "../annotations/fonts";
import type { PdfDocument } from "./pdfWorker";
import { readFormFields, type FieldRect, type FormField } from "./formFields";
import type { DetectedSlot } from "./detectFields";
import { centreInside, pageSlots, useFormMode } from "../forms/useFormMode";
import { useViewer } from "../store/viewerStore";
import type { TextAnno } from "../annotations/useAnnotations";
import { useFormValues } from "../forms/useFormValues";
import { useSettings } from "../settings/useSettings";
import { newId, useAnnotations } from "../annotations/useAnnotations";
import { fitInside, useSignatureAspect } from "../annotations/signature";

/*
 * The fillable layer over a page.
 *
 * A PDF that carries a real form already knows where every box is, what kind it is, what it is
 * called and whether it has to be answered — so this puts a real input on each one and gets out of
 * the way. A flat form or a scan knows none of that, so in fill mode (forms/useFormMode) the
 * blanks `detectFields` finds become inputs of their own: click one and type, Tab to the next.
 *
 * What is typed into a blank is not some third kind of thing: it is an ordinary text annotation,
 * sized to the blank and flagged with its key, so it saves, undoes and syncs like any text box.
 * While fill mode is on, the blank's input shows it and the text box steps aside; afterwards it
 * is a text box like any other, to move, resize or delete.
 *
 * What pdf.js still paints, and what this has to draw
 * --------------------------------------------------
 * With `AnnotationMode.ENABLE_FORMS`, pdf.js returns an empty operator list for a widget — leaving
 * the canvas bare for an HTML layer like this one — but only for the ones it expects that layer to
 * own. Read-only fields (`hasOwnCanvas`), push buttons (`hasOwnCanvas`) and signature fields
 * (excluded by name) keep being painted exactly as the author drew them. So this layer renders
 * controls for editable fields only; the rest are already on screen and are left alone, apart from
 * a click target over a signature field.
 *
 * Geometry is in display space (PDF points at scale 1, top-left origin), the same space
 * annotations use — so drawing at the current zoom is a multiply by `scale`, and a signature
 * dropped into a signature field needs no conversion at all. Fields are read once per page and
 * projected in a memo, never re-read on zoom: re-fetching mid-keystroke would throw away focus
 * and the caret.
 */

interface Props {
  doc: PdfDocument;
  /** 1-based SOURCE page — fields belong to the page in the file, like links do. */
  pageNumber: number;
  /** 0-based VISIBLE index, which is the space annotations and slot keys count in. */
  pageIndex: number;
  scale: number;
  filePath: string;
  /** Extra rotation the viewer applies to this page. */
  rotation?: number;
}

/** Fields that are ours to draw. The rest are already painted on the canvas. */
const isEditable = (f: FormField) =>
  !f.readOnly && f.kind !== "button" && f.kind !== "signature";

const px = (rect: FieldRect, scale: number) => ({
  left: rect.x * scale,
  top: rect.y * scale,
  width: rect.w * scale,
  height: rect.h * scale,
});

/** Field chrome: enough tint to find the blanks at a glance, not enough to fight the page. */
const FILLABLE_BG = "color-mix(in srgb, var(--accent-ink) 9%, transparent)";
const FILLABLE_BORDER = "color-mix(in srgb, var(--accent-ink) 38%, transparent)";
/** A required field nobody has answered yet. Amber reads on every theme, light or dark. */
const REQUIRED_BORDER = "#f59e0b";

export default function FormLayer({
  doc,
  pageNumber,
  pageIndex,
  scale,
  filePath,
  rotation = 0,
}: Props) {
  const docKey = useSettings((s) => s.docKey(filePath));
  const values = useFormValues((s) => s.byFile[docKey]);
  const setValue = useFormValues((s) => s.setValue);
  const docFont = useDocumentFont((s) => s.font);
  useExactFonts((s) => (docFont?.name ? s.ready[docFont.name] : undefined)); // redraw once it loads
  const tool = useAnnotations((s) => s.tool);
  const filling = useFormMode((s) => s.active);
  const focus = useFormMode((s) => s.focus);
  const signatureDataUrl = useAnnotations((s) => s.signatureDataUrl);
  const signatureAspect = useSignatureAspect(signatureDataUrl);

  const annotations = useAnnotations((s) => s.byFile[docKey]);

  const [fields, setFields] = useState<FormField[]>([]);
  const [slots, setSlots] = useState<DetectedSlot[]>([]);

  // Read the page's real fields once. Deliberately not keyed on `scale`.
  useEffect(() => {
    let cancelled = false;
    readFormFields(doc, pageNumber, rotation)
      .then((f) => {
        if (!cancelled) setFields(f);
      })
      .catch(() => {
        if (!cancelled) setFields([]);
      });
    return () => {
      cancelled = true;
    };
  }, [doc, pageNumber, rotation]);

  // Blanks are found in fill mode, and only where the page has no real form of its own.
  const detecting = filling && fields.length === 0;
  useEffect(() => {
    if (!detecting) {
      setSlots([]);
      return;
    }
    let cancelled = false;
    pageSlots(doc, pageNumber, pageIndex, rotation).then((s) => {
      if (!cancelled) setSlots(s);
    });
    return () => {
      cancelled = true;
    };
  }, [detecting, doc, pageNumber, pageIndex, rotation]);

  /*
   * Whether a click on this layer lands on a field.
   *
   * Select is the everyday tool, so fields are live without anyone choosing a mode — that is what
   * makes a form fillable on sight. But the highlighter and the text-edit tool deliberately let
   * clicks fall through to the real text layer underneath, and an input sitting on top would eat
   * the very drag they need. So the controls go inert for those, the same way annotations do.
   */
  const interactive = filling || tool === "select";
  const controlPE: React.CSSProperties["pointerEvents"] = interactive ? "auto" : "none";

  const editable = useMemo(() => fields.filter(isEditable), [fields]);
  const signatures = useMemo(() => fields.filter((f) => f.kind === "signature"), [fields]);

  const valueOf = (f: FormField) => values?.[f.key] ?? f.initial;

  /*
   * The answer typed into each blank: a text annotation flagged as one, matched by the blank's key,
   * or failing that by sitting on the blank (an answer from before the page was moved, say). Any
   * other text box or signature on a blank means it was filled some other way, and it is not
   * offered.
   */
  const pageAnnos = useMemo(
    () => (annotations ?? []).filter((a) => a.pageIndex === pageIndex),
    [annotations, pageIndex],
  );
  const answers = useMemo(() => {
    const out = new Map<string, TextAnno>();
    for (const slot of slots) {
      const a =
        pageAnnos.find((a): a is TextAnno => a.type === "text" && a.formSlot === slot.key) ??
        pageAnnos.find(
          (a): a is TextAnno =>
            a.type === "text" && !!a.formSlot && centreInside({ x: a.x, y: a.y, w: a.w, h: a.h ?? a.fontSize * 1.4 }, slot.rect),
        );
      if (a) out.set(slot.key, a);
    }
    return out;
  }, [slots, pageAnnos]);

  const coveredByOther = (slot: DetectedSlot) =>
    pageAnnos.some((a) => {
      if (a.type === "text" && a.formSlot) return false;
      if (a.type !== "text" && a.type !== "signature") return false;
      const box = { x: a.x, y: a.y, w: a.w, h: a.type === "text" ? (a.h ?? a.fontSize * 1.4) : a.h };
      return centreInside(slot.rect, box);
    });

  // Tell the annotation layer which text boxes the inputs are standing in for.
  useEffect(() => {
    if (!filling) return;
    const ids = [...answers.values()].map((a) => a.id);
    useFormMode.getState().setStandIns(pageIndex, ids);
    return () => useFormMode.getState().setStandIns(pageIndex, []);
  }, [filling, answers, pageIndex]);

  // One line fills its blank; a box for several lines takes ordinary writing size.
  const fontSizeFor = (slot: DetectedSlot) =>
    slot.multiline ? 11 : Math.max(6, Math.round(Math.min(slot.rect.h * 0.72, 14)));

  /** Write an answer into a blank: create, change or (when emptied) remove its text box. */
  const write = (slot: DetectedSlot, text: string) => {
    const store = useAnnotations.getState();
    const a = answers.get(slot.key);
    if (a) {
      if (text === "") store.remove(docKey, a.id);
      else store.update(docKey, a.id, { text });
      return;
    }
    if (text.trim() === "") return; // a stray space is not an answer yet
    store.add(docKey, {
      id: newId(),
      pageIndex,
      type: "text",
      color: "#000000",
      x: slot.rect.x,
      y: slot.rect.y,
      w: slot.rect.w,
      h: slot.rect.h,
      // Sized to the blank: a form's lines are the one place the right size is decided already.
      fontSize: fontSizeFor(slot),
      text,
      formSlot: slot.key,
      // In the document's own letters, so an answer looks written into the form, not onto it.
      ...(docFont ? { font: docFont } : {}),
    });
  };

  /** Move the cursor to the next blank (or the previous one), on whatever page it is. */
  const move = (slot: DetectedSlot, dir: 1 | -1) => {
    const { order, focusSlot } = useFormMode.getState();
    const at = order.findIndex((r) => r.pageIndex === pageIndex && r.slot.key === slot.key);
    const next = at < 0 ? undefined : order[at + dir];
    if (!next) {
      (document.activeElement as HTMLElement | null)?.blur();
      return;
    }
    focusSlot({ pageIndex: next.pageIndex, key: next.slot.key });
    if (next.pageIndex !== pageIndex && !document.querySelector(`[data-page="${next.pageIndex + 1}"] [data-form-slot]`))
      useViewer.getState().goToPage(next.pageIndex + 1);
  };

  const onSlotKey = (slot: DetectedSlot) => (e: React.KeyboardEvent) => {
    // In a box for several lines, Enter starts a new line; Tab still moves on.
    if (e.key === "Tab" || (e.key === "Enter" && slot.kind === "text" && !slot.multiline)) {
      e.preventDefault();
      move(slot, e.shiftKey ? -1 : 1);
    } else if (e.key === "Escape") {
      (e.currentTarget as HTMLElement).blur();
    }
  };

  // Put the cursor in the blank that was asked for, once this page has it on screen.
  const slotEls = useRef(new Map<string, HTMLElement>());
  useEffect(() => {
    if (!focus || focus.pageIndex !== pageIndex) return;
    const el = slotEls.current.get(focus.key);
    if (!el) return;
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: "nearest", inline: "nearest" });
    useFormMode.getState().clearFocus();
  }, [focus, pageIndex, slots]);

  const placeSignature = (rect: FieldRect) => {
    const store = useAnnotations.getState();
    if (!store.signatureDataUrl) {
      // Nothing drawn yet — open the pad, exactly as the signature tool does. The next click
      // on the field places it.
      store.setSignaturePadOpen(true);
      return;
    }
    const id = newId();
    store.add(docKey, {
      id,
      pageIndex,
      type: "signature",
      color: "#000000",
      ...fitInside(rect, signatureAspect),
      dataUrl: store.signatureDataUrl,
    });
    store.setSelected(id);
  };

  if (editable.length === 0 && signatures.length === 0 && slots.length === 0) return null;

  const fontPx = (f: FormField) =>
    (f.fontSize && f.fontSize > 0 ? f.fontSize : Math.min(f.rect.h * 0.62, 11)) * scale;

  const alignOf = (f: FormField) =>
    f.align === 1 ? "center" : f.align === 2 ? "right" : "left";

  const baseStyle = (f: FormField): React.CSSProperties => {
    const empty = !valueOf(f).trim();
    return {
      position: "absolute",
      ...px(f.rect, scale),
      pointerEvents: controlPE,
      boxSizing: "border-box",
      margin: 0,
      background: FILLABLE_BG,
      border: `1px solid ${f.required && empty ? REQUIRED_BORDER : FILLABLE_BORDER}`,
      borderRadius: 2,
      color: "var(--text)",
      font: "inherit",
      fontSize: fontPx(f),
      lineHeight: 1.15,
      padding: `0 ${Math.max(1, 2 * scale)}px`,
      outline: "none",
    };
  };

  return (
    <div className="absolute inset-0" style={{ pointerEvents: "none", zIndex: 2 }}>
      {editable.map((f) => {
        const value = valueOf(f);
        const title = f.required ? `${f.label} (required)` : f.label;
        const commit = (v: string) => setValue(docKey, f.key, v);

        if (f.kind === "checkbox" || f.kind === "radio") {
          const on = value === (f.onValue ?? "On");
          return (
            <button
              key={f.widgetId}
              title={title}
              aria-label={title}
              aria-pressed={on}
              onClick={() => commit(on ? "" : (f.onValue ?? "On"))}
              style={{
                ...baseStyle(f),
                borderRadius: f.kind === "radio" ? "50%" : 2,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                cursor: "pointer",
                padding: 0,
              }}
            >
              {on && (
                <span
                  style={{
                    // A dot for a radio, a tick for a box — the shapes people expect.
                    width: f.kind === "radio" ? "56%" : "72%",
                    height: f.kind === "radio" ? "56%" : "72%",
                    borderRadius: f.kind === "radio" ? "50%" : 0,
                    background: f.kind === "radio" ? "var(--text)" : "transparent",
                    color: "var(--text)",
                    fontSize: Math.max(8, f.rect.h * scale * 0.8),
                    lineHeight: 1,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {f.kind === "checkbox" ? "✓" : ""}
                </span>
              )}
            </button>
          );
        }

        if (f.kind === "dropdown" || f.kind === "listbox") {
          return (
            <select
              key={f.widgetId}
              title={title}
              aria-label={title}
              value={value}
              onChange={(e) => commit(e.target.value)}
              style={{ ...baseStyle(f), cursor: "pointer" }}
            >
              <option value="" />
              {f.options?.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          );
        }

        if (f.multiline) {
          return (
            <textarea
              key={f.widgetId}
              title={title}
              aria-label={title}
              value={value}
              maxLength={f.maxLen}
              onChange={(e) => commit(e.target.value)}
              style={{ ...baseStyle(f), resize: "none", textAlign: alignOf(f), paddingTop: 1 }}
            />
          );
        }

        return (
          <input
            key={f.widgetId}
            type="text"
            title={title}
            aria-label={title}
            value={value}
            maxLength={f.maxLen}
            onChange={(e) => commit(e.target.value)}
            style={{ ...baseStyle(f), textAlign: alignOf(f) }}
          />
        );
      })}

      {/* Signature fields keep the appearance pdf.js painted; this is just somewhere to click. */}
      {signatures.map((f) => (
        <button
          key={f.widgetId}
          title={`${f.label} — click to sign`}
          aria-label={`${f.label} — click to sign`}
          onClick={() => placeSignature(f.rect)}
          style={{
            position: "absolute",
            ...px(f.rect, scale),
            pointerEvents: controlPE,
            cursor: "pointer",
            background: FILLABLE_BG,
            border: `1px dashed ${f.required ? REQUIRED_BORDER : FILLABLE_BORDER}`,
            borderRadius: 2,
            padding: 0,
          }}
        />
      ))}

      {/* Detected blanks, in fill mode: type straight in, Tab to the next. */}
      {slots.map((slot) => {
        if (coveredByOther(slot)) return null;
        const answer = answers.get(slot.key);
        const value = answer?.text ?? "";
        const label = slot.label ? slot.label : slot.kind === "checkbox" ? "Tick box" : "Blank";
        const ref = (el: HTMLElement | null) => {
          if (el) slotEls.current.set(slot.key, el);
          else slotEls.current.delete(slot.key);
        };
        const chrome: React.CSSProperties = {
          position: "absolute",
          ...px(slot.rect, scale),
          pointerEvents: controlPE,
          boxSizing: "border-box",
          margin: 0,
          background: value ? "transparent" : FILLABLE_BG,
          border: `1px solid ${value ? "transparent" : FILLABLE_BORDER}`,
          borderRadius: 2,
          outline: "none",
        };
        if (slot.kind === "checkbox") {
          const on = value !== "";
          return (
            <button
              key={slot.key}
              ref={ref}
              data-form-slot
              title={label}
              aria-label={label}
              aria-pressed={on}
              onClick={() => write(slot, on ? "" : "X")}
              onKeyDown={onSlotKey(slot)}
              onFocus={() => useFormMode.getState().setCurrent({ pageIndex, key: slot.key })}
              style={{
                ...chrome,
                border: `1px solid ${FILLABLE_BORDER}`,
                background: on ? "transparent" : FILLABLE_BG,
                cursor: "pointer",
                padding: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "#000",
                fontWeight: 700,
                fontSize: Math.max(8, slot.rect.h * scale * 0.85),
                lineHeight: 1,
              }}
            >
              {on ? "X" : ""}
            </button>
          );
        }
        if (slot.multiline) {
          return (
            <textarea
              key={slot.key}
              ref={ref}
              data-form-slot
              title={label}
              aria-label={label}
              value={value}
              spellCheck={false}
              onChange={(e) => write(slot, e.target.value)}
              onKeyDown={onSlotKey(slot)}
              onFocus={() => useFormMode.getState().setCurrent({ pageIndex, key: slot.key })}
              style={{
                ...chrome,
                color: "#000",
                font: "inherit",
                ...(docFont ? cssFont(docFont, value) : {}),
                fontSize: fontSizeFor(slot) * scale,
                // As the saved PDF sets it, so the lines break in the same places.
                lineHeight: 1.25,
                padding: `0 ${Math.max(1, 2 * scale)}px`,
                resize: "none",
                overflow: "hidden",
              }}
            />
          );
        }
        return (
          <input
            key={slot.key}
            ref={ref}
            data-form-slot
            type="text"
            title={label}
            aria-label={label}
            value={value}
            spellCheck={false}
            autoComplete="off"
            // A row of character boxes holds one character per box.
            maxLength={slot.cells}
            onChange={(e) => write(slot, e.target.value)}
            onKeyDown={onSlotKey(slot)}
            onFocus={() => useFormMode.getState().setCurrent({ pageIndex, key: slot.key })}
            style={{
              ...chrome,
              color: "#000",
              font: "inherit",
              ...(docFont ? cssFont(docFont, value) : {}),
              fontSize: fontSizeFor(slot) * scale,
              lineHeight: 1.15,
              padding: `0 ${Math.max(1, 2 * scale)}px`,
            }}
          />
        );
      })}
    </div>
  );
}
