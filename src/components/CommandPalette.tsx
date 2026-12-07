import { useFormMode } from "../forms/useFormMode";
import { useEffect, useMemo, useRef, useState } from "react";
import { useViewer } from "../store/viewerStore";
import { useSettings } from "../settings/useSettings";
import { useFullscreen } from "../store/fullscreenStore";
import { BUILT_IN_THEMES } from "../settings/themes";
import { isRemote } from "../platform/docId";
import { TOOLS } from "../annotations/tools";
import { useAnnotations } from "../annotations/useAnnotations";
import { addNoteToCurrentDoc } from "../notes/NoteLayer";

interface Command {
  id: string;
  label: string;
  hint?: string;
  run: () => void;
}

export default function CommandPalette({
  open,
  onClose,
  onOpenSettings,
  onOpenDevices,
}: {
  open: boolean;
  onClose: () => void;
  onOpenSettings: () => void;
  onOpenDevices: () => void;
}) {
  const viewer = useViewer();
  const settings = useSettings();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const commands = useMemo<Command[]>(() => {
    const cmds: Command[] = [
      { id: "open", label: "Open document…", hint: "Ctrl+O", run: () => viewer.openWithDialog() },
      { id: "search", label: "Find in document", hint: "Ctrl+F", run: () => viewer.toggleSearch(true) },
      { id: "sidebar", label: "Toggle sidebar", hint: "Ctrl+B", run: settings.toggleSidebar },
      ...(viewer.doc
        ? [{ id: "fillform", label: "Fill in form", hint: "F", run: () => useFormMode.getState().setActive(true) }]
        : []),
      { id: "fitw", label: "Fit width", run: () => viewer.setFitMode("width") },
      { id: "fitp", label: "Fit page", run: () => viewer.setFitMode("page") },
      { id: "zoomin", label: "Zoom in", run: viewer.zoomIn },
      { id: "zoomout", label: "Zoom out", run: viewer.zoomOut },
      {
        id: "continuous",
        label: settings.layout.continuous ? "Switch to single-page view" : "Switch to continuous view",
        run: () => settings.updateLayout({ continuous: !settings.layout.continuous }),
      },
      {
        id: "fullscreen",
        label: "Fullscreen",
        hint: "F11",
        run: () => useFullscreen.getState().toggleFullscreen(),
      },
      { id: "settings", label: "Open settings", run: onOpenSettings },
      { id: "devices", label: "Devices on my network", run: onOpenDevices },
    ];
    // Sending needs something to send, and a document on another device is already there.
    if (viewer.filePath && !isRemote(viewer.filePath)) {
      cmds.push({ id: "send", label: "Send this document to a device…", run: onOpenDevices });
    }
    // Notes work on every kind of document, so they sit outside the PDF-only block below.
    if (viewer.filePath) {
      cmds.push({ id: "note", label: "New sticky note", hint: "Ctrl+Shift+N", run: addNoteToCurrentDoc });
    }
    // Page editing and the annotation tools only apply to PDFs.
    if (viewer.doc) {
      // Every tool is listed whether or not it is on the bar: this and the shortcut key are how a
      // tool taken off the bar stays findable by someone who has forgotten where they put it.
      for (const t of TOOLS) {
        cmds.push({
          id: `tool-${t.id}`,
          label: `Tool: ${t.name}`,
          hint: t.key.toUpperCase(),
          run: () => useAnnotations.getState().setTool(t.id),
        });
      }
      cmds.push({
        id: "organize",
        label: viewer.organizeOpen ? "Close page organizer" : "Organize pages…",
        hint: "reorder, rotate, delete",
        run: () => viewer.setOrganizeOpen(!viewer.organizeOpen),
      });
      // Quick edits to the page being read, without opening the organizer.
      const here = viewer.pages[viewer.currentPage - 1]?.id;
      if (here) {
        cmds.push(
          { id: "page-rotate", label: "Rotate current page", run: () => viewer.rotatePages([here], 90) },
          { id: "page-dup", label: "Duplicate current page", run: () => viewer.duplicatePages([here]) },
        );
        if (viewer.pages.length > 1) {
          cmds.push({ id: "page-del", label: "Delete current page", run: () => viewer.removePages([here]) });
        }
      }
      if (viewer.hasPageEdits()) {
        cmds.push({
          id: "resetpages",
          label: "Discard page edits",
          run: () => viewer.resetPageEdits(),
        });
      }
    }
    // Only offered for PDFs unlocked with a password this session.
    if (viewer.filePath && viewer.encryptedPaths.includes(viewer.filePath)) {
      cmds.push({
        id: "unlock",
        label: "Save unlocked copy…",
        run: () => viewer.exportUnlocked(),
      });
    }
    for (const t of BUILT_IN_THEMES) {
      cmds.push({ id: `theme-${t.name}`, label: `Theme: ${t.label}`, run: () => settings.setTheme(t.name) });
    }
    return cmds;
  }, [viewer, settings, onOpenSettings, onOpenDevices]);

  const filtered = useMemo(() => {
    const q = query.toLowerCase().trim();
    if (!q) return commands;
    return commands.filter((c) => c.label.toLowerCase().includes(q));
  }, [commands, query]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActive(0);
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);
  useEffect(() => setActive(0), [query]);

  if (!open) return null;

  const choose = (cmd?: Command) => {
    if (!cmd) return;
    onClose();
    cmd.run();
  };

  return (
    <div
      className="below-caption fixed inset-x-0 bottom-0 z-50 flex items-start justify-center bg-black/40 pt-[15vh]"
      onClick={onClose}
    >
      <div
        className="glass w-[520px] max-w-[90vw] overflow-hidden rounded-xl border border-border bg-surface shadow-2xl animate-fade-in"
        onClick={(e) => e.stopPropagation()}
      >
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActive((a) => Math.min(a + 1, filtered.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((a) => Math.max(a - 1, 0));
            } else if (e.key === "Enter") {
              choose(filtered[active]);
            } else if (e.key === "Escape") {
              onClose();
            }
          }}
          placeholder="Type a command…"
          className="w-full border-b border-border bg-transparent px-4 py-3 text-text outline-none"
        />
        <div className="max-h-80 overflow-auto py-1">
          {filtered.length === 0 && (
            <p className="px-4 py-6 text-center text-sm text-muted">No commands.</p>
          )}
          {filtered.map((c, i) => (
            <button
              key={c.id}
              onMouseEnter={() => setActive(i)}
              onClick={() => choose(c)}
              className={`flex w-full items-center justify-between px-4 py-2 text-left text-sm ${
                i === active ? "bg-accent text-accent-fg" : "text-text"
              }`}
            >
              <span>{c.label}</span>
              {c.hint && (
                <span className={i === active ? "text-accent-fg/80" : "text-muted"}>{c.hint}</span>
              )}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
