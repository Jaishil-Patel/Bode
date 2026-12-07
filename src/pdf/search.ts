import type { PdfDocument } from "./pdfWorker";
import { findEngine } from "../search/find";

export interface SearchMatch {
  /** 0-based page index this match is on. */
  pageIndex: number;
  /** Occurrence index of the match within its page (0-based), in reading order. */
  occurrenceOnPage: number;
}

/** A slice of one text item that a match covers, and which match on the page it belongs to. */
export interface ItemHit {
  start: number;
  end: number;
  occ: number;
}

/**
 * Find `query` on one page, given its text items in order. A match may run across several items
 * (one word in bold, a line the PDF split into pieces), so the result is the slices it covers,
 * grouped by item index. Items that end a line are kept apart from the next by a space.
 *
 * Both the search below and PdfPage's highlighting go through here, so the count in the find bar
 * and the highlights on the page always agree.
 */
export function pageHits(
  items: ReadonlyArray<{ str?: string; hasEOL?: boolean }>,
  query: string,
): { count: number; byItem: Map<number, ItemHit[]> } {
  const texts = items.map((it) => it.str ?? "");
  const breaks = items.map((it) => !!it.hasEOL);
  const matches = findEngine.matchSegments(texts, breaks, query);
  const byItem = new Map<number, ItemHit[]>();
  matches.forEach((pieces, occ) => {
    for (const p of pieces) {
      const list = byItem.get(p.seg);
      const hit = { start: p.start, end: p.end, occ };
      if (list) list.push(hit);
      else byItem.set(p.seg, [hit]);
    }
  });
  return { count: matches.length, byItem };
}

/** Scan every page's text for `query` (case-insensitive) and return the matches in order. */
export async function searchDocument(
  doc: PdfDocument,
  query: string,
  signal?: { cancelled: boolean }
): Promise<SearchMatch[]> {
  if (!findEngine.normalizeQuery(query)) return [];

  const matches: SearchMatch[] = [];
  for (let p = 0; p < doc.numPages; p++) {
    if (signal?.cancelled) return matches;
    const page = await doc.getPage(p + 1);
    const content = await page.getTextContent();
    const { count } = pageHits(content.items as { str?: string; hasEOL?: boolean }[], query);
    for (let occ = 0; occ < count; occ++) matches.push({ pageIndex: p, occurrenceOnPage: occ });
    page.cleanup();
  }
  return matches;
}

/** Count of matches occurring on a given page. */
export function matchesOnPage(matches: SearchMatch[], pageIndex: number): number {
  return matches.reduce((n, m) => (m.pageIndex === pageIndex ? n + 1 : n), 0);
}
