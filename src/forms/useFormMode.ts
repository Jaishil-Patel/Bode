import { create } from "zustand";
import type { PdfDocument } from "../pdf/pdfWorker";
import { readDetectedSlots, type DetectedSlot } from "../pdf/detectFields";

/*
 * Fill mode: filling in a form, as a place of its own rather than one more annotation tool.
 *
 * Turning it on finds every blank on every page and makes each one somewhere to type straight
 * away. Tab and Enter walk from one blank to the next, across pages; a bar at the bottom says how
 * far along the form is and jumps to the next empty answer. An answer is stored as an ordinary
 * text annotation, flagged `formSlot`, so it saves into the PDF, undoes and syncs like any other.
 *
 * Detection is the expensive part (each page is drawn to an image and read), so results are
 * cached per document, page and rotation, and shared by everything that asks.
 */

/** A blank somewhere in the document, in reading order. */
export interface SlotRef {
  /** 0-based visible page. */
  pageIndex: number;
  slot: DetectedSlot;
}

interface FormModeState {
  active: boolean;
  setActive: (on: boolean) => void;
  toggle: () => void;

  /** Every blank in the document, page by page, in reading order. Filled in as pages are read. */
  order: SlotRef[];
  /** Whether every page has been read yet. */
  complete: boolean;
  setOrder: (order: SlotRef[], complete: boolean) => void;

  /**
   * A blank to put the cursor in. The page holding it may not be mounted yet, so this waits here
   * until that page's form layer picks it up.
   */
  focus: { pageIndex: number; key: string; nonce: number } | null;
  focusSlot: (ref: { pageIndex: number; key: string }) => void;
  clearFocus: () => void;
  /** The blank the cursor was last in: where "next blank" counts from. */
  current: { pageIndex: number; key: string } | null;
  setCurrent: (ref: { pageIndex: number; key: string } | null) => void;

  /**
   * Text boxes an input is standing in for, by page: the answers in the blanks on screen. The
   * annotation layer leaves these out while fill mode is on, so an answer is not drawn twice.
   */
  standIns: Record<number, string[]>;
  setStandIns: (pageIndex: number, ids: string[]) => void;

  /** Documents whose "this looks like a form" suggestion was dismissed, this session. */
  dismissed: Set<string>;
  dismiss: (docKey: string) => void;
}

let nonce = 0;

export const useFormMode = create<FormModeState>((set, get) => ({
  active: false,
  setActive: (on) => set({ active: on, focus: on ? get().focus : null }),
  toggle: () => get().setActive(!get().active),

  order: [],
  complete: false,
  setOrder: (order, complete) => set({ order, complete }),

  focus: null,
  focusSlot: (ref) => set({ focus: { ...ref, nonce: ++nonce } }),
  clearFocus: () => set({ focus: null }),
  current: null,
  setCurrent: (current) => set({ current }),

  standIns: {},
  setStandIns: (pageIndex, ids) => {
    const cur = get().standIns[pageIndex] ?? [];
    if (cur.length === ids.length && cur.every((id, i) => id === ids[i])) return;
    const next = { ...get().standIns };
    if (ids.length) next[pageIndex] = ids;
    else delete next[pageIndex];
    set({ standIns: next });
  },

  dismissed: new Set(),
  dismiss: (docKey) => set({ dismissed: new Set(get().dismissed).add(docKey) }),
}));

// --- Detection cache -------------------------------------------------------------------------

const cache = new WeakMap<PdfDocument, Map<string, Promise<DetectedSlot[]>>>();

/**
 * The blanks on one page, detected once and remembered.
 *
 * Keyed by the source page and its rotation, which is what the drawing depends on. The visible
 * index only goes into the slots' keys, so a moved page is re-keyed without being re-read.
 */
export function pageSlots(
  doc: PdfDocument,
  srcPage: number,
  pageIndex: number,
  rotation: number,
): Promise<DetectedSlot[]> {
  let forDoc = cache.get(doc);
  if (!forDoc) cache.set(doc, (forDoc = new Map()));
  const id = `${srcPage}:${rotation}:${pageIndex}`;
  let hit = forDoc.get(id);
  if (!hit) {
    hit = readDetectedSlots(doc, srcPage, pageIndex, rotation).catch(() => []);
    forDoc.set(id, hit);
  }
  return hit;
}

/** Whether `rect`'s centre lies inside `box`: how an answer is matched to its blank. */
export function centreInside(
  rect: { x: number; y: number; w: number; h: number },
  box: { x: number; y: number; w: number; h: number },
): boolean {
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  return cx >= box.x && cx <= box.x + box.w && cy >= box.y && cy <= box.y + box.h;
}
