import "./findEngine.js";

/** One run of characters a match covers inside a single text segment. */
export interface MatchPiece {
  seg: number;
  start: number;
  end: number;
}

interface FindEngine {
  matchSegments(texts: string[], breaks: (boolean | "hard")[] | null, query: string): MatchPiece[][];
  normalizeQuery(query: string): string;
  findInDocument(
    doc: Document,
    query: string,
    current: number,
    options?: { root?: Node; scroll?: boolean; style?: boolean },
  ): { count: number; rect: DOMRect | null };
  clear(doc: Document): void;
}

/** The engine in findEngine.js, which installs itself on the global object when imported. */
export const findEngine = (globalThis as unknown as { __bodeFind: FindEngine }).__bodeFind;
