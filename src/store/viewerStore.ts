import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { readPdfBytes, readTextFile, writeTextFile } from "../platform/files";
import { baseNameOf, isRemote } from "../platform/docId";
import { renderMarkdown } from "../markdown/renderMarkdown";
import {
  loadPdfFromBytes,
  getOutline,
  isPasswordException,
  isWrongPassword,
  type OutlineItem,
} from "../pdf/usePdfDocument";
import { searchDocument, type SearchMatch } from "../pdf/search";
import { saveUnlockedPdf, exportAnnotatedPdf } from "../pdf/exportPdf";
import {
  initialManifest,
  isPristine,
  indexRemap,
  removeIds,
  sourceToVisible,
  movePages as movePagesIn,
  moveBy,
  duplicateIds,
  rotateIds,
  subsetManifest,
  type PageRef,
} from "../pdf/pageOps";
import {
  useAnnotations,
  setPageBridge,
  annotationsReady,
  type Annotation,
} from "../annotations/useAnnotations";
import { rotateAnnotation } from "../annotations/rotate";
import { useFormValues } from "../forms/useFormValues";
import type { PdfDocument } from "../pdf/pdfWorker";
import { useSettings, settingsReady } from "../settings/useSettings";

export type FitMode = "width" | "page" | "custom";

interface SearchState {
  open: boolean;
  query: string;
  busy: boolean;
  matches: SearchMatch[];
  current: number; // index into matches, -1 when none
}

interface ScrollTarget {
  page: number; // 1-based
  nonce: number; // changes every request so the viewer re-reacts, and only once per request
  offsetPts?: number; // distance from the page top (PDF points @ scale 1) for in-page link jumps
  /** Jump rather than animate. Used where the destination is a restore, not a navigation. */
  instant?: boolean;
}

/**
 * Monotonic id for scroll requests. A timestamp could repeat within a millisecond, and the viewer
 * uses this to tell "a new place to go" from "the same request, re-observed" — which is what keeps
 * a zoom from replaying whatever jump happened to be the last one.
 */
let scrollNonce = 0;
const nextNonce = () => ++scrollNonce;

/** A pending request for the password of an encrypted PDF. Bytes are cached so retries don't re-read. */
interface PasswordPrompt {
  tabId: string;
  path: string;
  name: string;
  data: Uint8Array;
  wrong: boolean; // true once a supplied password was rejected
}

/**
 * What kind of document a tab holds. PDFs go through PDF.js; Markdown is a reflowed reading view;
 * HTML is shown as-is in a sandboxed frame. The latter two are "text tabs" — both are read into
 * `textSource`, both share the source editor and the in-place save.
 */
export type DocKind = "pdf" | "md" | "html";

/** The text-document kinds: everything that isn't a PDF. */
export type TextKind = Exclude<DocKind, "pdf">;

/** Lightweight tab descriptor shown in the tab strip. */
export interface TabMeta {
  id: string;
  filePath: string;
  fileName: string;
  kind: DocKind;
}

const MD_EXTS = ["md", "markdown", "mdown", "mkd", "markdn"];
const HTML_EXTS = ["html", "htm", "xhtml"];
const kindForPath = (path: string): DocKind => {
  // Sniff the decoded file name, not the raw id: a `bode://` id is percent-encoded per segment, so
  // reading the extension off the raw string can pick up an escape instead of the real suffix.
  const ext = baseNameOf(path).split(".").pop()?.toLowerCase() ?? "";
  if (MD_EXTS.includes(ext)) return "md";
  if (HTML_EXTS.includes(ext)) return "html";
  return "pdf";
};

interface ViewerState {
  doc: PdfDocument | null;
  /** Which text view a non-PDF tab uses, and the discriminator App renders off. Null for PDF tabs. */
  textKind: TextKind | null;
  /** Raw file text for a Markdown or HTML tab (null for PDF tabs). Edited in the source editor. */
  textSource: string | null;
  /**
   * Rendered HTML for a Markdown tab, driving the reflowed reading view. Null for HTML tabs —
   * those need no render step, the sandboxed frame takes `textSource` directly.
   */
  previewHtml: string | null;
  /** True while a text tab shows the source editor instead of the preview. */
  textEditing: boolean;
  /** True when the source has unsaved edits. */
  textDirty: boolean;
  /**
   * Set when the user has trusted this HTML tab, letting its scripts run. Holds the `bodehtml://`
   * URL the backend serves the file from; null means the default scriptless sandbox. Never
   * persisted — trust is per tab, for this session only.
   */
  htmlTrustedUrl: string | null;
  /** Bumped after a save so a trusted frame reloads instead of showing the pre-edit page. */
  htmlReloadNonce: number;
  fileName: string | null;
  filePath: string | null;
  /**
   * Number of pages the viewer shows — the manifest length, which is the source page count until
   * pages are removed. Everything user-facing (page counter, navigation, annotations) counts here.
   */
  numPages: number;
  /**
   * Staged page order for this tab. Diverges from the source once pages are removed or reordered,
   * and is applied to the file only on save. Empty for Markdown tabs.
   */
  pages: PageRef[];
  /** True while the sidebar is in page-organize mode. Transient UI state, never persisted. */
  organizeOpen: boolean;
  /** Page size at scale 1.0, used as the uniform model for scroll virtualization. */
  baseSize: { width: number; height: number };
  outline: OutlineItem[];

  currentPage: number; // 1-based, the page most in view
  fitMode: FitMode;
  customScale: number;
  scale: number; // resolved scale the viewer last applied (display only)

  loading: boolean;
  error: string | null;

  search: SearchState;
  scrollTarget: ScrollTarget | null;

  /** Set when an encrypted PDF is waiting for the user to type a password. */
  passwordPrompt: PasswordPrompt | null;
  /** Paths of open PDFs unlocked with a password this session — gates the "Save unlocked copy" action. */
  encryptedPaths: string[];

  // Open documents. In "tabs" mode this can hold several; in "windows" mode each window
  // keeps a single entry. The top-level fields above mirror whichever tab is active.
  tabs: TabMeta[];
  activeTabId: string | null;

  openWithDialog: () => Promise<void>;
  openPath: (path: string) => Promise<void>;
  reloadActive: () => Promise<void>;
  submitPassword: (password: string) => Promise<void>;
  cancelPassword: () => void;
  exportUnlocked: () => Promise<void>;
  saveAnnotated: () => Promise<void>;

  setOrganizeOpen: (open: boolean) => void;
  removePages: (ids: string[]) => void;
  reorderPages: (ids: string[], toIndex: number) => void;
  /** Move the pages one slot up (-1) or down (+1). */
  movePagesBy: (ids: string[], delta: -1 | 1) => void;
  /** Copy the pages, each copy placed right after its original. */
  duplicatePages: (ids: string[]) => void;
  /** Turn the pages a quarter turn (90 clockwise, -90 counter-clockwise); annotations turn too. */
  rotatePages: (ids: string[], delta: 90 | -90) => void;
  /** Write just these pages, with their annotations, to a new file. The open document is untouched. */
  extractPages: (ids: string[]) => Promise<void>;
  resetPageEdits: () => void;
  /** True when the staged page order differs from the file on disk. */
  hasPageEdits: () => boolean;

  switchTab: (id: string) => void;
  closeTab: (id: string) => void;
  /** Move a tab to a new index in the strip (drag-to-reorder). */
  moveTab: (id: string, toIndex: number) => void;
  close: () => void;

  toggleTextEdit: (on?: boolean) => void;
  setTextSource: (text: string) => void;
  saveText: () => Promise<void>;
  /** Turn "trusted page" mode on/off for the active HTML tab. */
  setHtmlTrusted: (on: boolean) => Promise<void>;

  setFitMode: (m: FitMode) => void;
  zoomIn: () => void;
  zoomOut: () => void;
  zoomBy: (factor: number) => void;
  resetZoom: () => void;
  setResolvedScale: (s: number) => void;

  setCurrentPage: (p: number) => void;
  goToPage: (p: number) => void;
  goToPdfDestination: (pageIndex: number, topPts?: number) => void;
  nextPage: () => void;
  prevPage: () => void;

  toggleSearch: (open?: boolean) => void;
  runSearch: (query: string) => Promise<void>;
  /**
   * A Markdown or HTML view reporting how many matches it found for `query`. Those tabs are
   * searched where they are displayed, not here, because only the view has the rendered text.
   */
  reportTextMatches: (query: string, count: number) => void;
  clearSearch: () => void;
  nextMatch: () => void;
  prevMatch: () => void;
  currentMatch: () => SearchMatch | null;
}

/** The zoom every PDF opens at, and the one Ctrl+0 returns to. */
const DEFAULT_ZOOM = 1.45;

const ZOOM_STEPS = [0.25, 0.5, 0.67, 0.8, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];
let searchToken = 0;

/** Per-tab heavy state, kept outside the reactive store and restored on tab switch. */
type TabSnapshot = Pick<
  ViewerState,
  | "doc"
  | "textKind"
  | "textSource"
  | "previewHtml"
  | "textEditing"
  | "textDirty"
  | "htmlTrustedUrl"
  | "htmlReloadNonce"
  | "fileName"
  | "filePath"
  | "numPages"
  | "pages"
  | "baseSize"
  | "outline"
  | "currentPage"
  | "fitMode"
  | "customScale"
  | "scale"
  | "search"
  | "scrollTarget"
>;
const tabStates = new Map<string, TabSnapshot>();

/**
 * Passwords used to unlock encrypted PDFs this session, keyed by file path. Kept out of the
 * reactive store (and never persisted) so the secret doesn't leak into components or devtools —
 * the store only exposes `encryptedPaths` for UI gating. Used to write an unlocked copy on demand.
 */
const pdfPasswords = new Map<string, string>();

const newTabId = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `t_${Date.now()}_${Math.random().toString(36).slice(2)}`;

// Decodes as well as splitting, so percent-escapes from a `bode://` id or a `content://` URI never
// reach a tab title or the toolbar.
const baseName = baseNameOf;
const emptySearch = (): SearchState => ({ open: false, query: "", busy: false, matches: [], current: -1 });

/** Snapshot the currently-active tab's live state so it can be restored later. */
function captureActive(get: () => ViewerState): TabSnapshot {
  const s = get();
  return {
    doc: s.doc,
    textKind: s.textKind,
    textSource: s.textSource,
    previewHtml: s.previewHtml,
    textEditing: s.textEditing,
    textDirty: s.textDirty,
    htmlTrustedUrl: s.htmlTrustedUrl,
    htmlReloadNonce: s.htmlReloadNonce,
    fileName: s.fileName,
    filePath: s.filePath,
    numPages: s.numPages,
    pages: s.pages,
    baseSize: s.baseSize,
    outline: s.outline,
    currentPage: s.currentPage,
    fitMode: s.fitMode,
    customScale: s.customScale,
    scale: s.scale,
    search: s.search,
    scrollTarget: s.scrollTarget,
  };
}

const EMPTY_DOC_STATE = {
  doc: null,
  textKind: null as TextKind | null,
  textSource: null as string | null,
  previewHtml: null as string | null,
  textEditing: false,
  textDirty: false,
  htmlTrustedUrl: null as string | null,
  htmlReloadNonce: 0,
  fileName: null,
  filePath: null,
  numPages: 0,
  pages: [] as PageRef[],
  baseSize: { width: 612, height: 792 },
  outline: [] as OutlineItem[],
  currentPage: 1,
  loading: false,
  error: null as string | null,
  search: emptySearch(),
  scrollTarget: null as ScrollTarget | null,
};

/**
 * Build a PDF tab snapshot from already-read bytes via PDF.js, restoring the last-read page if
 * there is one. `password` is forwarded for encrypted PDFs; an encrypted file with a missing or
 * wrong password rejects with a PasswordException the caller handles.
 */
async function buildPdfSnapshot(
  path: string,
  name: string,
  data: Uint8Array,
  password?: string,
): Promise<TabSnapshot> {
  // PDF.js transfers (detaches) the buffer to its worker, so give it a fresh copy each call —
  // otherwise a password retry would reuse an already-detached buffer and postMessage would throw.
  const doc = await loadPdfFromBytes(data.slice(), password);
  const first = await doc.getPage(1);
  const vp = first.getViewport({ scale: 1 });
  const outline = await getOutline(doc).catch(() => []);

  // Keyed by doc key so the page you stopped on carries across devices, not just across sessions.
  // A file opened at launch can get here before the saved positions have been read.
  await settingsReady();
  const settings = useSettings.getState();
  const key = settings.docKey(path);
  const last = settings.lastPositions[key];
  // Unsaved page edits from an earlier visit. The annotations were stored against that page order,
  // so it has to come back with them.
  await annotationsReady();
  const pages = stagedManifest(useAnnotations.getState().pageEdits[key], doc.numPages);
  const startPage = last && last.page > 1 ? Math.min(last.page, pages.length) : 1;

  return {
    doc,
    textKind: null,
    textSource: null,
    previewHtml: null,
    textEditing: false,
    textDirty: false,
    htmlTrustedUrl: null,
    htmlReloadNonce: 0,
    fileName: name,
    filePath: path,
    numPages: pages.length,
    pages,
    baseSize: { width: vp.width, height: vp.height },
    outline,
    currentPage: 1,
    fitMode: "custom",
    customScale: DEFAULT_ZOOM,
    scale: 1,
    search: emptySearch(),
    scrollTarget: startPage > 1 ? { page: startPage, nonce: nextNonce(), instant: true } : null,
  };
}

/**
 * The saved manifest if it still fits the file, else the file's own page order. One that names a
 * page the file does not have was made against a different version of it, and cannot be replayed.
 */
function stagedManifest(saved: PageRef[] | undefined, numPages: number): PageRef[] {
  const fits =
    Array.isArray(saved) &&
    saved.length > 0 &&
    saved.every(
      (p) =>
        typeof p?.id === "string" &&
        Number.isInteger(p.srcPage) &&
        p.srcPage >= 1 &&
        p.srcPage <= numPages &&
        [0, 90, 180, 270].includes(p.rotation),
    );
  return fits ? saved : initialManifest(numPages);
}

/**
 * Read a text document. Markdown is rendered up front for the reflowed reading view; HTML is kept
 * as source only — HtmlView hands it straight to a sandboxed frame, so there is nothing to render.
 */
async function loadTextTab(path: string, name: string, kind: TextKind): Promise<TabSnapshot> {
  const source = await readTextFile(path);

  // Re-apply a trust decision the user made in an earlier session. The backend's allowlist is
  // in-memory, so this also re-registers the file's directory for the protocol handler.
  let htmlTrustedUrl: string | null = null;
  if (kind === "html") {
    await settingsReady(); // a launch-file open can beat hydration; don't read settings too early
    if (useSettings.getState().trustedHtml.includes(path)) {
      htmlTrustedUrl = await invoke<string>("trust_html_file", { path }).catch(() => null);
    }
  }

  return {
    doc: null,
    textKind: kind,
    textSource: source,
    previewHtml: kind === "md" ? renderMarkdown(source) : null,
    textEditing: false,
    textDirty: false,
    htmlTrustedUrl,
    htmlReloadNonce: 0,
    fileName: name,
    filePath: path,
    numPages: 0,
    pages: [],
    baseSize: { width: 612, height: 792 },
    outline: [],
    currentPage: 1,
    fitMode: "width",
    customScale: 1,
    scale: 1,
    search: emptySearch(),
    scrollTarget: null,
  };
}

/**
 * Publish an edited page manifest and bring everything that counts in visible page numbers back
 * into agreement with it: the page count, the annotations (via `remap`), the current page, and any
 * search results — whose page indexes were resolved against the old order and would now mislead.
 */
function commitPages(
  set: (partial: Partial<ViewerState>) => void,
  get: () => ViewerState,
  next: PageRef[],
  remap: ReadonlyMap<number, number>,
  transform?: (a: Annotation, fromIndex: number) => Annotation,
) {
  const { filePath, currentPage, search, pages: before, doc } = get();
  if (filePath) {
    // One undo step for the page edit and the annotations it carried along. The new manifest is
    // kept with them (unless it is the file's own order again), so a reopen finds both as they were.
    const after = doc && isPristine(next, doc.numPages) ? null : next;
    useAnnotations
      .getState()
      .recordPageEdit(useSettings.getState().docKey(filePath), before, after, remap, transform);
  }

  // Follow the page the reader was on; if it was the one removed, stay at that position in the
  // shortened document instead of jumping to the top.
  const followed = remap.get(currentPage - 1);
  const page = Math.min(
    Math.max(followed !== undefined ? followed + 1 : currentPage, 1),
    Math.max(next.length, 1),
  );

  set({
    pages: next,
    numPages: next.length,
    currentPage: page,
    search: search.matches.length ? { ...search, matches: [], current: -1 } : search,
    // Page positions shifted under the reader — re-anchor the scroll on the page they were reading.
    scrollTarget: { page, nonce: nextNonce() },
  });
}

export const useViewer = create<ViewerState>((set, get) => ({
  doc: null,
  textKind: null,
  textSource: null,
  previewHtml: null,
  textEditing: false,
  textDirty: false,
  htmlTrustedUrl: null,
  htmlReloadNonce: 0,
  fileName: null,
  filePath: null,
  numPages: 0,
  pages: [],
  organizeOpen: false,
  baseSize: { width: 612, height: 792 }, // US Letter @ 72dpi fallback
  outline: [],

  currentPage: 1,
  fitMode: "width",
  customScale: 1,
  scale: 1,

  loading: false,
  error: null,

  search: emptySearch(),
  scrollTarget: null,

  passwordPrompt: null,
  encryptedPaths: [],

  tabs: [],
  activeTabId: null,

  openWithDialog: async () => {
    const selected = await openDialog({
      multiple: true,
      filters: [
        { name: "Documents", extensions: ["pdf", "md", "markdown", "html", "htm"] },
        { name: "PDF", extensions: ["pdf"] },
        { name: "Markdown", extensions: ["md", "markdown"] },
        { name: "HTML", extensions: ["html", "htm"] },
      ],
    });
    const paths = Array.isArray(selected) ? selected : typeof selected === "string" ? [selected] : [];
    for (const p of paths) await get().openPath(p);
  },

  openPath: async (path: string) => {
    // Already open here — just focus its tab.
    const existing = get().tabs.find((t) => t.filePath === path);
    if (existing) {
      get().switchTab(existing.id);
      return;
    }

    // Open in a new tab, capturing the outgoing tab's state first.
    const outgoing = get().activeTabId;
    if (outgoing) tabStates.set(outgoing, captureActive(get));
    const id = newTabId();
    const name = baseName(path);
    const kind = kindForPath(path);
    set({
      tabs: [...get().tabs, { id, filePath: path, fileName: name, kind }],
      activeTabId: id,
      ...EMPTY_DOC_STATE,
      fileName: name,
      filePath: path,
      loading: true,
    });

    try {
      let loaded: TabSnapshot;
      if (kind !== "pdf") {
        loaded = await loadTextTab(path, name, kind);
      } else {
        const data = await readPdfBytes(path);
        try {
          loaded = await buildPdfSnapshot(path, name, data);
        } catch (e) {
          // Encrypted PDF: hold the bytes and ask for a password instead of erroring out.
          if (isPasswordException(e)) {
            set({ loading: false, passwordPrompt: { tabId: id, path, name, data, wrong: false } });
            return;
          }
          throw e;
        }
      }
      useSettings.getState().addRecent(path, name);
      tabStates.set(id, loaded);
      // The user may have switched away while this loaded; only publish if still active.
      if (get().activeTabId === id) set({ ...loaded, loading: false, error: null });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (get().activeTabId === id) set({ loading: false, error: msg });
    }
  },

  /**
   * Re-read the active document and replace what is on screen, keeping the tab where it is.
   *
   * This is what "Update" does when a paired device turns out to have newer bytes. Closing and
   * reopening the tab would lose its place in the tab bar and, in windows mode, could open a second
   * window for a document already on screen.
   */
  reloadActive: async () => {
    const { activeTabId, filePath, fileName } = get();
    if (!activeTabId || !filePath) return;
    const name = fileName ?? baseName(filePath);
    const kind = kindForPath(filePath);
    set({ loading: true, error: null });
    try {
      const loaded =
        kind === "pdf"
          ? await buildPdfSnapshot(filePath, name, await readPdfBytes(filePath))
          : await loadTextTab(filePath, name, kind);
      tabStates.set(activeTabId, loaded);
      // The file was re-read, so older manifests describe pages that may no longer exist as they were.
      useAnnotations.getState().forgetPageHistory(useSettings.getState().docKey(filePath));
      // The user may have switched tabs while this was reading; only publish if still active.
      if (get().activeTabId === activeTabId) set({ ...loaded, loading: false, error: null });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (get().activeTabId === activeTabId) set({ loading: false, error: msg });
    }
  },

  submitPassword: async (password) => {
    const prompt = get().passwordPrompt;
    if (!prompt) return;
    const { tabId, path, name, data } = prompt;
    try {
      const loaded = await buildPdfSnapshot(path, name, data, password);
      useSettings.getState().addRecent(path, name);
      tabStates.set(tabId, loaded);
      // Remember the password (out of the reactive store) so we can write an unlocked copy later,
      // and flag the path so the "Save unlocked copy" command appears for it.
      pdfPasswords.set(path, password);
      set({
        passwordPrompt: null,
        encryptedPaths: get().encryptedPaths.includes(path)
          ? get().encryptedPaths
          : [...get().encryptedPaths, path],
      });
      // Only publish to the visible viewer if this tab is still the active one.
      if (get().activeTabId === tabId) set({ ...loaded, loading: false, error: null });
    } catch (e) {
      // Wrong password: keep the modal open and flag it. Anything else is a real failure.
      if (isWrongPassword(e)) {
        set({ passwordPrompt: { ...prompt, wrong: true } });
      } else {
        const msg = e instanceof Error ? e.message : String(e);
        set({ passwordPrompt: null });
        if (get().activeTabId === tabId) set({ error: msg });
      }
    }
  },

  cancelPassword: () => {
    const prompt = get().passwordPrompt;
    if (!prompt) return;
    set({ passwordPrompt: null });
    get().closeTab(prompt.tabId); // drop the half-opened tab we created for this file
  },

  exportUnlocked: async () => {
    const path = get().filePath;
    if (!path) return;
    const password = pdfPasswords.get(path);
    if (!password) return; // not an unlocked-this-session PDF — action shouldn't have been offered
    try {
      await saveUnlockedPdf(path, password);
    } catch (e) {
      set({ error: `Save failed: ${e instanceof Error ? e.message : String(e)}` });
    }
  },

  saveAnnotated: async () => {
    const path = get().filePath;
    if (!path) return;
    const key = useSettings.getState().docKey(path);
    const annotations = useAnnotations.getState().byFile[key] ?? [];
    const formValues = useFormValues.getState().byFile[key];
    const password = pdfPasswords.get(path); // set only for PDFs unlocked this session
    // Only pass the manifest when it actually differs, so an untouched document is still saved by
    // drawing on its own pages rather than being rebuilt page by page.
    const manifest = get().hasPageEdits() ? get().pages : undefined;
    // pdf-lib can't keep the encryption, so saving an encrypted PDF necessarily drops the password.
    // Only do that when the user has opted in; otherwise point them at the explicit action.
    if (password && !useSettings.getState().layout.removePasswordOnSave) {
      set({
        error:
          "This PDF is password-protected. Turn on “Remove password when saving” in Settings, or use “Save unlocked copy”.",
      });
      return;
    }
    try {
      const result = await exportAnnotatedPdf(
        path,
        annotations,
        password,
        manifest,
        formValues,
      );
      if (!result.saved) return; // the user cancelled the dialog
      // Saved over the document itself: every mark and answer is now part of its pages. Left in the
      // stores they would be drawn a second time, as live boxes, on top of their own flattened copy
      // — so drop them and show the file as it now is on disk.
      const overwrote = !!result.path && useSettings.getState().docKey(result.path) === key;
      if (overwrote) {
        useAnnotations.getState().clearFile(key);
        // Answers that could not be flattened are still live fields in the file, holding exactly
        // these values; those stay.
        if (result.formLeftEditable) useFormValues.getState().markSaved(key);
        else useFormValues.getState().clearDoc(key);
        await get().reloadActive();
      } else {
        // The answers are now in a file, so the form is no longer unsaved work.
        useFormValues.getState().markSaved(key);
      }
      // Saving normally bakes the answers in; say so when it could not, because the difference
      // only shows up when someone else opens the file and finds the fields still editable.
      if (result.formLeftEditable) {
        set({
          error:
            "Saved, but the answers could not be baked into the page — some use characters Bode can't draw. They are still in the file as editable form fields.",
        });
      }
    } catch (e) {
      set({ error: `Save failed: ${e instanceof Error ? e.message : String(e)}` });
    }
  },

  setOrganizeOpen: (open) => {
    if (open === get().organizeOpen) return;
    // The viewer is unmounted while organizing, so on the way back it has to be told where to be —
    // otherwise it would open at the top of the document.
    set(
      open
        ? { organizeOpen: true }
        : {
            organizeOpen: false,
            scrollTarget: { page: get().currentPage, nonce: nextNonce(), instant: true },
          },
    );
  },

  removePages: (ids) => {
    const idSet = new Set(ids);
    const before = get().pages;
    const next = removeIds(before, idSet);
    if (next.length === before.length) return; // nothing matched
    if (next.length === 0) {
      set({ error: "A PDF needs at least one page." });
      return;
    }
    commitPages(set, get, next, indexRemap(before, next));
  },

  reorderPages: (ids, toIndex) => {
    const before = get().pages;
    const next = movePagesIn(before, new Set(ids), toIndex);
    if (next.every((p, i) => p.id === before[i]?.id)) return; // no-op drop
    commitPages(set, get, next, indexRemap(before, next));
  },

  movePagesBy: (ids, delta) => {
    const before = get().pages;
    const next = moveBy(before, new Set(ids), delta);
    if (next === before) return; // already at the end
    commitPages(set, get, next, indexRemap(before, next));
  },

  duplicatePages: (ids) => {
    const before = get().pages;
    const next = duplicateIds(before, new Set(ids));
    if (next.length === before.length) return;
    commitPages(set, get, next, indexRemap(before, next));
  },

  rotatePages: (ids, delta) => {
    const { pages: before, baseSize } = get();
    const idSet = new Set(ids);
    const next = rotateIds(before, idSet, delta);
    // Annotations are stored in the page's display space, which turns with the page.
    const turned = new Set(before.flatMap((p, i) => (idSet.has(p.id) ? [i] : [])));
    commitPages(set, get, next, indexRemap(before, next), (a, from) => {
      if (!turned.has(from)) return a;
      const { width, height } = displaySize(baseSize, before[from].rotation);
      return rotateAnnotation(a, width, height, delta);
    });
  },

  extractPages: async (ids) => {
    const { filePath, pages } = get();
    if (!filePath) return;
    const sub = subsetManifest(pages, new Set(ids));
    if (sub.length === 0) return;
    const key = useSettings.getState().docKey(filePath);
    const remap = indexRemap(pages, sub);
    const annotations = (useAnnotations.getState().byFile[key] ?? []).flatMap((a) => {
      const to = remap.get(a.pageIndex);
      return to === undefined ? [] : [{ ...a, pageIndex: to } as Annotation];
    });
    const password = pdfPasswords.get(filePath);
    // Same rule as Save: pdf-lib can't keep the encryption, so only drop it when allowed to.
    if (password && !useSettings.getState().layout.removePasswordOnSave) {
      set({
        error:
          "This PDF is password-protected. Turn on “Remove password when saving” in Settings to extract pages.",
      });
      return;
    }
    try {
      const result = await exportAnnotatedPdf(
        filePath,
        annotations,
        password,
        sub,
        useFormValues.getState().byFile[key],
        "-pages.pdf",
      );
      if (result.saved && result.formLeftEditable) {
        set({
          error:
            "Extracted, but some answers could not be baked into the page. They are still in the file as editable form fields.",
        });
      }
    } catch (e) {
      set({ error: `Extract failed: ${e instanceof Error ? e.message : String(e)}` });
    }
  },

  resetPageEdits: () => {
    const { doc, pages } = get();
    if (!doc) return;
    const fresh = initialManifest(doc.numPages);
    // A fresh manifest has new ids, so annotations can't be matched by id — send each one back to
    // the source page it is sitting on, which is exactly where that page lands in source order.
    const remap = new Map<number, number>();
    pages.forEach((p, i) => remap.set(i, p.srcPage - 1));
    commitPages(set, get, fresh, remap);
  },

  hasPageEdits: () => {
    const { doc, pages } = get();
    return !!doc && !isPristine(pages, doc.numPages);
  },

  switchTab: (id) => {
    if (id === get().activeTabId) return;
    const cur = get().activeTabId;
    if (cur) tabStates.set(cur, captureActive(get));
    searchToken++; // drop any in-flight search from the old tab
    const snap = tabStates.get(id);
    if (snap) {
      // Re-issue a scroll to the page the user left off on — the viewer's scroll container
      // keeps its old offset across the switch, so nudge it back to this tab's position.
      // It has to be a jump, not an animation: while a smooth scroll is still travelling, the
      // container's offset still reads as the *outgoing* tab's position, and the page tracker
      // would tag this tab with that page before the animation ever arrived.
      const scrollTarget = { page: snap.currentPage, nonce: nextNonce(), instant: true };
      set({ ...snap, scrollTarget, activeTabId: id, loading: false, error: null });
    } else {
      // Target is still loading (no snapshot yet) — show its name and let the loader publish.
      const meta = get().tabs.find((t) => t.id === id);
      set({
        ...EMPTY_DOC_STATE,
        activeTabId: id,
        fileName: meta?.fileName ?? null,
        filePath: meta?.filePath ?? null,
        loading: true,
      });
    }
  },

  closeTab: (id) => {
    tabStates.get(id)?.doc?.destroy();
    tabStates.delete(id);
    const tabs = get().tabs;
    const idx = tabs.findIndex((t) => t.id === id);
    const remaining = tabs.filter((t) => t.id !== id);

    // Forget any unlock password for this file (paths are unique per tab — openPath dedupes).
    const closedPath = tabs[idx]?.filePath;
    if (closedPath) {
      pdfPasswords.delete(closedPath);
      const encryptedPaths = get().encryptedPaths.filter((p) => p !== closedPath);
      if (encryptedPaths.length !== get().encryptedPaths.length) set({ encryptedPaths });
    }

    if (get().activeTabId !== id) {
      set({ tabs: remaining });
      return;
    }

    // Closing the active tab: fall back to a neighbour, or empty out if it was the last.
    const next = remaining[idx] ?? remaining[idx - 1] ?? null;
    set({ tabs: remaining, activeTabId: null });
    if (next) {
      get().switchTab(next.id);
    } else {
      set({ ...EMPTY_DOC_STATE });
    }
  },

  moveTab: (id, toIndex) => {
    const tabs = get().tabs;
    const from = tabs.findIndex((t) => t.id === id);
    if (from < 0) return;
    const to = Math.min(Math.max(toIndex, 0), tabs.length - 1);
    if (from === to) return;
    const next = tabs.slice();
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    set({ tabs: next });
  },

  close: () => {
    const id = get().activeTabId;
    if (id) get().closeTab(id);
  },

  toggleTextEdit: (on) => {
    const { textKind, textSource, textEditing } = get();
    if (textSource == null) return; // not a text tab
    const next = on ?? !textEditing;
    // Leaving the editor: re-render the Markdown preview from the (possibly edited) source.
    // HTML needs no equivalent — its frame reads `textSource` directly.
    if (!next && textEditing && textKind === "md") set({ previewHtml: renderMarkdown(textSource) });
    set({ textEditing: next });
  },
  setTextSource: (text) => {
    if (get().textSource == null) return;
    set({ textSource: text, textDirty: true });
  },
  saveText: async () => {
    const { filePath, textKind, textSource, textDirty, htmlTrustedUrl, htmlReloadNonce } = get();
    if (!filePath || textSource == null || !textDirty) return;
    try {
      await writeTextFile(filePath, textSource);
      // Refresh the preview to match exactly what's now on disk, and clear the dirty flag. A
      // trusted frame reads the file over the protocol, so it needs a reload rather than a re-render.
      set({
        textDirty: false,
        ...(textKind === "md" ? { previewHtml: renderMarkdown(textSource) } : {}),
        ...(htmlTrustedUrl ? { htmlReloadNonce: htmlReloadNonce + 1 } : {}),
      });
    } catch (e) {
      set({ error: `Save failed: ${e instanceof Error ? e.message : String(e)}` });
    }
  },

  setHtmlTrusted: async (on) => {
    const { textKind, filePath } = get();
    if (textKind !== "html" || !filePath) return;
    // A page from another device stays in the scriptless sandbox. Trusting it would hand an origin
    // (and a persistent storage bucket) to bytes a peer supplied, and its relative images and
    // stylesheets live on that device anyway, so they would not resolve here.
    if (isRemote(filePath)) {
      set({ error: "Pages from another device can't be trusted to run scripts." });
      return;
    }
    if (!on) {
      set({ htmlTrustedUrl: null });
      useSettings.getState().setHtmlTrust(filePath, false);
      return;
    }
    try {
      // The backend registers the file's directory as trusted and hands back the URL to load.
      const url = await invoke<string>("trust_html_file", { path: filePath });
      set({ htmlTrustedUrl: url, error: null });
      // Remember the choice so the page just works the next time it's opened.
      useSettings.getState().setHtmlTrust(filePath, true);
    } catch (e) {
      set({ error: `Could not run this page: ${e instanceof Error ? e.message : String(e)}` });
    }
  },

  setFitMode: (m) => set({ fitMode: m }),
  zoomIn: () => {
    const cur = get().scale;
    const next = ZOOM_STEPS.find((s) => s > cur + 0.001) ?? cur * 1.25;
    set({ fitMode: "custom", customScale: next });
  },
  zoomOut: () => {
    const cur = get().scale;
    const next = [...ZOOM_STEPS].reverse().find((s) => s < cur - 0.001) ?? cur * 0.8;
    set({ fitMode: "custom", customScale: next });
  },
  zoomBy: (factor) => {
    // Base off customScale while already zooming: `scale` only catches up after the viewer
    // re-renders, so several gesture events in one frame would all compound off a stale value.
    const { fitMode, customScale, scale } = get();
    const base = fitMode === "custom" ? customScale : scale;
    const next = Math.min(Math.max(base * factor, 0.1), 6);
    set({ fitMode: "custom", customScale: next });
  },
  resetZoom: () => set({ fitMode: "custom", customScale: DEFAULT_ZOOM }),
  setResolvedScale: (s) => {
    if (Math.abs(s - get().scale) > 0.0001) set({ scale: s });
  },

  setCurrentPage: (p) => {
    if (p !== get().currentPage) {
      set({ currentPage: p });
      const { filePath } = get();
      if (filePath) {
        const settings = useSettings.getState();
        settings.savePosition(settings.docKey(filePath), p);
      }
    }
  },
  goToPage: (p) => {
    const page = Math.min(Math.max(1, Math.round(p)), get().numPages || 1);
    set({ scrollTarget: { page, nonce: nextNonce() } });
  },
  goToPdfDestination: (pageIndex, topPts) => {
    // Outline entries and link targets are resolved against the source document, so translate
    // them into visible page numbers before scrolling. A removed page has nowhere to jump to.
    const visible = sourceToVisible(get().pages).get(pageIndex);
    if (get().pages.length && visible === undefined) return;
    const page = Math.min(Math.max(1, (visible ?? pageIndex) + 1), get().numPages || 1);
    // Dest y is from the page bottom; convert to a from-top offset using the uniform page height.
    // A turned page's destination isn't measured from its top any more, so land on the page itself.
    const turned = !!get().pages[page - 1]?.rotation;
    const offsetPts =
      typeof topPts === "number" && !turned
        ? Math.max(0, get().baseSize.height - topPts)
        : undefined;
    set({ scrollTarget: { page, offsetPts, nonce: nextNonce() } });
  },
  nextPage: () => get().goToPage(get().currentPage + 1),
  prevPage: () => get().goToPage(get().currentPage - 1),

  toggleSearch: (open) => {
    const next = open ?? !get().search.open;
    set((st) => ({ search: { ...st.search, open: next } }));
  },
  runSearch: async (query) => {
    const { doc, textKind } = get();
    const token = ++searchToken;
    // Markdown and HTML tabs are searched by their view (see useTextFind), which answers through
    // reportTextMatches. Their matches are numbered in reading order, all on "page" 0.
    if (textKind) {
      const q = query.trim();
      set((st) => ({
        search: { ...st.search, query, busy: !!q, matches: [], current: -1 },
      }));
      return;
    }
    set((st) => ({ search: { ...st.search, query, busy: true } }));
    if (!doc || !query.trim()) {
      set((st) => ({ search: { ...st.search, busy: false, matches: [], current: -1 } }));
      return;
    }
    const found = await searchDocument(doc, query.trim());
    if (token !== searchToken) return; // a newer search (or tab switch) superseded this one
    // The search walks the source document, so its page indexes are in source space. Translate to
    // visible pages and drop hits on pages the user has removed.
    const toVisible = sourceToVisible(get().pages);
    const matches = found.flatMap((m) => {
      const visible = toVisible.get(m.pageIndex);
      return visible === undefined ? [] : [{ ...m, pageIndex: visible }];
    });
    set((st) => ({
      search: { ...st.search, busy: false, matches, current: matches.length ? 0 : -1 },
    }));
    if (matches.length) get().goToPage(matches[0].pageIndex + 1);
  },
  reportTextMatches: (query, count) => {
    const { search } = get();
    if (query !== search.query.trim()) return; // an answer to a search that was since replaced
    // A trusted HTML page counts its own matches, so the number comes from page code: keep it sane.
    if (!Number.isInteger(count) || count < 0) return;
    count = Math.min(count, 100_000);
    if (!search.busy && search.matches.length === count) return;
    const current = count ? (search.current >= 0 && search.current < count ? search.current : 0) : -1;
    const matches = Array.from({ length: count }, (_, i) => ({ pageIndex: 0, occurrenceOnPage: i }));
    set({ search: { ...search, busy: false, matches, current } });
  },
  clearSearch: () => {
    searchToken++;
    set((st) => ({
      search: { ...st.search, query: "", busy: false, matches: [], current: -1 },
    }));
  },
  nextMatch: () => {
    const { matches, current } = get().search;
    if (!matches.length) return;
    const idx = (current + 1) % matches.length;
    set((st) => ({ search: { ...st.search, current: idx } }));
    if (get().doc) get().goToPage(matches[idx].pageIndex + 1);
  },
  prevMatch: () => {
    const { matches, current } = get().search;
    if (!matches.length) return;
    const idx = (current - 1 + matches.length) % matches.length;
    set((st) => ({ search: { ...st.search, current: idx } }));
    if (get().doc) get().goToPage(matches[idx].pageIndex + 1);
  },
  currentMatch: () => {
    const { matches, current } = get().search;
    return current >= 0 ? matches[current] ?? null : null;
  },
}));

/** A page's on-screen size at scale 1, given the extra rotation it carries. */
export function displaySize(
  base: { width: number; height: number },
  rotation: PageRef["rotation"],
): { width: number; height: number } {
  return rotation % 180 === 0 ? base : { width: base.height, height: base.width };
}

/*
 * Let undo and redo reach the page manifests. History is keyed by doc key; a document may be the
 * active tab (live state) or a background one (its snapshot in `tabStates`).
 */
const keyOf = (path: string) => useSettings.getState().docKey(path);
setPageBridge({
  get: (file) => {
    const s = useViewer.getState();
    if (s.filePath && keyOf(s.filePath) === file) return s.doc ? s.pages : undefined;
    const tab = s.tabs.find((t) => keyOf(t.filePath) === file);
    const snap = tab && tabStates.get(tab.id);
    return snap?.doc ? snap.pages : undefined;
  },
  restore: (file, pages) => {
    const s = useViewer.getState();
    if (s.filePath && keyOf(s.filePath) === file && s.doc) {
      const page = Math.min(Math.max(s.currentPage, 1), Math.max(pages.length, 1));
      useViewer.setState({
        pages,
        numPages: pages.length,
        currentPage: page,
        search: s.search.matches.length ? { ...s.search, matches: [], current: -1 } : s.search,
        scrollTarget: { page, nonce: nextNonce() },
      });
      return;
    }
    const tab = s.tabs.find((t) => keyOf(t.filePath) === file);
    const snap = tab && tabStates.get(tab.id);
    if (!tab || !snap?.doc) return;
    tabStates.set(tab.id, {
      ...snap,
      pages,
      numPages: pages.length,
      currentPage: Math.min(Math.max(snap.currentPage, 1), Math.max(pages.length, 1)),
    });
  },
});
