import { useEffect } from "react";
import { useViewer } from "../store/viewerStore";

/**
 * Something a text tab can be searched in: the rendered Markdown, an HTML page, the source editor.
 * `find` highlights the matches, marks match number `current`, and returns how many there are.
 * It returns null when the answer comes later (a trusted HTML page replies by message) — the view
 * then passes it to the store's reportTextMatches itself.
 */
export interface FindTarget {
  find(query: string, current: number): number | null;
  clear(): void;
}

/**
 * Keep `target` in step with the find bar: search again whenever the query, the current match, or
 * the document (`version`) changes, and clear the highlights when the bar closes. Pass null while
 * this view is not the one on screen. `target` should be memoised, or it searches every render.
 */
export function useTextFind(target: FindTarget | null, version?: unknown) {
  const open = useViewer((s) => s.search.open);
  const query = useViewer((s) => s.search.query);
  const current = useViewer((s) => s.search.current);
  const report = useViewer((s) => s.reportTextMatches);

  useEffect(() => {
    const q = query.trim();
    if (!target || !open || !q) {
      target?.clear();
      return;
    }
    const count = target.find(q, current);
    if (count !== null) report(q, count);
    return () => target.clear();
  }, [target, open, query, current, version, report]);
}
