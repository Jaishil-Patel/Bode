import { describe, expect, it } from "vitest";
import { findEngine } from "./find";
import { pageHits } from "../pdf/search";

const { matchSegments, normalizeQuery } = findEngine;

describe("matchSegments", () => {
  it("finds a phrase split across segments, as formatting splits it", () => {
    // "foo **bar** baz" renders as three text nodes.
    const m = matchSegments(["foo ", "bar", " baz"], [false, false, true], "foo bar");
    expect(m).toEqual([
      [
        { seg: 0, start: 0, end: 4 }, // the space after "foo" is part of the phrase
        { seg: 1, start: 0, end: 3 },
      ],
    ]);
  });

  it("ignores case and collapses whitespace on both sides", () => {
    expect(matchSegments(["Hello\n   World"], null, "hello  world")).toHaveLength(1);
  });

  it("keeps blocks apart with a space, so words never fuse across them", () => {
    expect(matchSegments(["Title", "Body"], [true, true], "titlebody")).toHaveLength(0);
    expect(matchSegments(["Title", "Body"], [true, true], "title body")).toHaveLength(1);
  });

  it("never matches across a hard edge, such as two paragraphs", () => {
    expect(matchSegments(["Chapter", "One day"], ["hard", "hard"], "chapter one")).toHaveLength(0);
    expect(matchSegments(["Chapter ", "One day"], ["hard", "hard"], "one day")).toHaveLength(1);
  });

  it("counts repeats without overlapping", () => {
    expect(matchSegments(["aaaa"], null, "aa")).toHaveLength(2);
  });

  it("finds nothing for an empty or blank query", () => {
    expect(matchSegments(["x"], null, "")).toEqual([]);
    expect(matchSegments(["x"], null, "   ")).toEqual([]);
  });

  it("normalises queries", () => {
    expect(normalizeQuery("  Foo \n Bar  ")).toBe("foo bar");
  });
});

describe("pageHits", () => {
  it("groups a cross-item PDF match by item, numbered by match", () => {
    const items = [{ str: "the quick br" }, { str: "own fox", hasEOL: true }, { str: "brown" }];
    const { count, byItem } = pageHits(items, "brown");
    expect(count).toBe(2);
    expect(byItem.get(0)).toEqual([{ start: 10, end: 12, occ: 0 }]);
    expect(byItem.get(1)).toEqual([{ start: 0, end: 3, occ: 0 }]);
    expect(byItem.get(2)).toEqual([{ start: 0, end: 5, occ: 1 }]);
  });
});
