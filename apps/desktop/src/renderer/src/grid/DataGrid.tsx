import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  columnOrderingFeature,
  columnResizingFeature,
  columnSizingFeature,
  columnVisibilityFeature,
  tableFeatures,
  useTable,
  type ColumnDef,
} from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { DataRecord, FieldInfo, Filter, ObjectInfo, ObjectRef, StatementResult } from "@tessera/core";
import type { ApplyChangesResult, ExportSource, IpcError } from "../../../shared/ipc";
import { Alert } from "../connections/ConnectionForm";
import { Button, Dialog, Menu, Spinner, type MenuItem } from "../components/ui";
import {
  addInsert,
  afterApply,
  cellValue,
  changeCount,
  duplicateValues,
  editText,
  isDeleted,
  keyOf,
  noEdits,
  parseEditValue,
  removeInserts,
  setCell,
  setInsertCell,
  toggleDeletes,
  type Edits,
  type StagedInsert,
} from "./edits";
import { FilterBar } from "./FilterBar";
import { clipboardText, displayCell, toTsv, type CellKind } from "./format";
import { filterForValue, nextSort, sortRows, type Sort } from "./query-model";
import { DocumentDialog } from "./DocumentDialog";
import { ExportDialog, type ExportChoice } from "./ExportDialog";
import { exportFileName } from "./export-model";
import { KeyDialog } from "./KeyDialog";
import { ReviewDialog } from "./ReviewDialog";
import { cellCount, contains, moveSelection, rangeOf, rowSelection, selectedValues, type Selection } from "./selection";
import { useTableData } from "./useTableData";

const features = tableFeatures({ columnSizingFeature, columnResizingFeature, columnOrderingFeature, columnVisibilityFeature });

const ROW_HEIGHT = 26;
const ROW_NUMBER_WIDTH = 56;
/** Start loading the next page this many rows before the end. */
const LOAD_AHEAD = 100;
/** Undo steps kept. */
const HISTORY = 200;

const KIND_CLASS: Record<CellKind, string> = {
  null: "text-muted/70 italic",
  bool: "text-accent",
  number: "text-right tabular-nums",
  json: "text-[#c792ea]",
  binary: "text-muted",
  date: "text-[#89ddff]",
  text: "",
};

/** A starting width from the column's type, widened so its header (name and type) fits. */
function defaultWidth(field: FieldInfo): number {
  const t = field.type.toLowerCase();
  const byType = /bool/.test(t)
    ? 90
    : /int|serial|numeric|decimal|real|double|float|money/.test(t)
      ? 120
      : /timestamp|json|text|char|string/.test(t)
        ? 220
        : 160;
  const header = 24 + field.name.length * 7.5 + Math.min(field.type.length, 24) * 5 + (field.isPrimaryKey ? 20 : 0);
  return Math.round(Math.min(360, Math.max(byType, header)));
}

/** What may be edited, and why not. */
interface EditPolicy {
  update: boolean;
  insert: boolean;
  reason?: string;
}

function editPolicy(target: ObjectRef, info: ObjectInfo | undefined, readOnly: boolean): EditPolicy {
  if (readOnly) return { update: false, insert: false, reason: "This connection is read-only, so its data can't be changed." };
  if (!info) return { update: false, insert: false };
  if (target.kind === "view") return { update: false, insert: false, reason: "Views can't be edited." };
  if (target.kind !== "table" && target.kind !== "collection") return { update: false, insert: false };
  if (info.keyFields.length === 0) {
    return {
      update: false,
      insert: true,
      reason: "This table has no primary key, so existing rows can't be changed or deleted safely. You can still add rows.",
    };
  }
  return { update: true, insert: true };
}

/** A row in the grid: a staged new row (shown first) or a loaded one. */
type GridRow = { kind: "insert"; ins: StagedInsert } | { kind: "row"; record: DataRecord };

interface CellEdit {
  row: number;
  col: number;
  text: string;
  error?: string;
  /** Started by typing a character: the caret goes to the end instead of selecting all. */
  typed?: boolean;
}

/** Rows for the grid, from a table (loaded page by page) or a query result. */
export interface GridData {
  rows: DataRecord[];
  fields: FieldInfo[];
  /** All rows are loaded. */
  done: boolean;
  /** Rows stopped at a limit; `cappedMessage` says which. */
  capped: boolean;
  loading: boolean;
  error?: IpcError | undefined;
  loadMore: () => void;
  retry: () => void;
  reload?: (() => void) | undefined;
}

/** What a table grid needs to stage and apply edits. */
interface GridEditing {
  connectionId: string;
  target: ObjectRef;
  /** From `describe`; editing is enabled once it is known. */
  info?: ObjectInfo | undefined;
  readOnly: boolean;
  /** Whether the engine applies staged edits in one transaction. */
  transactional: boolean;
  /** Whether rows are documents that open in the document editor. */
  documents?: boolean | undefined;
  /** Whether rows are keys that open in the key editor (key-value stores). */
  keys?: boolean | undefined;
  onDirtyChange?: ((changes: number) => void) | undefined;
}

/**
 * A table's rows: loaded page by page as you scroll, with sorting and
 * filtering on the server, and staged editing.
 */
export function DataGrid({
  connectionId,
  target,
  info,
  readOnly,
  transactional,
  documents,
  keys,
  onNotice,
  onDirtyChange,
}: GridEditing & { onNotice: (text: string) => void }) {
  const [sort, setSort] = useState<Sort>([]);
  const [filters, setFilters] = useState<Filter[]>([]);
  const data = useTableData(connectionId, target, sort, filters);
  const name = target.path[target.path.length - 1];
  const exporting = {
    title: `Export ${name ?? "rows"}`,
    fileName: exportFileName(name),
    tableName: name,
    choices: (): ExportChoice[] => [
      {
        label: "All rows",
        description: filters.length ? "Every row that matches the filters, in the grid's sort order." : sort.length ? "Every row, in the grid's sort order." : "Every row of the table.",
        source: {
          kind: "table",
          connectionId,
          target: { path: target.path, kind: target.kind },
          ...(filters.length ? { filters } : {}),
          ...(sort.length ? { sort } : {}),
        },
        approximateRows: filters.length ? undefined : info?.approximateCount,
      },
    ],
  };
  return (
    <GridView
      data={data}
      label={`Rows of ${name}`}
      sort={sort}
      onSortChange={setSort}
      filters={filters}
      onFiltersChange={setFilters}
      edit={{ connectionId, target, info, readOnly, transactional, documents, keys, onDirtyChange }}
      exporting={exporting}
      onNotice={onNotice}
    />
  );
}

/**
 * A query's result: read-only, sorted in memory (results are capped, so that
 * stays fast). `exportAll` runs the query again to export rows beyond the
 * cap; without it, `whyNotAll` says why only the rows shown can be exported.
 */
export function ResultGrid({
  connectionId,
  result,
  exportAll,
  whyNotAll,
  onNotice,
}: {
  /** The connection the result came from. */
  connectionId: string;
  result: StatementResult;
  exportAll?: ExportSource | undefined;
  whyNotAll?: string | undefined;
  onNotice: (text: string) => void;
}) {
  const [sort, setSort] = useState<Sort>([]);
  const rows = useMemo(() => sortRows(result.records, sort), [result.records, sort]);
  const data = useMemo<GridData>(
    () => ({ rows, fields: result.fields, done: true, capped: result.truncated === true, loading: false, loadMore: noop, retry: noop }),
    [rows, result.fields, result.truncated],
  );
  const shown = result.records.length.toLocaleString();
  const exporting = {
    title: "Export the result",
    fileName: exportFileName(undefined),
    choices: (): ExportChoice[] => {
      const asShown: ExportChoice = {
        label: `Rows shown (${shown})`,
        description: result.truncated ? (whyNotAll ?? "The rows the query editor kept; the query returned more.") : undefined,
        source: { kind: "rows", connectionId, fields: result.fields, records: rows },
      };
      if (!result.truncated || !exportAll) return [asShown];
      return [{ label: "All rows", description: "Runs the query again on a connection of its own and writes every row it returns.", source: exportAll }, asShown];
    },
  };
  return (
    <GridView
      data={data}
      label="Query result"
      sort={sort}
      onSortChange={setSort}
      cappedMessage={`Showing the first ${shown} rows; the query returned more. Add a LIMIT or WHERE to see the rest${exportAll ? ", or export them all" : ""}.`}
      exporting={exporting}
      onNotice={onNotice}
    />
  );
}

const noop = () => undefined;

/**
 * The grid itself, virtualised: only the rows on screen are drawn, so it
 * stays smooth with hundreds of thousands of rows.
 *
 * With `edit`, edits are staged: changed cells, new rows and deleted rows are
 * highlighted until the user reviews and applies them (or discards them).
 */
function GridView({
  data,
  label,
  sort,
  onSortChange,
  filters,
  onFiltersChange,
  edit,
  cappedMessage,
  exporting,
  onNotice,
}: {
  data: GridData;
  label: string;
  sort: Sort;
  onSortChange: (sort: Sort) => void;
  /** Without these the grid has no filter bar. */
  filters?: Filter[] | undefined;
  onFiltersChange?: ((filters: Filter[]) => void) | undefined;
  /** Without it the grid is read-only. */
  edit?: GridEditing | undefined;
  cappedMessage?: string | undefined;
  /** Offers "Export…"; `choices` is read when the dialog opens. */
  exporting?: { title: string; fileName: string; tableName?: string | undefined; choices: () => ExportChoice[] } | undefined;
  onNotice: (text: string) => void;
}) {
  const [exportChoices, setExportChoices] = useState<ExportChoice[] | null>(null);
  const setSort = (next: Sort | ((s: Sort) => Sort)) => onSortChange(typeof next === "function" ? next(sort) : next);
  const setFilters = onFiltersChange && ((next: Filter[] | ((f: Filter[]) => Filter[])) => onFiltersChange(typeof next === "function" ? next(filters ?? []) : next));
  const [editingFilter, setEditingFilter] = useState<{ index: number | "new"; field?: string } | null>(null);
  const { rows, fields } = data;
  const policy: EditPolicy = edit ? editPolicy(edit.target, edit.info, edit.readOnly) : { update: false, insert: false };
  const keyFields = useMemo(() => edit?.info?.keyFields ?? [], [edit?.info]);
  const onDirtyChange = edit?.onDirtyChange;

  const fieldKey = fields.map((f) => `${f.name}:${f.type}`).join("\u0000");
  // Rebuilt only when the field list changes, so column sizes and order survive new pages.
  const columns = useMemo<ColumnDef<typeof features, DataRecord>[]>(
    () =>
      fields.map((f) => ({
        id: f.name,
        accessorFn: (r: DataRecord) => r[f.name],
        header: f.name,
        size: defaultWidth(f),
        minSize: 50,
        maxSize: 2000,
      })),
    [fieldKey],
  );
  const fieldByName = useMemo(() => new Map(fields.map((f) => [f.name, f])), [fields]);

  const table = useTable({ features, columns, data: rows, columnResizeMode: "onChange", enableColumnResizing: true });
  const headers = table.getHeaderGroups()[0]?.headers ?? [];
  const visible = headers.map((h) => h.column);
  const visibleIds = visible.map((c) => c.id);
  const hiddenCount = columns.length - visible.length;
  const totalWidth = ROW_NUMBER_WIDTH + table.getTotalSize();

  // --- staged edits, with undo ---
  const [edits, setEditsState] = useState<Edits>(noEdits);
  const editsRef = useRef(edits);
  const history = useRef<Edits[]>([]);
  const change = useCallback((fn: (e: Edits) => Edits) => {
    const prev = editsRef.current;
    const next = fn(prev);
    if (next === prev) return;
    history.current.push(prev);
    if (history.current.length > HISTORY) history.current.shift();
    editsRef.current = next;
    setEditsState(next);
  }, []);
  const undo = () => {
    const prev = history.current.pop();
    if (!prev) return;
    editsRef.current = prev;
    setEditsState(prev);
  };
  const pending = changeCount(edits);
  useEffect(() => onDirtyChange?.(pending), [pending, onDirtyChange]);

  const inserts = edits.inserts;
  const total = inserts.length + rows.length;
  const rowAt = (i: number): GridRow | undefined =>
    i < inserts.length ? { kind: "insert", ins: inserts[i]! } : rows[i - inserts.length] ? { kind: "row", record: rows[i - inserts.length]! } : undefined;
  /** The value shown in a cell, with staged edits applied. Undefined in a new row means "default". */
  const valueOf = (r: GridRow, column: string): unknown => (r.kind === "insert" ? r.ins.values[column] : cellValue(edits, r.record, keyFields, column).value);
  const canEdit = (r: GridRow | undefined) =>
    !!r && (r.kind === "insert" ? policy.insert : policy.update && !isDeleted(edits, r.record, keyFields));

  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: total,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  });
  const items = virtualizer.getVirtualItems();

  // Load the next page when the user scrolls near the end of what's loaded.
  const lastIndex = items[items.length - 1]?.index ?? -1;
  useEffect(() => {
    if (lastIndex >= total - LOAD_AHEAD) data.loadMore();
  }, [lastIndex, total, data]);

  // --- selection ---
  const [selection, setSelectionState] = useState<Selection | null>(null);
  // Handlers read the ref: React applies state later, and key repeat can outpace it.
  const selRef = useRef<Selection | null>(null);
  const setSelection = useCallback((next: Selection | null) => {
    selRef.current = next;
    setSelectionState(next);
  }, []);
  const range = selection ? rangeOf(selection) : null;
  const dragging = useRef<"cells" | "rows" | null>(null);
  useEffect(() => {
    const stop = () => (dragging.current = null);
    window.addEventListener("mouseup", stop);
    return () => window.removeEventListener("mouseup", stop);
  }, []);
  // A new query means new rows: drop the selection and go back to the top.
  const queryKey = JSON.stringify([sort, filters]);
  useEffect(() => {
    setSelection(null);
    scrollRef.current?.scrollTo({ top: 0 });
  }, [queryKey, setSelection]);

  const scrollToCell = useCallback(
    (row: number, col: number) => {
      virtualizer.scrollToIndex(row, { align: "auto" });
      const el = scrollRef.current;
      const column = visible[col];
      if (!el || !column) return;
      const left = ROW_NUMBER_WIDTH + column.getStart();
      const right = left + column.getSize();
      if (left - ROW_NUMBER_WIDTH < el.scrollLeft) el.scrollLeft = left - ROW_NUMBER_WIDTH;
      else if (right > el.scrollLeft + el.clientWidth) el.scrollLeft = right - el.clientWidth;
    },
    [virtualizer, visible],
  );

  const select = (next: Selection) => {
    setSelection(next);
    scrollToCell(next.focus.row, next.focus.col);
  };
  const selectCell = (row: number, col: number) => select({ anchor: { row, col }, focus: { row, col } });

  /** The grid rows the selection covers. */
  const selectedRows = (): GridRow[] => {
    const r = selRef.current && rangeOf(selRef.current);
    if (!r) return [];
    const out: GridRow[] = [];
    for (let i = r.top; i <= r.bottom; i++) {
      const row = rowAt(i);
      if (row) out.push(row);
    }
    return out;
  };

  // --- editing ---
  const [cellEdit, setCellEditState] = useState<CellEdit | null>(null);
  // Committing reads the ref, so Enter followed by the input's blur commits once.
  const cellEditRef = useRef<CellEdit | null>(null);
  const setCellEdit = (next: CellEdit | null) => {
    cellEditRef.current = next;
    setCellEditState(next);
  };
  const [reviewing, setReviewing] = useState(false);

  const startEdit = (row: number, col: number, typed?: string) => {
    const r = rowAt(row);
    const column = visibleIds[col];
    if (!column || !canEdit(r)) return false;
    selectCell(row, col);
    setCellEdit(typed === undefined ? { row, col, text: editText(valueOf(r!, column)) } : { row, col, text: typed, typed: true });
    return true;
  };

  /** Stages a value for one cell of the grid. */
  const stage = (row: number, column: string, value: unknown) => {
    const r = rowAt(row);
    if (!r || !canEdit(r)) return;
    if (r.kind === "insert") change((e) => setInsertCell(e, r.ins.id, column, value));
    else change((e) => setCell(e, r.record, keyFields, column, value));
  };

  const commitEdit = (move: "down" | "right" | "left" | "none") => {
    const current = cellEditRef.current;
    if (!current) return;
    const column = visibleIds[current.col]!;
    const parsed = parseEditValue(current.text, fieldByName.get(column));
    if ("error" in parsed) {
      setCellEdit({ ...current, error: parsed.error });
      return;
    }
    setCellEdit(null);
    stage(current.row, column, parsed.value);
    scrollRef.current?.focus({ preventScroll: true });
    const { row, col } = current;
    if (move === "down") selectCell(Math.min(total - 1, row + 1), col);
    else if (move === "right") selectCell(row, Math.min(visibleIds.length - 1, col + 1));
    else if (move === "left") selectCell(row, Math.max(0, col - 1));
  };

  const addRow = (values?: DataRecord) => {
    if (!policy.insert) return;
    change((e) => addInsert(e, values));
    // New rows are listed first, after the ones already staged.
    const at = editsRef.current.inserts.length - 1;
    requestAnimationFrame(() => selectCell(at, 0));
  };

  /** Delete marks loaded rows (or restores them); staged new rows are simply removed. */
  const deleteSelectedRows = () => {
    const picked = selectedRows();
    const loaded = picked.flatMap((r) => (r.kind === "row" ? [r.record] : []));
    const added = new Set(picked.flatMap((r) => (r.kind === "insert" ? [r.ins.id] : [])));
    if (loaded.length && !policy.update) return;
    change((e) => {
      let next = added.size ? removeInserts(e, added) : e;
      if (loaded.length) next = toggleDeletes(next, loaded, keyFields);
      return next;
    });
  };

  const discard = () => change(() => noEdits);

  const onApplied = (result: ApplyChangesResult) => {
    const applied = result.deleted + result.updated + result.inserted;
    change((e) => (result.failures.length ? afterApply(e, result.failures) : noEdits));
    setSelection(null);
    data.reload?.();
    onNotice(result.failures.length ? `${applied} applied, ${result.failures.length} failed` : `${applied} ${applied === 1 ? "change" : "changes"} applied`);
  };

  // --- copying ---
  const copy = (text: string, what: string) => {
    navigator.clipboard.writeText(text).then(
      () => onNotice(what),
      () => onNotice("Couldn't copy to the clipboard"),
    );
  };
  const gridRows = (): GridRow[] => Array.from({ length: total }, (_, i) => rowAt(i)!);
  const copySelection = (withHeaders: boolean) => {
    const range = selRef.current && rangeOf(selRef.current);
    if (!range) return;
    const values = selectedValues(range, gridRows(), visibleIds, (r, c) => valueOf(r, c) ?? null);
    const n = cellCount(range);
    copy(toTsv(values, withHeaders ? visibleIds.slice(range.left, range.right + 1) : undefined), n === 1 ? "Value copied" : `${n.toLocaleString()} cells copied`);
  };
  const copyJson = () => {
    const range = selRef.current && rangeOf(selRef.current);
    if (!range) return;
    const cols = visibleIds.slice(range.left, range.right + 1);
    const records = selectedRows().map((r) => Object.fromEntries(cols.map((c) => [c, valueOf(r, c) ?? null])));
    copy(JSON.stringify(records, null, 2), `${records.length.toLocaleString()} ${records.length === 1 ? "row" : "rows"} copied as JSON`);
  };

  // --- document editor (document databases) and key editor (key-value stores) ---
  // Saving a document or key writes it straight away, so it waits until staged grid edits are applied or discarded.
  const opens = edit?.documents === true ? "document" : edit?.keys === true ? "key" : undefined;
  const documents = opens && !!edit?.info && edit.target.kind !== "view" ? edit : undefined;
  const documentsBlocked = pending > 0 ? "Apply or discard the staged changes first." : undefined;
  const [docEditor, setDocEditor] = useState<{ key?: DataRecord } | null>(null);
  const openDocument = (row: number) => {
    const r = rowAt(row);
    if (!documents || r?.kind !== "row" || documentsBlocked) return;
    setDocEditor({ key: keyOf(r.record, keyFields) });
  };
  const selectedDocumentRow = (() => {
    const picked = selection ? selectedRows() : [];
    return picked.length === 1 && picked[0]!.kind === "row" && selection ? rangeOf(selection).top : undefined;
  })();

  // --- value viewer / editor, menus ---
  const [viewing, setViewing] = useState<{ row: number; column: string } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);

  const addFilter = (f: Filter) => setFilters?.((fs) => [...fs, f]);

  const cellMenu = (row: number, col: number): MenuItem[] => {
    const column = visibleIds[col]!;
    const r = rowAt(row);
    const value = r ? valueOf(r, column) : undefined;
    const editable = canEdit(r);
    const picked = selectedRows();
    const allDeleted = picked.length > 0 && picked.every((p) => p.kind === "row" && isDeleted(edits, p.record, keyFields));
    const items: MenuItem[] = [
      { label: "Copy", onSelect: () => copySelection(false), shortcut: "Ctrl+C" },
      { label: "Copy with headers", onSelect: () => copySelection(true), shortcut: "Ctrl+Shift+C" },
      { label: "Copy rows as JSON", onSelect: copyJson },
      { label: editable ? "Edit value…" : "View value", onSelect: () => setViewing({ row, column }) },
    ];
    if (documents && r?.kind === "row" && !documentsBlocked) items.push({ label: `Open ${opens}…`, onSelect: () => openDocument(row) });
    if (r?.kind === "row" && setFilters) {
      items.push(
        { label: "Filter by this value", onSelect: () => addFilter(filterForValue(column, value)) },
        {
          label: "Exclude this value",
          onSelect: () => addFilter(value === null || value === undefined ? { field: column, op: "notNull" } : { ...filterForValue(column, value), op: "neq" }),
        },
      );
    }
    if (editable) {
      items.push({ label: "Edit cell", onSelect: () => startEdit(row, col), shortcut: "Enter" });
      items.push({ label: "Set to NULL", onSelect: () => stage(row, column, null) });
      if (r?.kind === "insert") items.push({ label: "Use column default", onSelect: () => stage(row, column, undefined) });
    }
    if (policy.insert) {
      items.push({ label: "Add row", onSelect: () => addRow(), shortcut: "Ins" });
      if (r) items.push({ label: "Duplicate row", onSelect: () => addRow(r.kind === "insert" ? { ...r.ins.values } : duplicateValues(r.record, keyFields)) });
    }
    if (policy.update || picked.some((p) => p.kind === "insert")) {
      items.push({ label: allDeleted ? "Restore rows" : "Delete rows", onSelect: deleteSelectedRows, danger: !allDeleted, shortcut: "Del" });
    }
    return items;
  };

  const headerMenu = (columnId: string): MenuItem[] => {
    const sorted = sort.find((s) => s.field === columnId);
    const items: MenuItem[] = [
      { label: "Sort ascending", onSelect: () => setSort([{ field: columnId, direction: "asc" }]) },
      { label: "Sort descending", onSelect: () => setSort([{ field: columnId, direction: "desc" }]) },
    ];
    if (sorted) items.push({ label: "Clear sort", onSelect: () => setSort((s) => s.filter((x) => x.field !== columnId)) });
    items.push(
      ...(setFilters ? [{ label: "Filter…", onSelect: () => setEditingFilter({ index: "new", field: columnId }) }] : []),
      { label: "Hide column", onSelect: () => table.getColumn(columnId)?.toggleVisibility(false), disabled: visible.length <= 1 },
      { label: "Copy column name", onSelect: () => copy(columnId, "Name copied") },
    );
    if (hiddenCount > 0) items.push({ label: `Show all columns (${hiddenCount} hidden)`, onSelect: () => table.toggleAllColumnsVisible(true) });
    items.push({
      label: "Reset widths and order",
      onSelect: () => {
        table.resetColumnSizing(true);
        table.resetColumnOrder(true);
      },
    });
    return items;
  };

  // --- keyboard ---
  const pageRows = Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? 400) / ROW_HEIGHT) - 1);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (cellEdit) return; // the cell editor handles its own keys
    const ctrl = e.ctrlKey || e.metaKey;
    // Shortcuts that work even on an empty grid.
    if (ctrl && e.key.toLowerCase() === "z") {
      undo();
      e.preventDefault();
      return;
    }
    if (ctrl && e.key.toLowerCase() === "s") {
      if (pending > 0) setReviewing(true);
      e.preventDefault();
      return;
    }
    if (e.key === "Insert") {
      addRow();
      e.preventDefault();
      return;
    }
    const nRows = total;
    const nCols = visibleIds.length;
    if (nRows === 0 || nCols === 0) return;
    const current = selRef.current;
    const sel = current ?? { anchor: { row: 0, col: 0 }, focus: { row: 0, col: 0 } };
    const { row, col } = sel.focus;
    const move = (r: number, c: number) => select(moveSelection(sel, { row: r, col: c }, e.shiftKey, nRows, nCols));
    switch (e.key) {
      case "ArrowDown":
        move(ctrl ? nRows - 1 : row + 1, col);
        break;
      case "ArrowUp":
        move(ctrl ? 0 : row - 1, col);
        break;
      case "ArrowRight":
        move(row, ctrl ? nCols - 1 : col + 1);
        break;
      case "ArrowLeft":
        move(row, ctrl ? 0 : col - 1);
        break;
      case "PageDown":
        move(row + pageRows, col);
        break;
      case "PageUp":
        move(row - pageRows, col);
        break;
      case "Home":
        move(ctrl ? 0 : row, 0);
        break;
      case "End":
        move(ctrl ? nRows - 1 : row, nCols - 1);
        break;
      case "Enter":
      case "F2":
        if (!current) return;
        if (!startEdit(row, col)) setViewing({ row, column: visibleIds[col]! });
        break;
      case "Backspace":
        if (!current || !startEdit(row, col, "")) return;
        break;
      case "Delete":
        if (!current) return;
        deleteSelectedRows();
        break;
      case "Escape":
        if (!current) return;
        setSelection({ anchor: sel.focus, focus: sel.focus });
        break;
      default:
        if (ctrl && e.key.toLowerCase() === "c") copySelection(e.shiftKey);
        else if (ctrl && e.key.toLowerCase() === "a") setSelection({ anchor: { row: 0, col: 0 }, focus: { row: nRows - 1, col: nCols - 1 } });
        else if (!ctrl && !e.altKey && e.key.length === 1 && current) {
          if (!startEdit(row, col, e.key)) return;
        } else return;
    }
    e.preventDefault();
  };

  // --- column reordering by dragging headers ---
  const dragColumn = useRef<string | null>(null);
  const dropOn = (targetId: string) => {
    const moving = dragColumn.current;
    dragColumn.current = null;
    if (!moving || moving === targetId) return;
    const current = table.state.columnOrder.length > 0 ? table.state.columnOrder : columns.map((c) => c.id!);
    const without = current.filter((id) => id !== moving);
    const at = without.indexOf(targetId);
    const from = current.indexOf(moving);
    const to = current.indexOf(targetId);
    without.splice(from < to ? at + 1 : at, 0, moving);
    table.setColumnOrder(without);
  };

  const statusText = (() => {
    const n = rows.length;
    if (data.capped) return cappedMessage ?? `Showing the first ${n.toLocaleString()} rows. Add a filter to narrow them down.`;
    if (data.done) return `${n.toLocaleString()} ${n === 1 ? "row" : "rows"}`;
    return `${n.toLocaleString()} rows loaded · scroll for more`;
  })();

  const viewingRow = viewing ? rowAt(viewing.row) : undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {filters && onFiltersChange && (
        <FilterBar fields={fields} filters={filters} onChange={onFiltersChange} editing={editingFilter} onEditingChange={setEditingFilter} />
      )}
      <EditBar
        policy={policy}
        pending={pending}
        canUndo={history.current.length > 0}
        hasSelection={!!selection}
        onAdd={() => addRow()}
        onDelete={deleteSelectedRows}
        onUndo={undo}
        onDiscard={discard}
        onReview={() => setReviewing(true)}
        documents={
          documents && {
            noun: opens!,
            blocked: documentsBlocked,
            canOpen: selectedDocumentRow !== undefined,
            onOpen: () => selectedDocumentRow !== undefined && openDocument(selectedDocumentRow),
            onNew: () => setDocEditor({}),
          }
        }
      />

      {data.error && rows.length === 0 && inserts.length === 0 ? (
        <div className="px-4 pb-4">
          <Alert tone="danger" title={data.error.message}>
            {data.error.detail}
          </Alert>
          <Button className="mt-3" onClick={data.retry}>
            Try again
          </Button>
        </div>
      ) : (
        <div
          ref={scrollRef}
          role="grid"
          aria-label={label}
          aria-rowcount={data.done ? total + 1 : -1}
          aria-colcount={visible.length}
          aria-readonly={!policy.update && !policy.insert}
          tabIndex={0}
          onKeyDown={onKeyDown}
          className="relative min-h-0 flex-1 overflow-auto text-xs outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent/50"
        >
          <div style={{ width: totalWidth, minWidth: "100%" }}>
            {/* Header */}
            <div role="row" aria-rowindex={1} className="sticky top-0 z-20 flex border-b border-border bg-panel" style={{ width: totalWidth, height: ROW_HEIGHT + 6 }}>
              <div className="sticky left-0 z-10 shrink-0 border-r border-border bg-panel" style={{ width: ROW_NUMBER_WIDTH }} />
              {headers.map((header) => {
                const id = header.column.id;
                const field = fieldByName.get(id);
                const sortAt = sort.findIndex((s) => s.field === id);
                const direction = sortAt >= 0 ? sort[sortAt]!.direction : undefined;
                return (
                  <div
                    key={header.id}
                    role="columnheader"
                    aria-sort={direction === "asc" ? "ascending" : direction === "desc" ? "descending" : "none"}
                    className="group relative flex shrink-0 items-center border-r border-border"
                    style={{ width: header.getSize() }}
                    onDragOver={(e) => {
                      if (dragColumn.current) e.preventDefault();
                    }}
                    onDrop={() => dropOn(id)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setMenu({ x: e.clientX, y: e.clientY, items: headerMenu(id) });
                    }}
                  >
                    <button
                      type="button"
                      draggable
                      onDragStart={(e) => {
                        dragColumn.current = id;
                        e.dataTransfer.effectAllowed = "move";
                      }}
                      onClick={(e) => setSort((s) => nextSort(s, id, e.shiftKey))}
                      title={`${id}${field ? ` · ${field.type}` : ""}\nClick to sort, Shift-click to add to the sort, drag to move`}
                      className="flex h-full min-w-0 flex-1 items-center gap-1.5 px-2 text-left hover:bg-white/5"
                    >
                      <span className="truncate font-medium text-text">{id}</span>
                      {field?.isPrimaryKey && <span className="shrink-0 text-[10px] text-warning" title="Primary key">PK</span>}
                      <span className="truncate text-[10px] text-muted">{field?.type}</span>
                      {direction && (
                        <span className="ml-auto shrink-0 text-accent" aria-hidden>
                          {direction === "asc" ? "▲" : "▼"}
                          {sort.length > 1 && <sup>{sortAt + 1}</sup>}
                        </span>
                      )}
                    </button>
                    <div
                      role="separator"
                      aria-orientation="vertical"
                      aria-label={`Resize ${id}`}
                      onMouseDown={header.getResizeHandler()}
                      onDoubleClick={() => header.column.resetSize()}
                      className={`absolute -right-1 top-0 z-10 h-full w-2 cursor-col-resize ${
                        header.column.getIsResizing() ? "bg-accent" : "hover:bg-accent/50"
                      }`}
                    />
                  </div>
                );
              })}
            </div>

            {/* Body: only the rows on screen are rendered. */}
            <div className="relative" style={{ height: virtualizer.getTotalSize(), width: totalWidth }}>
              {items.map((item) => {
                const r = rowAt(item.index);
                if (!r) return null;
                const rowSelected = range && item.index >= range.top && item.index <= range.bottom;
                const deleted = r.kind === "row" && isDeleted(edits, r.record, keyFields);
                const rowTone = r.kind === "insert" ? "bg-success/10" : deleted ? "bg-danger/15 text-muted" : item.index % 2 ? "bg-white/[0.015]" : "";
                const loadedIndex = item.index - inserts.length;
                return (
                  <div
                    key={r.kind === "insert" ? `new-${r.ins.id}` : `row-${loadedIndex}`}
                    role="row"
                    aria-rowindex={item.index + 2}
                    data-state={r.kind === "insert" ? "new" : deleted ? "deleted" : undefined}
                    className={`absolute left-0 flex border-b border-border/50 ${rowTone}`}
                    style={{ transform: `translateY(${item.start}px)`, height: ROW_HEIGHT, width: totalWidth }}
                  >
                    <div
                      role="rowheader"
                      title={r.kind === "insert" ? "New row (not applied yet)" : deleted ? "Will be deleted" : undefined}
                      className={`sticky left-0 z-10 shrink-0 cursor-default select-none border-r border-border px-2 text-right leading-[26px] tabular-nums ${
                        rowSelected ? "bg-accent/25 text-text" : "bg-panel text-muted"
                      } ${r.kind === "insert" ? "text-success" : deleted ? "text-danger" : ""}`}
                      style={{ width: ROW_NUMBER_WIDTH }}
                      onMouseDown={(e) => {
                        if (e.button !== 0) return;
                        const from = e.shiftKey && selRef.current ? selRef.current.anchor.row : item.index;
                        setSelection(rowSelection(from, item.index, visibleIds.length));
                        dragging.current = "rows";
                        scrollRef.current?.focus({ preventScroll: true });
                      }}
                      onMouseEnter={() => {
                        if (dragging.current === "rows" && selRef.current) setSelection(rowSelection(selRef.current.anchor.row, item.index, visibleIds.length));
                      }}
                      onDoubleClick={() => openDocument(item.index)}
                    >
                      {r.kind === "insert" ? "+" : deleted ? "−" : (loadedIndex + 1).toLocaleString()}
                    </div>
                    {visible.map((column, col) => {
                      const field = fieldByName.get(column.id);
                      const isSelected = range ? contains(range, item.index, col) : false;
                      const isFocus = selection?.focus.row === item.index && selection.focus.col === col;
                      const style: CSSProperties = { width: column.getSize() };

                      if (cellEdit && cellEdit.row === item.index && cellEdit.col === col) {
                        return (
                          <div key={column.id} role="gridcell" className="relative shrink-0" style={style}>
                            <CellEditor
                              edit={cellEdit}
                              onChange={(text) => setCellEdit({ ...cellEdit, text, error: undefined })}
                              onCommit={commitEdit}
                              onCancel={() => {
                                setCellEdit(null);
                                scrollRef.current?.focus({ preventScroll: true });
                              }}
                            />
                          </div>
                        );
                      }

                      let value: unknown;
                      let changed = false;
                      let original: unknown;
                      if (r.kind === "insert") value = r.ins.values[column.id];
                      else {
                        ({ value, changed } = cellValue(edits, r.record, keyFields, column.id));
                        original = r.record[column.id];
                      }
                      const isDefault = r.kind === "insert" && value === undefined;
                      const shown = isDefault ? { kind: "null" as const, text: "DEFAULT" } : displayCell(value, field);
                      const tip = changed
                        ? `Was: ${displayCell(original, field).text}`
                        : shown.full
                          ? undefined
                          : shown.text.length > 30
                            ? shown.text
                            : undefined;
                      return (
                        <div
                          key={column.id}
                          role="gridcell"
                          aria-selected={isSelected}
                          data-changed={changed || undefined}
                          className={`shrink-0 cursor-default select-none truncate border-r border-border/50 px-2 font-mono leading-[26px] ${KIND_CLASS[shown.kind]} ${deleted ? "line-through opacity-60" : ""} ${
                            changed ? "bg-warning/20 text-text" : ""
                          } ${isSelected ? "bg-accent/20" : ""} ${isFocus ? "outline outline-1 -outline-offset-1 outline-accent" : ""}`}
                          style={style}
                          title={tip}
                          onMouseDown={(e) => {
                            if (e.button !== 0) return;
                            const at = { row: item.index, col };
                            setSelection(e.shiftKey && selRef.current ? { anchor: selRef.current.anchor, focus: at } : { anchor: at, focus: at });
                            dragging.current = "cells";
                          }}
                          onMouseEnter={() => {
                            if (dragging.current === "cells" && selRef.current) setSelection({ anchor: selRef.current.anchor, focus: { row: item.index, col } });
                          }}
                          onDoubleClick={() => {
                            // Long text and JSON are easier to edit in the larger editor.
                            if (shown.full || !startEdit(item.index, col)) setViewing({ row: item.index, column: column.id });
                          }}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            const r0 = selRef.current && rangeOf(selRef.current);
                            if (!r0 || !contains(r0, item.index, col)) {
                              const at = { row: item.index, col };
                              setSelection({ anchor: at, focus: at });
                            }
                            setMenu({ x: e.clientX, y: e.clientY, items: cellMenu(item.index, col) });
                          }}
                        >
                          {shown.text}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </div>
          {data.done && total === 0 && (
            <p className="sticky left-0 p-4 text-sm text-muted">{filters?.length ? "No rows match the filters." : edit ? "This table is empty." : "No rows."}</p>
          )}
        </div>
      )}

      <footer className="flex items-center gap-3 border-t border-border px-3 py-1 text-xs text-muted">
        {data.loading && <Spinner className="size-3" />}
        <span>{statusText}</span>
        {data.error && rows.length > 0 && (
          <span className="text-danger">
            {data.error.message}{" "}
            <button type="button" className="text-accent underline" onClick={data.retry}>
              Retry
            </button>
          </span>
        )}
        <span className="flex-1" />
        {range && cellCount(range) > 1 && (
          <span>
            {(range.bottom - range.top + 1).toLocaleString()} × {range.right - range.left + 1} selected
          </span>
        )}
        {hiddenCount > 0 && (
          <button type="button" className="text-accent hover:underline" onClick={() => table.toggleAllColumnsVisible(true)}>
            {hiddenCount} hidden {hiddenCount === 1 ? "column" : "columns"} · show
          </button>
        )}
        {exporting && (
          <button
            type="button"
            className="hover:text-text"
            onClick={() => setExportChoices(exporting.choices())}
            title={pending > 0 ? "Export as CSV, Excel, JSON or SQL (what's saved in the database: staged changes aren't included)" : "Export as CSV, Excel, JSON or SQL"}
          >
            Export…
          </button>
        )}
        {data.reload && (
          <button type="button" className="hover:text-text" onClick={data.reload} title="Reload rows (staged edits are kept)">
            Reload
          </button>
        )}
      </footer>
      {exporting && exportChoices && (
        <ExportDialog
          title={exporting.title}
          fileName={exporting.fileName}
          tableName={exporting.tableName}
          choices={exportChoices}
          onClose={() => {
            setExportChoices(null);
            scrollRef.current?.focus({ preventScroll: true });
          }}
        />
      )}

      {menu && <Menu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
      {viewing && viewingRow && (
        <ValueDialog
          column={viewing.column}
          value={valueOf(viewingRow, viewing.column)}
          isDefault={viewingRow.kind === "insert" && viewingRow.ins.values[viewing.column] === undefined}
          field={fieldByName.get(viewing.column)}
          editable={canEdit(viewingRow)}
          onCopy={copy}
          onSave={(value) => stage(viewing.row, viewing.column, value)}
          onClose={() => {
            setViewing(null);
            scrollRef.current?.focus({ preventScroll: true });
          }}
        />
      )}
      {docEditor && documents && opens === "key" && (
        <KeyDialog
          connectionId={documents.connectionId}
          target={documents.target}
          rowKey={docEditor.key}
          readOnly={documents.readOnly}
          onDone={(message) => {
            setDocEditor(null);
            onNotice(message);
            data.reload?.();
          }}
          onClose={() => {
            setDocEditor(null);
            scrollRef.current?.focus({ preventScroll: true });
          }}
        />
      )}
      {docEditor && documents && opens === "document" && (
        <DocumentDialog
          connectionId={documents.connectionId}
          target={documents.target}
          docKey={docEditor.key}
          fields={fields}
          readOnly={documents.readOnly}
          onDone={(message) => {
            setDocEditor(null);
            onNotice(message);
            data.reload?.();
          }}
          onClose={() => {
            setDocEditor(null);
            scrollRef.current?.focus({ preventScroll: true });
          }}
        />
      )}
      {reviewing && edit && (
        <ReviewDialog
          connectionId={edit.connectionId}
          target={edit.target}
          edits={edits}
          transactional={edit.transactional}
          onApplied={onApplied}
          onClose={() => {
            setReviewing(false);
            scrollRef.current?.focus({ preventScroll: true });
          }}
        />
      )}
    </div>
  );
}

function EditBar({
  policy,
  pending,
  canUndo,
  hasSelection,
  onAdd,
  onDelete,
  onUndo,
  onDiscard,
  onReview,
  documents,
}: {
  policy: EditPolicy;
  pending: number;
  canUndo: boolean;
  hasSelection: boolean;
  onAdd: () => void;
  onDelete: () => void;
  onUndo: () => void;
  onDiscard: () => void;
  onReview: () => void;
  /** Document databases: open the selected document, or create one, in the document editor. */
  documents?: { noun: "document" | "key"; blocked?: string | undefined; canOpen: boolean; onOpen: () => void; onNew: () => void } | false | undefined;
}) {
  if (!policy.insert && !policy.update && !policy.reason && !documents) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-3 py-1.5 text-xs">
      {documents && (
        <>
          {policy.insert && (
            <Button variant="ghost" className="px-2 py-0.5 text-xs" onClick={documents.onNew} disabled={!!documents.blocked} title={documents.blocked ?? (documents.noun === "key" ? "Add a key of any type" : "Add a document, written as JSON")}>
              {documents.noun === "key" ? "+ Key" : "+ Document"}
            </Button>
          )}
          <Button
            variant="ghost"
            className="px-2 py-0.5 text-xs"
            onClick={documents.onOpen}
            disabled={!documents.canOpen || !!documents.blocked}
            title={documents.blocked ?? `Open the selected ${documents.noun} (or double-click its row number)`}
          >
            Open {documents.noun}
          </Button>
          <span className="mx-1 h-4 border-l border-border" aria-hidden />
        </>
      )}
      {policy.insert && (
        <Button variant="ghost" className="px-2 py-0.5 text-xs" onClick={onAdd} title="Add a row (Insert)">
          + Row
        </Button>
      )}
      {(policy.update || policy.insert) && (
        <Button variant="ghost" className="px-2 py-0.5 text-xs" onClick={onDelete} disabled={!hasSelection} title="Delete the selected rows (Del)">
          Delete rows
        </Button>
      )}
      {policy.reason && <span className="text-muted">{policy.reason}</span>}
      <span className="flex-1" />
      {pending > 0 && (
        <>
          <span className="text-warning">
            {pending} staged {pending === 1 ? "change" : "changes"}
          </span>
          <Button variant="ghost" className="px-2 py-0.5 text-xs" onClick={onUndo} disabled={!canUndo} title="Undo (Ctrl+Z)">
            Undo
          </Button>
          <Button variant="ghost" className="px-2 py-0.5 text-xs" onClick={onDiscard}>
            Discard
          </Button>
          <Button variant="primary" className="px-2.5 py-0.5 text-xs" onClick={onReview} title="Review and apply (Ctrl+S)">
            Review and apply…
          </Button>
        </>
      )}
    </div>
  );
}

function CellEditor({
  edit,
  onChange,
  onCommit,
  onCancel,
}: {
  edit: CellEdit;
  onChange: (text: string) => void;
  onCommit: (move: "down" | "right" | "left" | "none") => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const input = ref.current;
    if (!input) return;
    input.focus();
    if (edit.typed) input.setSelectionRange(input.value.length, input.value.length);
    else input.select();
    // Only when the editor opens.
  }, []);
  return (
    <>
      <input
        ref={ref}
        aria-label="Cell value"
        aria-invalid={edit.error ? true : undefined}
        value={edit.text}
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => onCommit("none")}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") onCommit("down");
          else if (e.key === "Tab") onCommit(e.shiftKey ? "left" : "right");
          else if (e.key === "Escape") onCancel();
          else return;
          e.preventDefault();
        }}
        className={`absolute inset-0 h-full w-full bg-bg px-2 font-mono text-xs outline outline-2 -outline-offset-2 ${edit.error ? "outline-danger" : "outline-accent"}`}
      />
      {edit.error && (
        <span role="alert" className="absolute left-0 top-full z-30 whitespace-nowrap rounded bg-danger px-2 py-0.5 text-white shadow">
          {edit.error}
        </span>
      )}
    </>
  );
}

function ValueDialog({
  column,
  value,
  isDefault,
  field,
  editable,
  onCopy,
  onSave,
  onClose,
}: {
  column: string;
  value: unknown;
  isDefault: boolean;
  field?: FieldInfo | undefined;
  editable: boolean;
  onCopy: (text: string, what: string) => void;
  onSave: (value: unknown) => void;
  onClose: () => void;
}) {
  const shown = displayCell(value, field);
  const pretty = shown.kind === "json" ? (shown.full ?? editText(value)) : editText(value);
  const [text, setText] = useState(pretty);
  const [error, setError] = useState<string | null>(null);

  if (!editable) {
    const textShown = isDefault ? "DEFAULT" : shown.kind === "null" ? "NULL" : (shown.full ?? clipboardText(value));
    return (
      <Dialog title={column} onClose={onClose} wide>
        <p className="-mt-2 mb-2 font-mono text-xs text-muted">{field?.type}</p>
        <pre className={`max-h-[60vh] overflow-auto whitespace-pre-wrap break-all rounded-md border border-border bg-bg p-3 font-mono text-xs ${KIND_CLASS[shown.kind]}`}>
          {textShown}
        </pre>
        <div className="mt-4 flex justify-end gap-2">
          <Button onClick={() => onCopy(clipboardText(value), "Value copied")} disabled={shown.kind === "null"}>
            Copy
          </Button>
          <Button variant="primary" autoFocus onClick={onClose}>
            Close
          </Button>
        </div>
      </Dialog>
    );
  }

  const save = () => {
    const parsed = parseEditValue(text, field);
    if ("error" in parsed) {
      setError(parsed.error);
      return;
    }
    onSave(parsed.value);
    onClose();
  };

  return (
    <Dialog title={`Edit ${column}`} onClose={onClose} wide>
      <p className="-mt-2 mb-2 font-mono text-xs text-muted">
        {field?.type}
        {(isDefault || shown.kind === "null") && ` · currently ${isDefault ? "DEFAULT" : "NULL"}`}
      </p>
      <textarea
        autoFocus
        aria-label={`Value of ${column}`}
        aria-invalid={error ? true : undefined}
        value={text}
        spellCheck={false}
        onChange={(e) => {
          setText(e.target.value);
          setError(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            save();
          }
        }}
        className={`h-[50vh] w-full resize-none rounded-md border bg-bg p-3 font-mono text-xs outline-none focus:border-accent ${error ? "border-danger" : "border-border"}`}
      />
      {error && (
        <p role="alert" className="mt-1 text-xs text-danger">
          {error}
        </p>
      )}
      <div className="mt-4 flex items-center justify-end gap-2">
        <span className="mr-auto text-xs text-muted">Ctrl+Enter to stage the change</span>
        <Button
          onClick={() => {
            onSave(null);
            onClose();
          }}
        >
          Set NULL
        </Button>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" onClick={save}>
          Stage change
        </Button>
      </div>
    </Dialog>
  );
}
