import { useEffect, useRef } from "react";
import { monaco } from "../query/monaco";

let nextModel = 1;

/**
 * Monaco for editing one JSON document. Loaded lazily with Monaco, like the
 * query editor. Highlighting uses the JavaScript tokenizer (JSON is a subset);
 * `error` is drawn as a red squiggle where the JSON goes wrong.
 */
export default function JsonEditor({
  initialText,
  readOnly,
  error,
  onChange,
  onSave,
}: {
  initialText: string;
  readOnly: boolean;
  error?: { message: string; line: number; column: number } | undefined;
  onChange: (text: string) => void;
  /** Ctrl+S / Cmd+S. */
  onSave: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const model = useRef<monaco.editor.ITextModel | null>(null);
  const callbacks = useRef({ onChange, onSave });
  callbacks.current = { onChange, onSave };

  useEffect(() => {
    if (!host.current) return;
    const m = monaco.editor.createModel(initialText, "javascript", monaco.Uri.parse(`inmemory://tessera/document-${nextModel++}.json`));
    model.current = m;
    const editor = monaco.editor.create(host.current, {
      model: m,
      theme: "tessera",
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: 13,
      fontFamily: "ui-monospace, 'Cascadia Code', Consolas, monospace",
      scrollBeyondLastLine: false,
      tabSize: 2,
      readOnly,
      quickSuggestions: false,
      wordBasedSuggestions: "off",
      fixedOverflowWidgets: true,
    });
    editor.addAction({
      id: "tessera.save-document",
      label: "Save document",
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
      run: () => callbacks.current.onSave(),
    });
    const sub = m.onDidChangeContent(() => callbacks.current.onChange(m.getValue()));
    editor.focus();
    return () => {
      sub.dispose();
      editor.dispose();
      m.dispose();
      model.current = null;
    };
    // Created once; later text comes from the user.
  }, []);

  useEffect(() => {
    const m = model.current;
    if (!m) return;
    monaco.editor.setModelMarkers(
      m,
      "tessera",
      error
        ? [
            {
              severity: monaco.MarkerSeverity.Error,
              message: error.message,
              startLineNumber: error.line,
              startColumn: error.column,
              endLineNumber: error.line,
              endColumn: error.column + 1,
            },
          ]
        : [],
    );
  }, [error]);

  return <div ref={host} className="h-full min-h-0" />;
}
