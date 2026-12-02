// Monaco, bundled with the app (never loaded from a CDN, which the app's
// Content-Security-Policy forbids). Only the editor core and the languages
// Tessera needs are included; the one worker is the plain editor worker.
import * as monaco from "monaco-editor/editor/editor.api";
// Editor features: editor.api is the bare editor, so each one is added here.
import "monaco-editor/features/codicon/register";
import "monaco-editor/features/suggest/register";
// The suggest widget itself isn't part of any features/* entry in Monaco 0.58.
import "monaco-editor/editor/contrib/suggest/browser/suggestController";
import "monaco-editor/features/snippet/register";
import "monaco-editor/features/find/register";
import "monaco-editor/features/clipboard/register";
import "monaco-editor/features/comment/register";
import "monaco-editor/features/contextmenu/register";
import "monaco-editor/features/cursorUndo/register";
import "monaco-editor/features/bracketMatching/register";
import "monaco-editor/features/hover/register";
import "monaco-editor/features/multicursor/register";
import "monaco-editor/features/linesOperations/register";
import "monaco-editor/features/wordOperations/register";
import "monaco-editor/features/smartSelect/register";
import "monaco-editor/features/indentation/register";
import "monaco-editor/features/gotoLine/register";
import "monaco-editor/features/wordHighlighter/register";
import "monaco-editor/features/folding/register";
import "monaco-editor/languages/definitions/sql/register";
import "monaco-editor/languages/definitions/pgsql/register";
import "monaco-editor/languages/definitions/mysql/register";
import "monaco-editor/languages/definitions/javascript/register";
import "monaco-editor/languages/definitions/redis/register";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";

(self as unknown as { MonacoEnvironment: { getWorker: () => Worker } }).MonacoEnvironment = {
  getWorker: () => new EditorWorker(),
};

monaco.editor.defineTheme("tessera", {
  base: "vs-dark",
  inherit: true,
  rules: [
    { token: "keyword", foreground: "7aa2ff" },
    { token: "string", foreground: "a5d6a7" },
    { token: "number", foreground: "f5b971" },
    { token: "comment", foreground: "6b7385", fontStyle: "italic" },
    { token: "operator", foreground: "c792ea" },
  ],
  colors: {
    "editor.background": "#0f1115",
    "editor.lineHighlightBackground": "#171a21",
    "editorLineNumber.foreground": "#4b5263",
    "editorLineNumber.activeForeground": "#8b93a7",
    "editor.selectionBackground": "#5b8cff40",
    "editorWidget.background": "#171a21",
    "editorWidget.border": "#262b36",
    "editorSuggestWidget.background": "#171a21",
    "editorSuggestWidget.border": "#262b36",
    "editorSuggestWidget.selectedBackground": "#5b8cff33",
  },
});

export { monaco };
