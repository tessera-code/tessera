import { useEffect, useRef } from "react";
import type { SchemaCatalog } from "./catalog";
import { attachCatalog, registerCompletion } from "./completion";
import { monaco } from "./monaco";

export type RunMode = "current" | "all";

/** What the panel needs from the editor to decide what to run. */
export interface EditorHandle {
  getValue(): string;
  setValue(text: string): void;
  /** The selected text, or "" when nothing is selected. */
  getSelection(): string;
  /** The cursor position as an offset into the text. */
  getCursorOffset(): number;
  /** Highlights the part of the text that is running (cleared with no range). */
  markRunning(range?: { start: number; end: number }): void;
  focus(): void;
}

/**
 * A Monaco editor for one query tab. Ctrl+Enter runs the selection or the
 * statement at the cursor; Ctrl+Shift+Enter and F5 run everything.
 */
export function QueryEditor({
  modelId,
  initialText,
  language,
  catalog,
  onReady,
  onRun,
  onChange,
}: {
  /** Unique per tab; ties the model to its autocomplete catalog. */
  modelId: string;
  initialText: string;
  language: string;
  catalog?: SchemaCatalog | undefined;
  onReady: (handle: EditorHandle) => void;
  onRun: (mode: RunMode) => void;
  onChange?: (text: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  // The latest callbacks, so the editor (created once) always calls current ones.
  const callbacks = useRef({ onRun, onChange });
  callbacks.current = { onRun, onChange };

  useEffect(() => {
    if (!host.current) return;
    registerCompletion();
    const model = monaco.editor.createModel(initialText, language, monaco.Uri.parse(`inmemory://tessera/${encodeURIComponent(modelId)}.sql`));
    const editor = monaco.editor.create(host.current, {
      model,
      theme: "tessera",
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: 13,
      fontFamily: "ui-monospace, 'Cascadia Code', Consolas, monospace",
      scrollBeyondLastLine: false,
      renderLineHighlight: "line",
      tabSize: 2,
      wordWrap: "on",
      fixedOverflowWidgets: true,
      quickSuggestions: { other: true, comments: false, strings: false },
    });
    const detach = catalog ? attachCatalog(model, catalog) : () => undefined;
    let decorations = editor.createDecorationsCollection();

    editor.addAction({
      id: "tessera.run-current",
      label: "Run selection or statement at cursor",
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter],
      run: () => callbacks.current.onRun("current"),
    });
    editor.addAction({
      id: "tessera.run-all",
      label: "Run all",
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.Enter, monaco.KeyCode.F5],
      run: () => callbacks.current.onRun("all"),
    });
    const changes = model.onDidChangeContent(() => callbacks.current.onChange?.(model.getValue()));

    onReady({
      getValue: () => model.getValue(),
      setValue: (text) => {
        editor.pushUndoStop();
        editor.executeEdits("tessera", [{ range: model.getFullModelRange(), text }]);
        editor.pushUndoStop();
      },
      getSelection: () => {
        const sel = editor.getSelection();
        return sel && !sel.isEmpty() ? model.getValueInRange(sel) : "";
      },
      getCursorOffset: () => model.getOffsetAt(editor.getPosition() ?? { lineNumber: 1, column: 1 }),
      markRunning: (range) => {
        decorations.clear();
        if (!range) return;
        const start = model.getPositionAt(range.start);
        const end = model.getPositionAt(range.end);
        decorations = editor.createDecorationsCollection([
          {
            range: new monaco.Range(start.lineNumber, start.column, end.lineNumber, end.column),
            options: { className: "tessera-running", isWholeLine: false },
          },
        ]);
      },
      focus: () => editor.focus(),
    });
    editor.focus();

    return () => {
      changes.dispose();
      detach();
      editor.dispose();
      model.dispose();
    };
    // The editor is created once per tab; text and language don't change afterwards.
  }, []);

  return <div ref={host} className="h-full w-full" />;
}
