/*
 * Bode's find-in-document engine, shared by every kind of tab.
 *
 * Written as a plain classic script on purpose. Bode imports it as a module for Markdown, HTML,
 * the source editor and PDF pages, and the backend also appends the same file to trusted HTML
 * pages (see TRUSTED_PAGE_SCRIPT in lib.rs). Those pages are on another origin, so they have to
 * search themselves, and both sides have to agree on what counts as a match.
 *
 * Text is read as one continuous run, so a phrase is still found when formatting splits it
 * ("foo **bar**", or a PDF line broken into separate text items). Whitespace is collapsed, so a
 * line break in the source matches a space in the query. Where one segment ends a line or a
 * block, the caller says how hard that edge is: a PDF line is a soft edge, read as a space, so a
 * phrase can carry on to the next line; a paragraph or heading on a web page is a hard edge,
 * and no match crosses it (as in a browser's own find).
 *
 * No `export`, no newer syntax: the file has to run as an inline <script> in any page.
 */
(function (root) {
  "use strict";

  function isSpace(c) {
    return c === " " || c === "\n" || c === "\t" || c === "\r" || c === "\f" || c === " ";
  }

  /** Lowercase one character without changing the string's length, so offsets keep lining up. */
  function lower(c) {
    var l = c.toLowerCase();
    return l.length === 1 ? l : c;
  }

  function normalizeQuery(query) {
    var out = "";
    var s = String(query || "");
    for (var i = 0; i < s.length; i++) {
      var c = s.charAt(i);
      if (isSpace(c)) {
        if (out && out.charAt(out.length - 1) !== " ") out += " ";
      } else out += lower(c);
    }
    return out.charAt(out.length - 1) === " " ? out.slice(0, -1) : out;
  }

  /**
   * Find `query` across a list of text segments.
   *
   * `breaks[i]` says how segment i ends: falsy runs straight into the next one, true is a soft
   * edge read as a space, and "hard" is a wall no match crosses. Returns
   * one entry per match, in order, each listing the pieces of the segments it covers:
   * [{ seg, start, end }]. A match that runs across three segments has three pieces.
   */
  function matchSegments(texts, breaks, query) {
    var needle = normalizeQuery(query);
    if (!needle) return [];
    var hay = "";
    var segAt = []; // for each char of hay: its segment, or -1 for a space we inserted
    var offAt = [];
    function push(c, seg, off) {
      hay += c;
      segAt.push(seg);
      offAt.push(off);
    }
    for (var s = 0; s < texts.length; s++) {
      var t = texts[s] || "";
      for (var i = 0; i < t.length; i++) {
        var c = t.charAt(i);
        if (isSpace(c)) {
          if (hay && hay.charAt(hay.length - 1) !== " ") push(" ", s, i);
        } else push(lower(c), s, i);
      }
      var edge = breaks && breaks[s];
      // A query never contains a line break (normalizeQuery turns it into a space), so one marks a wall.
      if (edge === "hard") push("\n", -1, 0);
      else if (edge && hay && hay.charAt(hay.length - 1) !== " ") push(" ", -1, 0);
    }

    var matches = [];
    var at = hay.indexOf(needle);
    while (at !== -1) {
      var pieces = [];
      for (var k = at; k < at + needle.length; k++) {
        var seg = segAt[k];
        if (seg < 0) continue;
        var last = pieces[pieces.length - 1];
        if (last && last.seg === seg) last.end = offAt[k] + 1;
        else pieces.push({ seg: seg, start: offAt[k], end: offAt[k] + 1 });
      }
      matches.push(pieces);
      at = hay.indexOf(needle, at + needle.length);
    }
    return matches;
  }

  var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, TEXTAREA: 1, SELECT: 1 };
  var INLINE = {
    A: 1, ABBR: 1, B: 1, BDI: 1, BDO: 1, CITE: 1, CODE: 1, DATA: 1, DEL: 1, DFN: 1, EM: 1, FONT: 1,
    I: 1, INS: 1, KBD: 1, LABEL: 1, MARK: 1, Q: 1, S: 1, SAMP: 1, SMALL: 1, SPAN: 1, STRONG: 1,
    SUB: 1, SUP: 1, TIME: 1, U: 1, VAR: 1, WBR: 1,
  };

  /** The nearest ancestor that starts a block of its own: text in different blocks stays apart. */
  function blockOf(node, root) {
    var el = node.parentNode;
    while (el && el !== root && el.nodeType === 1 && INLINE[el.nodeName.toUpperCase()]) {
      el = el.parentNode;
    }
    return el;
  }

  function visible(el) {
    if (!el || typeof el.checkVisibility !== "function") return true;
    return el.checkVisibility();
  }

  /** The visible text nodes under `root`, in reading order, with where each block ends. */
  function textNodes(root) {
    var doc = root.ownerDocument || root;
    var walker = doc.createTreeWalker(root, 4 /* SHOW_TEXT */, {
      acceptNode: function (n) {
        var p = n.parentNode;
        while (p && p !== root) {
          if (p.nodeType === 1 && SKIP[p.nodeName.toUpperCase()]) return 2; // FILTER_REJECT
          p = p.parentNode;
        }
        return 1; // FILTER_ACCEPT
      },
    });
    var nodes = [];
    var seen = typeof Map === "function" ? new Map() : null;
    for (var n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.nodeValue) continue;
      var parent = n.parentNode;
      var show = seen && seen.has(parent) ? seen.get(parent) : visible(parent);
      if (seen) seen.set(parent, show);
      if (show) nodes.push(n);
    }
    var breaks = [];
    for (var i = 0; i < nodes.length; i++) {
      var end = i + 1 >= nodes.length || blockOf(nodes[i], root) !== blockOf(nodes[i + 1], root);
      breaks.push(end ? "hard" : false);
    }
    return { nodes: nodes, breaks: breaks };
  }

  var STYLE_ID = "bode-find-style";
  var STYLE =
    "::highlight(bode-find){background-color:#ffe9a8;color:#1f2937}" +
    "::highlight(bode-find-current){background-color:#ffb877;color:#1f2937}";

  function clearHighlights(win) {
    var hl = win && win.CSS && win.CSS.highlights;
    if (!hl) return;
    hl["delete"]("bode-find");
    hl["delete"]("bode-find-current");
  }

  /** The element that actually scrolls `el` vertically, or null for the page itself. */
  function scrollerOf(el, win) {
    for (var p = el; p && p.nodeType === 1; p = p.parentNode) {
      var oy = win.getComputedStyle(p).overflowY;
      if ((oy === "auto" || oy === "scroll") && p.scrollHeight > p.clientHeight) return p;
    }
    return null;
  }

  /** Scroll so `range` sits in the middle of its scroller, unless it is already well in view. */
  function reveal(range, win) {
    var el = range.startContainer.parentNode;
    var rect = range.getBoundingClientRect();
    var scroller = scrollerOf(el, win);
    var top = 0;
    var bottom = win.innerHeight;
    if (scroller) {
      var box = scroller.getBoundingClientRect();
      top = box.top;
      bottom = box.bottom;
    }
    var margin = Math.min(48, (bottom - top) / 4);
    if (rect.top >= top + margin && rect.bottom <= bottom - margin) return;
    var delta = rect.top - top - (bottom - top) / 2;
    if (scroller) scroller.scrollBy({ top: delta, behavior: "smooth" });
    else win.scrollBy({ top: delta, behavior: "smooth" });
  }

  /**
   * Highlight every match of `query` under `root` (default: the page's body) and mark match
   * number `current`. Returns how many there are, and the current match's on-screen box.
   *
   * options.scroll: false leaves scrolling to the caller (the source editor scrolls a textarea,
   * not the element the text is in). options.style: false skips adding the highlight colours,
   * for a page that already has them.
   */
  function findInDocument(doc, query, current, options) {
    options = options || {};
    var win = doc.defaultView;
    clearHighlights(win);
    var root = options.root || doc.body;
    if (!root) return { count: 0, rect: null };

    var found = textNodes(root);
    var texts = [];
    for (var i = 0; i < found.nodes.length; i++) texts.push(found.nodes[i].nodeValue);
    var matches = matchSegments(texts, found.breaks, query);

    var ranges = [];
    for (var m = 0; m < matches.length; m++) {
      var pieces = matches[m];
      var first = pieces[0];
      var last = pieces[pieces.length - 1];
      var r = doc.createRange();
      r.setStart(found.nodes[first.seg], first.start);
      r.setEnd(found.nodes[last.seg], last.end);
      ranges.push(r);
    }

    var cur = current >= 0 && current < ranges.length ? ranges[current] : null;
    var hl = win && win.CSS && win.CSS.highlights;
    if (hl && typeof win.Highlight === "function" && ranges.length) {
      if (options.style !== false && !doc.getElementById(STYLE_ID)) {
        var style = doc.createElement("style");
        style.id = STYLE_ID;
        style.textContent = STYLE;
        (doc.head || doc.documentElement).appendChild(style);
      }
      var all = new win.Highlight();
      for (var k = 0; k < ranges.length; k++) all.add(ranges[k]);
      hl.set("bode-find", all);
      if (cur) hl.set("bode-find-current", new win.Highlight(cur));
    }

    if (cur && options.scroll !== false) reveal(cur, win);
    return { count: ranges.length, rect: cur ? cur.getBoundingClientRect() : null };
  }

  var api = {
    matchSegments: matchSegments,
    normalizeQuery: normalizeQuery,
    findInDocument: findInDocument,
    clear: function (doc) {
      clearHighlights(doc && doc.defaultView);
    },
  };
  root.__bodeFind = api;

  /*
   * Inside a trusted HTML page: answer Bode's find requests. Only messages from the Bode window
   * that framed this page are acted on, and the reply carries nothing but a count.
   */
  if (root.top && root.top !== root && root.addEventListener) {
    root.addEventListener("message", function (e) {
      var d = e.data;
      if (e.source !== root.top || !d || d.__bode !== "find") return;
      var result = d.query ? findInDocument(root.document, d.query, d.current) : { count: 0 };
      if (!d.query) clearHighlights(root);
      try {
        root.top.postMessage({ __bode: "findResult", id: d.id, count: result.count }, "*");
      } catch (_) {}
    });
  }
})(typeof window !== "undefined" ? window : globalThis);
