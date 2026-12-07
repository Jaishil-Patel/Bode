import { create } from "zustand";
import { useDocumentFont, type TextFont } from "./fonts";
import { load } from "@tauri-apps/plugin-store";
import { sharedStore } from "../platform/sharedStore";
import { mergeAnnotationSets, pruneTombstones, type AnnotationSet } from "./merge";
import type { PageRef } from "../pdf/pageOps";

/*
 * Annotation geometry is stored in PDF points (the page size at scale 1.0) with a
 * top-left origin and y growing downward — the same space PdfPage renders in. To draw
 * at the current zoom, multiply by `scale`; to read pointer coordinates, divide by it.
 * Keeping coordinates scale-independent means annotations stay anchored at any zoom.
 */

export type Tool =
  | "select"
  | "highlight"
  | "underline"
  | "strikeout"
  | "squiggly"
  | "text"
  /**
   * One tool for every closed shape; which one it draws is `shapeKind`.
   *
   * The annotations are still stored as "rect" and "ellipse" — only the *tool* was merged, so
   * nothing already drawn has to change, and adding a third shape later costs a bar slot of
   * nothing rather than another button.
   */
  | "shape"
  | "pen"
  | "edit"
  | "signature"
  | "pin"
  /** Drops a sticky note where you click. The note itself lives in `notes/useNotes`, not here. */
  | "note"
  | "eraser";

interface Base {
  id: string;
  pageIndex: number;
  color: string;
  /**
   * When this annotation was last changed, and by which device. Both are optional because they were
   * added after annotations already existed on disk; `migrate` fills them in so everything loaded
   * from here on carries the shape, but the merge still treats a missing value as "oldest" rather
   * than assuming it is present.
   */
  updatedAt?: number;
  origin?: string;
}
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface HighlightAnno extends Base {
  type: "highlight";
  // One rectangle per selected text line (the highlighted quads).
  rects: Rect[];
}
/*
 * Underline, strikethrough and squiggle.
 *
 * They differ only in where the line is drawn across the same rectangles — selection geometry,
 * the commit path, the eraser, dragging and the export are identical for all three — so the
 * shape is shared and only the tag differs. Three interfaces rather than one carrying a union
 * `type`, because TypeScript only narrows a discriminated union cleanly when each member's
 * discriminant is a single literal: with a union tag, the *else* branch cannot rule the member
 * out, and every later branch is left holding it.
 */
interface MarkupBase extends Base {
  /** One rectangle per selected line, exactly as a highlight stores them. */
  rects: Rect[];
  /**
   * Line weight, as a multiple of the weight derived from the height of the text being marked.
   *
   * A multiplier rather than a thickness in points, because an underline has to stay in
   * proportion to what it underlines: the same absolute weight that looks right under body text
   * is a smear under a footnote. Optional so marks made before this existed still render.
   */
  weight?: number;
}
export interface UnderlineAnno extends MarkupBase {
  type: "underline";
}
export interface StrikeoutAnno extends MarkupBase {
  type: "strikeout";
}
export interface SquigglyAnno extends MarkupBase {
  type: "squiggly";
}
export type MarkupAnno = UnderlineAnno | StrikeoutAnno | SquigglyAnno;
export interface RectAnno extends Base {
  type: "rect";
  x: number;
  y: number;
  w: number;
  h: number;
  strokeWidth: number;
  filled: boolean;
  fillOpacity: number;
}
export interface EllipseAnno extends Base {
  type: "ellipse";
  x: number;
  y: number;
  w: number;
  h: number;
  strokeWidth: number;
  filled: boolean;
  fillOpacity: number;
}
export interface TriangleAnno extends Base {
  type: "triangle";
  x: number;
  y: number;
  w: number;
  h: number;
  strokeWidth: number;
  filled: boolean;
  fillOpacity: number;
}
/*
 * Line and arrow.
 *
 * The same four numbers as the closed shapes, read differently: (x, y) is where the drag started
 * and (x + w, y + h) is where it ended, so w and h may be negative. The closed shapes normalise
 * their box while it is dragged, which is right for them and destroys a line — an arrow drawn up
 * and to the left would come out pointing down and to the right.
 */
export interface LineAnno extends Base {
  type: "line";
  x: number;
  y: number;
  w: number;
  h: number;
  strokeWidth: number;
}
export interface ArrowAnno extends Base {
  type: "arrow";
  x: number;
  y: number;
  w: number;
  h: number;
  strokeWidth: number;
}
export interface PenAnno extends Base {
  type: "pen";
  points: { x: number; y: number }[];
  strokeWidth: number;
}
export interface TextAnno extends Base {
  type: "text";
  x: number;
  y: number;
  w: number;
  // Minimum box height in PDF points (the size the user dragged/resized to). The box still
  // grows taller to fit wrapped text. Undefined for click-placed/edit-tool boxes (pure auto-height).
  h?: number;
  fontSize: number;
  text: string;
  // Font family copied from the original text when editing, so the replacement matches.
  // Undefined for free-standing text boxes (they use the UI font).
  fontFamily?: string;
  // For edited text: the original text and its on-page width (PDF points). The export
  // horizontally scales the replacement to fill this width using pdf-lib's metrics, so the
  // saved PDF matches the original width without changing the (already-correct) glyph height.
  fitText?: string;
  fitWidth?: number;
  // Horizontal scale applied on screen so the replacement fills the original width with the
  // substitute font (mirrors pdf.js's per-span scaleX). Keeps glyph HEIGHT equal to the
  // original — fixing the "edited text looks bigger" problem. Undefined/1 for free text boxes.
  scaleX?: number;
  /**
   * Set on an answer typed into a detected blank in fill mode: the blank's key. While fill mode
   * is on, the blank's own input shows the answer and this box steps aside; the rest of the time
   * it is a text box like any other.
   */
  formSlot?: string;
  /** A font picked for this box. Wins over `fontFamily`; absent, the box uses the UI font. */
  font?: TextFont;
  /** A fill behind the text, as a colour. Absent for a box with no background. */
  background?: string;
}
export interface SignatureAnno extends Base {
  type: "signature";
  x: number;
  y: number;
  w: number;
  h: number;
  dataUrl: string; // trimmed PNG of the drawn signature
}
/** Every annotation whose geometry is a run of line rectangles taken from a text selection. */
/** Neutral weight: a mark drawn exactly at the size its text implies. */
export const DEFAULT_MARK_WEIGHT = 1;
/*
 * The slider's range, either side of neutral.
 *
 * Wide on purpose. The first version spanned 0.4x-2.6x of a base that was itself thin, and with
 * an absolute floor underneath it: on body text the bottom half of the travel was clamped flat
 * and the top only reached about two points, so dragging the slider looked like it did nothing.
 * A thickness control has to visibly change the thickness across its whole travel.
 */
export const MARK_WEIGHT_MIN = 0.35;
export const MARK_WEIGHT_MAX = 3;

/** The shapes the one shape tool can draw, in the order the picker offers them. */
export const SHAPE_KINDS = ["rect", "ellipse", "triangle", "line", "arrow"] as const;
export type ShapeKind = (typeof SHAPE_KINDS)[number];

/** Closed shapes take a fill; the open ones are a stroke and nothing else. */
export const isClosedShape = (k: ShapeKind): boolean => k !== "line" && k !== "arrow";

/** Anything drawn by the shape tool, all of which share the same four-number box. */
export const isShapeAnno = (
  a: Annotation,
): a is RectAnno | EllipseAnno | TriangleAnno | LineAnno | ArrowAnno =>
  (SHAPE_KINDS as readonly string[]).includes(a.type);

export const isRectsAnno = (a: Annotation): a is HighlightAnno | MarkupAnno =>
  a.type === "highlight" ||
  a.type === "underline" ||
  a.type === "strikeout" ||
  a.type === "squiggly";

/** The tools that mark up selected text, rather than drawing something at a point. */
export const TEXT_MARKUP_TOOLS = ["highlight", "underline", "strikeout", "squiggly"] as const;
export const isMarkupTool = (t: Tool): boolean =>
  (TEXT_MARKUP_TOOLS as readonly string[]).includes(t);

export type Annotation =
  | HighlightAnno
  | UnderlineAnno
  | StrikeoutAnno
  | SquigglyAnno
  | RectAnno
  | EllipseAnno
  | TriangleAnno
  | LineAnno
  | ArrowAnno
  | PenAnno
  | TextAnno
  | SignatureAnno;

interface AnnotationState {
  hydrated: boolean;
  byFile: Record<string, Annotation[]>;
  /**
   * Tombstones: doc key → annotation id → when it was deleted. A merge cannot tell "you deleted
   * this" from "I haven't seen it yet" without them, so without this every sync would resurrect
   * everything the other device had ever erased. Pruned after `TOMBSTONE_TTL_MS`.
   */
  deleted: Record<string, Record<string, number>>;
  /**
   * Doc key → the staged page manifest, for documents whose pages have been edited but not saved.
   * It lives here, beside the marks, because annotations are stored by visible page number: a mark
   * moved up a page by a deletion is only on the right page while that deletion is in force. Kept
   * apart, the marks would persist and the deletion would not, so on reopening the page would be
   * back and every mark after it one page too early.
   */
  pageEdits: Record<string, PageRef[]>;
  tool: Tool;
  color: string; // used for text & shapes
  strokeWidth: number;
  /** Weight of a new underline/strike/squiggle, as a multiple of the text-derived base. */
  markWeight: number;
  /** Which shape the one shape tool draws. */
  shapeKind: ShapeKind;
  fontSize: number;
  /** The font new text boxes are written in; null to match the document's own. */
  textFont: TextFont | null;
  /** The background new text boxes get; null for none. */
  textBackground: string | null;
  fillShapes: boolean; // whether new rect/ellipse shapes are filled
  fillOpacity: number; // 0..1 opacity for shape fills
  highlightPresets: string[]; // exactly 3
  activePreset: number; // 0..2
  selectedId: string | null;
  /**
   * Which text box has the caret, if any. Transient, and in the store rather than in the drawing
   * layer because it is not only that layer's business any more: filling in a detected blank
   * creates a text box from the form layer and wants it ready to type in straight away.
   */
  editingId: string | null;
  signatureDataUrl: string | null; // last drawn signature, reused for quick re-placement
  signaturePadOpen: boolean; // transient: whether the draw-a-signature modal is showing
  // Transient: whether the tool-options pill (colour/thickness/fill) is showing. Opens when a
  // tool is picked or an annotation is selected; closes once the tool is used (an annotation added).
  optionsOpen: boolean;

  // Undo/redo history (session-only, not persisted). Each entry is the whole annotation map AND the
  // tombstones before a mutation — they have to move together, or undoing a delete would restore
  // the annotation while leaving the tombstone that tells the next sync to delete it again.
  past: HistoryEntry[];
  future: HistoryEntry[];

  hydrate: () => Promise<void>;
  setTool: (t: Tool) => void;
  setColor: (c: string) => void;
  setStrokeWidth: (w: number) => void;
  setMarkWeight: (w: number) => void;
  setShapeKind: (k: ShapeKind) => void;
  setFontSize: (s: number) => void;
  /** Set the font for new boxes, and for the selected box. */
  setTextFont: (f: TextFont | null) => void;
  /** Set the background for new boxes, and for the selected box; null for none. */
  setTextBackground: (c: string | null) => void;
  setFillShapes: (v: boolean) => void;
  setFillOpacity: (v: number) => void;
  setHighlightPreset: (i: number, c: string) => void;
  setActivePreset: (i: number) => void;
  setSelected: (id: string | null) => void;
  setEditingId: (id: string | null) => void;
  setSignatureDataUrl: (url: string | null) => void;
  setSignaturePadOpen: (open: boolean) => void;
  setOptionsOpen: (open: boolean) => void;

  add: (file: string, anno: Annotation) => void;
  update: (file: string, id: string, patch: Partial<Annotation>) => void;
  remove: (file: string, id: string) => void;
  clearPage: (file: string, pageIndex: number) => void;
  /** Drop every annotation on a document, e.g. once a save has baked them into its pages. */
  clearFile: (file: string) => void;
  /**
   * Record a page edit (remove, reorder, duplicate, rotate) as one undo step, and carry this
   * file's annotations through it. `before` is the page manifest as it was, so undo can put the
   * pages back together with the annotations that sat on them. `after` is the manifest the edit
   * leaves, kept for the next time the document opens — null once it matches the file again.
   */
  recordPageEdit: (
    file: string,
    before: PageRef[],
    after: PageRef[] | null,
    map: ReadonlyMap<number, number>,
    transform?: (a: Annotation, fromIndex: number) => Annotation,
  ) => void;
  /**
   * Drop the page half of every history step for `file`. Used once the file on disk has been
   * rewritten: a manifest from before then describes pages that no longer exist in that form.
   */
  forgetPageHistory: (file: string) => void;
  undo: () => void;
  redo: () => void;

  /** Fold another device's annotations into ours, for every document at once. */
  mergeAll: (incoming: Record<string, AnnotationSet>) => void;
  /** Replace the whole map, for re-keying from local paths to doc keys. Not undoable. */
  rekeyAll: (
    byFile: Record<string, Annotation[]>,
    deleted: Record<string, Record<string, number>>,
    pageEdits: Record<string, PageRef[]>,
  ) => void;
  /** What to send another device for one document. */
  setFor: (file: string) => AnnotationSet;

  /** Color the active drawing tool should use right now. */
  activeColor: () => string;
}

interface HistoryEntry {
  byFile: Record<string, Annotation[]>;
  deleted: Record<string, Record<string, number>>;
  pageEdits: Record<string, PageRef[]>;
  /** Set on a page edit: that document's page manifest at this point in history. */
  pages?: { file: string; pages: PageRef[] };
}

/**
 * How undo reaches the page manifests, which live in the viewer store. A bridge rather than an
 * import because the viewer store already imports this one; it registers itself at startup.
 */
export interface PageBridge {
  /** The current manifest for a document, or undefined if it is no longer open. */
  get: (file: string) => PageRef[] | undefined;
  /** Put a manifest back, without touching annotations — history restores those itself. */
  restore: (file: string, pages: PageRef[]) => void;
}
let pageBridge: PageBridge | null = null;
export const setPageBridge = (b: PageBridge) => {
  pageBridge = b;
};

/** The page half of the entry that undo or redo moves onto the opposite stack. */
const currentPagesFor = (entry: HistoryEntry): HistoryEntry["pages"] => {
  if (!entry.pages) return undefined;
  const now = pageBridge?.get(entry.pages.file);
  return now ? { file: entry.pages.file, pages: now } : undefined;
};

const STORE_FILE = "annotations.json";

type Persisted = Pick<
  AnnotationState,
  | "byFile"
  | "deleted"
  | "pageEdits"
  | "color"
  | "strokeWidth"
  | "markWeight"
  | "shapeKind"
  | "fontSize"
  | "textFont"
  | "textBackground"
  | "fillShapes"
  | "fillOpacity"
  | "highlightPresets"
  | "signatureDataUrl"
>;

// Highlighter inks are deliberately high-luminance: they are composited with `multiply` (on screen
// and on export), which darkens rather than covers. Multiply is what keeps the glyphs underneath
// crisp — black text times any color is still black — but it also means a saturated mid-tone would
// dim the whole page. Acrobat and pdf.js pick pastels for the same reason.
/*
 * Marker colours, not pastels. Highlights are drawn at full strength and multiplied into the page,
 * so black text stays black through any of these; pastels multiplied onto white paper just look
 * washed out.
 */
const DEFAULT_PRESETS = ["#ffe135", "#5cf28c", "#4fc3ff"]; // yellow, green, blue

/**
 * The defaults before they were brightened. A saved preset still on one of these, in its own
 * slot, was never chosen — it is just the old default — so it moves to the new one. Anything the
 * reader picked themselves is left alone.
 */
const OLD_DEFAULT_PRESETS = ["#fff59d", "#a7f3d0", "#a8dfff"];

export function upgradePresets(saved: string[] | undefined): string[] {
  if (saved?.length !== 3) return [...DEFAULT_PRESETS];
  return saved.map((c, i) => (c.toLowerCase() === OLD_DEFAULT_PRESETS[i] ? DEFAULT_PRESETS[i] : c));
}

// Full strength: with multiply doing the tinting, alpha would only mute the marker.
export const HIGHLIGHT_OPACITY = 1;

/**
 * Upgrade annotations saved by older versions to the current shape.
 *
 * `updatedAt` is backfilled here rather than left absent, so that by the time an old file is synced
 * its annotations already sort against a device that has been stamping them all along. They are
 * stamped at 0 — the epoch — because we genuinely do not know when they were made, and claiming
 * "now" would let a decade-old highlight win a merge against a fresh edit.
 */
function migrate(byFile: Record<string, Annotation[]>): Record<string, Annotation[]> {
  const out: Record<string, Annotation[]> = {};
  for (const [file, list] of Object.entries(byFile)) {
    out[file] = (list ?? []).map((a) => {
      let next = a;
      if (next.type === "highlight" && !("rects" in next && Array.isArray(next.rects))) {
        const o = next as unknown as { x: number; y: number; w: number; h: number };
        next = { ...next, rects: [{ x: o.x, y: o.y, w: o.w, h: o.h }] } as Annotation;
      }
      if (next.type === "rect" || next.type === "ellipse" || next.type === "triangle") {
        const patch: Partial<RectAnno> = {};
        if (typeof next.filled !== "boolean") patch.filled = false;
        if (typeof next.fillOpacity !== "number") patch.fillOpacity = 0.35;
        if (Object.keys(patch).length) next = { ...next, ...patch } as Annotation;
      }
      if (typeof next.updatedAt !== "number") next = { ...next, updatedAt: 0 } as Annotation;
      return next;
    });
  }
  return out;
}

/** Drop expired tombstones at load, so the record cannot grow across restarts. */
function migrateTombstones(
  deleted: Record<string, Record<string, number>>,
): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const [file, ids] of Object.entries(deleted ?? {})) {
    const kept = pruneTombstones(ids ?? {});
    if (Object.keys(kept).length) out[file] = kept;
  }
  return out;
}

const HISTORY_LIMIT = 100;

export const useAnnotations = create<AnnotationState>((set, get) => {
  // Writes only what changed; see `shared` below for the file and how windows stay in step.
  const save = () => shared.persist();

  // Capture the current annotation map and tombstones as one undo step, and drop the redo stack.
  const pushHistory = () =>
    set((st) => ({
      past: [
        ...st.past,
        { byFile: st.byFile, deleted: st.deleted, pageEdits: st.pageEdits },
      ].slice(-HISTORY_LIMIT),
      future: [],
    }));

  /** Record that `ids` were removed from `file`, so a later merge does not bring them back. */
  const tombstone = (
    deleted: Record<string, Record<string, number>>,
    file: string,
    ids: string[],
    at: number,
  ): Record<string, Record<string, number>> => {
    if (ids.length === 0) return deleted;
    const forFile = { ...(deleted[file] ?? {}) };
    for (const id of ids) forFile[id] = at;
    return { ...deleted, [file]: forFile };
  };

  // Consecutive updates to the same annotation (a drag-resize, or a burst of typing) collapse
  // into a single undo step: only the first one snapshots history.
  let coalesceKey: string | null = null;
  let coalesceAt = 0;

  return {
    hydrated: false,
    byFile: {},
    deleted: {},
    pageEdits: {},
    tool: "select",
    color: "#ef4444",
    strokeWidth: 2,
    markWeight: DEFAULT_MARK_WEIGHT,
    shapeKind: "rect",
    fontSize: 16,
    textFont: null,
    textBackground: null,
    fillShapes: false,
    fillOpacity: 0.35,
    highlightPresets: [...DEFAULT_PRESETS],
    activePreset: 0,
    selectedId: null,
    editingId: null,
    signatureDataUrl: null,
    signaturePadOpen: false,
    optionsOpen: false,
    past: [],
    future: [],

    hydrate: async () => {
      await shared.hydrate();
      set({ hydrated: true });
    },

    setTool: (t) =>
      set({ tool: t, selectedId: t === "select" ? get().selectedId : null, optionsOpen: true }),
    setColor: (c) => {
      set({ color: c });
      // Recolor the current selection if it isn't a highlight.
      const { selectedId, byFile } = get();
      if (selectedId) {
        for (const [file, list] of Object.entries(byFile)) {
          const a = list.find((x) => x.id === selectedId);
          if (a && a.type !== "highlight") get().update(file, selectedId, { color: c });
        }
      }
      save();
    },
    setStrokeWidth: (w) => {
      set({ strokeWidth: w });
      save();
    },
    setShapeKind: (k) => {
      set({ shapeKind: k });
      // Convert a selected shape rather than only arming the next one. The two annotations carry
      // identical fields, so this is a change of tag and nothing else — and it is what the
      // picker looks like it should do when a shape is selected in front of you.
      const { selectedId, byFile } = get();
      if (selectedId) {
        for (const [file, list] of Object.entries(byFile)) {
          const a = list.find((x) => x.id === selectedId);
          // Converting between a closed shape and an open one would leave fill fields on
          // something that cannot be filled, or take them off something that can, so the picker
          // only converts within a family.
          if (a && isShapeAnno(a) && isClosedShape(a.type) === isClosedShape(k))
            get().update(file, selectedId, { type: k } as Partial<Annotation>);
        }
      }
      save();
    },
    setMarkWeight: (w) => {
      set({ markWeight: w });
      // Retune a selected mark live, the way the colour swatch recolours one: the slider is the
      // only control it has, so it has to act on the thing that is selected.
      const { selectedId, byFile } = get();
      if (selectedId) {
        for (const [file, list] of Object.entries(byFile)) {
          const a = list.find((x) => x.id === selectedId);
          if (a && (a.type === "underline" || a.type === "strikeout" || a.type === "squiggly"))
            get().update(file, selectedId, { weight: w } as Partial<Annotation>);
        }
      }
      save();
    },
    setTextFont: (f) => {
      set({ textFont: f });
      const { selectedId, byFile } = get();
      if (selectedId) {
        for (const [file, list] of Object.entries(byFile)) {
          const a = list.find((x) => x.id === selectedId);
          // "Match document" on a box that exists means: the document's font, now.
          if (a && a.type === "text")
            get().update(file, selectedId, { font: f ?? useDocumentFont.getState().font ?? undefined } as Partial<Annotation>);
        }
      }
      save();
    },
    setTextBackground: (c) => {
      set({ textBackground: c });
      const { selectedId, byFile } = get();
      if (selectedId) {
        for (const [file, list] of Object.entries(byFile)) {
          const a = list.find((x) => x.id === selectedId);
          if (a && a.type === "text") get().update(file, selectedId, { background: c ?? undefined } as Partial<Annotation>);
        }
      }
      save();
    },
    setFontSize: (s) => {
      set({ fontSize: s });
      // Resize the selected text box too, so the control edits the box you're looking at.
      const { selectedId, byFile } = get();
      if (selectedId) {
        for (const [file, list] of Object.entries(byFile)) {
          const a = list.find((x) => x.id === selectedId);
          if (a && a.type === "text")
            get().update(file, selectedId, { fontSize: s } as Partial<Annotation>);
        }
      }
      save();
    },
    setFillShapes: (v) => {
      set({ fillShapes: v });
      // Apply to a selected shape too.
      const { selectedId, byFile } = get();
      if (selectedId) {
        for (const [file, list] of Object.entries(byFile)) {
          const a = list.find((x) => x.id === selectedId);
          if (a && isShapeAnno(a) && isClosedShape(a.type))
            get().update(file, selectedId, { filled: v } as Partial<Annotation>);
        }
      }
      save();
    },
    setFillOpacity: (v) => {
      set({ fillOpacity: v });
      const { selectedId, byFile } = get();
      if (selectedId) {
        for (const [file, list] of Object.entries(byFile)) {
          const a = list.find((x) => x.id === selectedId);
          if (a && isShapeAnno(a) && isClosedShape(a.type))
            get().update(file, selectedId, { fillOpacity: v } as Partial<Annotation>);
        }
      }
      save();
    },
    setHighlightPreset: (i, c) => {
      const next = [...get().highlightPresets];
      next[i] = c;
      set({ highlightPresets: next });
      // Recolor a selected highlight live.
      const { selectedId, byFile, activePreset } = get();
      if (selectedId && i === activePreset) {
        for (const [file, list] of Object.entries(byFile)) {
          if (list.some((x) => x.id === selectedId && x.type === "highlight"))
            get().update(file, selectedId, { color: c });
        }
      }
      save();
    },
    setActivePreset: (i) => set({ activePreset: i }),
    // Selecting an annotation opens its options pill so its colour/thickness/fill can be edited.
    setSelected: (id) => set(id ? { selectedId: id, optionsOpen: true } : { selectedId: id }),
    setEditingId: (id) => set({ editingId: id }),
    setSignatureDataUrl: (url) => {
      set({ signatureDataUrl: url });
      save();
    },
    setSignaturePadOpen: (open) => set({ signaturePadOpen: open }),
    setOptionsOpen: (open) => set({ optionsOpen: open }),

    add: (file, anno) => {
      pushHistory();
      coalesceKey = null;
      const stamped = { ...anno, updatedAt: Date.now() } as Annotation;
      set((st) => ({
        byFile: { ...st.byFile, [file]: [...(st.byFile[file] ?? []), stamped] },
        /*
         * Adding something does not select it.
         *
         * It used to, and what that bought was a dashed box drawn around whatever you had just
         * finished making — a rectangle around a freehand squiggle, a box around a shape you were
         * looking at anyway — which is noise to be dismissed rather than information. For a text
         * mark it was worse: the thickness slider retunes the selected mark, so a mark that
         * selected itself turned the next drag of that slider into an edit of the last one rather
         * than a setting for the next.
         *
         * The three places that genuinely need the new annotation selected — a text box and the
         * edit tool, which hand straight over to a caret, and a signature, which shows its own
         * handles — all call `setSelected` themselves immediately after this, and always did. So
         * nothing here was load-bearing; in the edit tool's case it was actively wrong, selecting
         * the white cover rectangle for the instant before the text box replaced it.
         */
        selectedId: st.selectedId,
        // Collapse the options pill now the tool has been used — except for the text marks,
        // where you almost always mark several passages in a row and reopening the pill between
        // each one is the thing that makes the colour and thickness controls feel out of reach.
        optionsOpen: isMarkupTool(st.tool),
      }));
      save();
    },
    update: (file, id, patch) => {
      const now = Date.now();
      const key = `${file}:${id}`;
      // Snapshot only when starting a new edit (different target, or after a short pause).
      if (!(key === coalesceKey && now - coalesceAt < 700)) pushHistory();
      coalesceKey = key;
      coalesceAt = now;
      set((st) => ({
        byFile: {
          ...st.byFile,
          [file]: (st.byFile[file] ?? []).map((a) =>
            a.id === id ? ({ ...a, ...patch, updatedAt: now } as Annotation) : a
          ),
        },
      }));
      save();
    },
    remove: (file, id) => {
      pushHistory();
      coalesceKey = null;
      set((st) => ({
        byFile: { ...st.byFile, [file]: (st.byFile[file] ?? []).filter((a) => a.id !== id) },
        deleted: tombstone(st.deleted, file, [id], Date.now()),
        selectedId: st.selectedId === id ? null : st.selectedId,
      }));
      save();
    },
    clearPage: (file, pageIndex) => {
      pushHistory();
      coalesceKey = null;
      set((st) => {
        const list = st.byFile[file] ?? [];
        const gone = list.filter((a) => a.pageIndex === pageIndex).map((a) => a.id);
        return {
          byFile: { ...st.byFile, [file]: list.filter((a) => a.pageIndex !== pageIndex) },
          deleted: tombstone(st.deleted, file, gone, Date.now()),
        };
      });
      save();
    },
    clearFile: (file) => {
      const list = get().byFile[file] ?? [];
      // The page edits were baked in by the same save, so they go too.
      if (list.length === 0 && !get().pageEdits[file]) return;
      pushHistory();
      coalesceKey = null;
      const gone = new Set(list.map((a) => a.id));
      set((st) => ({
        byFile: { ...st.byFile, [file]: [] },
        pageEdits: withoutKey(st.pageEdits, file),
        // Tombstoned like any delete, or the next sync would hand them straight back.
        deleted: tombstone(st.deleted, file, [...gone], Date.now()),
        selectedId: st.selectedId && gone.has(st.selectedId) ? null : st.selectedId,
        editingId: st.editingId && gone.has(st.editingId) ? null : st.editingId,
      }));
      save();
    },
    /**
     * Move annotations to follow their pages after a page edit (remove/reorder), using an old →
     * new visible page index map. Annotations on pages missing from the map are dropped with the
     * page. One history entry, so undo restores placement and removal together.
     */
    recordPageEdit: (file, before, after, map, transform) => {
      // Always a history step, even with no annotations to move: the page edit itself is undoable.
      coalesceKey = null;
      set((st) => ({
        past: [
          ...st.past,
          {
            byFile: st.byFile,
            deleted: st.deleted,
            pageEdits: st.pageEdits,
            pages: { file, pages: before },
          },
        ].slice(-HISTORY_LIMIT),
        future: [],
        pageEdits: after ? { ...st.pageEdits, [file]: after } : withoutKey(st.pageEdits, file),
      }));
      const list = get().byFile[file];
      if (!list?.length) {
        save();
        return;
      }
      const now = Date.now();
      set((st) => {
        const current = st.byFile[file] ?? [];
        // Annotations on pages that no longer exist are deletions, and have to be recorded as such
        // or the next sync would restore them onto pages the user removed.
        const dropped = current.filter((a) => map.get(a.pageIndex) === undefined).map((a) => a.id);
        return {
          byFile: {
            ...st.byFile,
            [file]: current.flatMap((a) => {
              const to = map.get(a.pageIndex);
              if (to === undefined) return [];
              const moved = transform ? transform(a, a.pageIndex) : a;
              return [{ ...moved, pageIndex: to, updatedAt: now } as Annotation];
            }),
          },
          deleted: tombstone(st.deleted, file, dropped, now),
        };
      });
      save();
    },
    forgetPageHistory: (file) => {
      const strip = (e: HistoryEntry): HistoryEntry =>
        e.pages?.file === file
          ? { byFile: e.byFile, deleted: e.deleted, pageEdits: e.pageEdits }
          : e;
      set((st) => ({ past: st.past.map(strip), future: st.future.map(strip) }));
    },
    undo: () => {
      coalesceKey = null;
      const { past } = get();
      if (past.length === 0) return;
      const restoring = past[past.length - 1].pages;
      set((st) => {
        const entry = st.past[st.past.length - 1];
        const mirror = {
          byFile: st.byFile,
          deleted: st.deleted,
          pageEdits: st.pageEdits,
          pages: currentPagesFor(entry),
        };
        return {
          byFile: entry.byFile,
          deleted: entry.deleted,
          pageEdits: entry.pageEdits,
          past: st.past.slice(0, -1),
          future: [mirror, ...st.future].slice(0, HISTORY_LIMIT),
          selectedId: null,
          editingId: null,
        };
      });
      if (restoring) pageBridge?.restore(restoring.file, restoring.pages);
      save();
    },
    redo: () => {
      coalesceKey = null;
      const { future } = get();
      if (future.length === 0) return;
      const restoring = future[0].pages;
      set((st) => {
        const entry = st.future[0];
        const mirror = {
          byFile: st.byFile,
          deleted: st.deleted,
          pageEdits: st.pageEdits,
          pages: currentPagesFor(entry),
        };
        return {
          byFile: entry.byFile,
          deleted: entry.deleted,
          pageEdits: entry.pageEdits,
          future: st.future.slice(1),
          past: [...st.past, mirror].slice(-HISTORY_LIMIT),
          selectedId: null,
          editingId: null,
        };
      });
      if (restoring) pageBridge?.restore(restoring.file, restoring.pages);
      save();
    },

    /**
     * Not an undo step: this renames the shelf, it does not change what is on it. Every annotation
     * survives with the same id and the same geometry, so there is nothing for a user to undo — and
     * an undo that put the old keys back would only hide the documents again.
     */
    rekeyAll: (byFile, deleted, pageEdits) => {
      set({ byFile, deleted, pageEdits });
      save();
    },

    setFor: (file) => ({
      annotations: get().byFile[file] ?? [],
      deleted: get().deleted[file] ?? {},
    }),

    /**
     * Folding in another device's work is not an undoable edit in the usual sense, but it can change
     * a lot at once — so it takes a history step, letting the user back out of a surprising sync the
     * same way they back out of a mistaken stroke.
     *
     * ONE step for the whole sync, not one per document: a library of fifty documents would
     * otherwise push fifty entries and flush every real edit out of a hundred-deep undo stack.
     */
    mergeAll: (incoming) => {
      const files = Object.keys(incoming);
      if (files.length === 0) return; // nothing came back — don't spend an undo step
      pushHistory();
      coalesceKey = null;
      set((st) => {
        const byFile = { ...st.byFile };
        const deleted = { ...st.deleted };
        for (const file of files) {
          const merged = mergeAnnotationSets(
            { annotations: st.byFile[file] ?? [], deleted: st.deleted[file] ?? {} },
            incoming[file],
          );
          byFile[file] = merged.annotations;
          if (Object.keys(merged.deleted).length) deleted[file] = merged.deleted;
          else delete deleted[file];
        }
        return { byFile, deleted };
      });
      save();
    },

    activeColor: () => {
      const s = get();
      return s.tool === "highlight" ? s.highlightPresets[s.activePreset] : s.color;
    },
  };
});

function withoutKey<V>(rec: Record<string, V>, key: string): Record<string, V> {
  if (!(key in rec)) return rec;
  const rest = { ...rec };
  delete rest[key];
  return rest;
}

/** Resolves once the saved annotations (and staged page edits) have been read. */
export const annotationsReady = () => shared.hydrate();

export const newId = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `a_${Date.now()}_${Math.random().toString(36).slice(2)}`;

/*
 * The annotations file, one key per field (see `platform/sharedStore.ts`). The documents' marks
 * and their tombstones move together under one key — a mark and the record of its deletion must
 * never be split across two writes — and each drawing preference is its own key, so a colour
 * picked in one window reaches the others and is never written back over by a stale one.
 */
type Documents = Pick<Persisted, "byFile" | "deleted" | "pageEdits">;

const annotationField = <
  K extends Exclude<keyof Persisted, "byFile" | "deleted" | "pageEdits">,
>(
  key: K,
  normalize: (v: Persisted[K]) => Persisted[K] = (v) => v,
) => ({
  read: () => useAnnotations.getState()[key],
  apply: (v: Persisted[K]) =>
    useAnnotations.setState({ [key]: normalize(v) } as Partial<AnnotationState>),
});

const shared = sharedStore({
  open: () => load(STORE_FILE, { autoSave: false, defaults: {} }),
  fields: {
    documents: {
      read: (): Documents => {
        const s = useAnnotations.getState();
        return { byFile: s.byFile, deleted: s.deleted, pageEdits: s.pageEdits };
      },
      apply: (v: Documents) =>
        useAnnotations.setState({
          byFile: migrate(v?.byFile ?? {}),
          deleted: migrateTombstones(v?.deleted ?? {}),
          // Absent in files written before page edits were kept.
          pageEdits: v?.pageEdits ?? {},
        }),
    },
    color: annotationField("color", (v) => v ?? "#ef4444"),
    strokeWidth: annotationField("strokeWidth", (v) => v ?? 2),
    markWeight: annotationField("markWeight", (v) => v ?? DEFAULT_MARK_WEIGHT),
    shapeKind: annotationField("shapeKind", (v) =>
      (SHAPE_KINDS as readonly string[]).includes(v) ? v : "rect",
    ),
    fontSize: annotationField("fontSize", (v) => v ?? 16),
    textFont: annotationField("textFont", (v) => v ?? null),
    textBackground: annotationField("textBackground", (v) => v ?? null),
    fillShapes: annotationField("fillShapes", (v) => v ?? false),
    fillOpacity: annotationField("fillOpacity", (v) => v ?? 0.35),
    highlightPresets: annotationField("highlightPresets", upgradePresets),
    signatureDataUrl: annotationField("signatureDataUrl", (v) => v ?? null),
  },
  // Written by earlier versions: everything in one blob under "state".
  legacy: {
    key: "state",
    split: ({ byFile, deleted, ...prefs }: Partial<Persisted>) => ({
      documents: { byFile: byFile ?? {}, deleted: deleted ?? {} },
      ...prefs,
    }),
  },
});
