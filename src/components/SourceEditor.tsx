import { useMemo, useRef } from "react";
import { useViewer } from "../store/viewerStore";
import { findEngine } from "../search/find";
import { useTextFind, type FindTarget } from "../search/useTextFind";

/*
 * The textarea and the mirror behind it must lay text out identically, line for line: same font,
 * padding, wrapping and tab width. Both also keep a vertical scrollbar's worth of room (the
 * mirror's is hidden under the textarea's), so a long line wraps at the same place in each.
 */
const TEXT = "px-8 py-10 font-mono text-sm leading-relaxed whitespace-pre-wrap break-words";

/**
 * Plain-text source editor for text tabs (Markdown and HTML), shown in place of the preview
 * while `textEditing` is on. Deliberately a bare textarea: no syntax highlighting, no autocomplete
 * — Bode edits documents it opened, it isn't a code editor.
 *
 * A textarea cannot colour parts of its own text, so find-bar matches are painted on a mirror
 * copy of the text sitting behind it, which the textarea's transparent background lets show
 * through. The mirror scrolls with the textarea.
 */
export default function SourceEditor() {
  const textSource = useViewer((s) => s.textSource);
  const setTextSource = useViewer((s) => s.setTextSource);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);

  const syncScroll = () => {
    const area = areaRef.current;
    const mirror = mirrorRef.current;
    if (area && mirror) mirror.scrollTop = area.scrollTop;
  };

  const findTarget = useMemo<FindTarget>(
    () => ({
      find: (q, current) => {
        const area = areaRef.current;
        const mirror = mirrorRef.current;
        if (!area || !mirror) return 0;
        syncScroll();
        const { count, rect } = findEngine.findInDocument(document, q, current, {
          root: mirror,
          scroll: false,
          style: false,
        });
        // Bring the current match to the middle of the textarea unless it is already well in view.
        if (rect) {
          const box = mirror.getBoundingClientRect();
          const margin = Math.min(48, box.height / 4);
          if (rect.top < box.top + margin || rect.bottom > box.bottom - margin) {
            area.scrollTop += rect.top - box.top - box.height / 2;
            syncScroll();
          }
        }
        return count;
      },
      clear: () => findEngine.clear(document),
    }),
    [],
  );
  useTextFind(findTarget, textSource);

  return (
    <div className="relative h-full w-full bg-bg">
      <div
        ref={mirrorRef}
        aria-hidden
        className={`source-mirror pointer-events-none absolute inset-0 select-none overflow-y-scroll text-transparent ${TEXT}`}
        style={{ tabSize: 2 }}
      >
        {/* The trailing newline keeps a final empty line as tall as it is in the textarea. */}
        {(textSource ?? "") + "\n"}
      </div>
      <textarea
        ref={areaRef}
        value={textSource ?? ""}
        onChange={(e) => setTextSource(e.target.value)}
        onScroll={syncScroll}
        spellCheck={false}
        autoFocus
        className={`relative h-full w-full resize-none overflow-y-scroll bg-transparent text-text outline-none ${TEXT}`}
        style={{ tabSize: 2 }}
      />
    </div>
  );
}
