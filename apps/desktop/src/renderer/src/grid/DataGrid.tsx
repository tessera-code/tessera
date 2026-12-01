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
import type { DataRecord, FieldInfo, Filter, ObjectRef } from "@tessera/core";
import { Alert } from "../connections/ConnectionForm";
import { Button, Dialog, Menu, Spinner, type MenuItem } from "../components/ui";
import { FilterBar } from "./FilterBar";
import { clipboardText, displayCell, toTsv, type CellKind } from "./format";
import { filterForValue, nextSort, type Sort } from "./query-model";
import { cellCount, contains, moveSelection, rangeOf, rowSelection, selectedValues, type Selection } from "./selection";
import { useTableData } from "./useTableData";

const features = tableFeatures({ columnSizingFeature, columnResizingFeature, columnOrderingFeature, columnVisibilityFeature });

const ROW_HEIGHT = 26;
const ROW_NUMBER_WIDTH = 56;
/** Start loading the next page this many rows before the end. */
const LOAD_AHEAD = 100;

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

/**
 * A table's rows in a virtualised grid: only the rows on screen are drawn, so
 * it stays smooth with hundreds of thousands loaded. Rows load page by page as
 * you scroll; sorting and filtering run on the server.
 */
export function DataGrid({
  connectionId,
  target,
  onNotice,
}: {
  connectionId: string;
  target: ObjectRef;
  onNotice: (text: string) => void;
}) {
  const [sort, setSort] = useState<Sort>([]);
  const [filters, setFilters] = useState<Filter[]>([]);
  const [editingFilter, setEditingFilter] = useState<{ index: number | "new"; field?: string } | null>(null);
  const data = useTableData(connectionId, target, sort, filters);
  const { rows, fields } = data;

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

  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  });
  const items = virtualizer.getVirtualItems();

  // Load the next page when the user scrolls near the end of what's loaded.
  const lastIndex = items[items.length - 1]?.index ?? -1;
  useEffect(() => {
    if (lastIndex >= rows.length - LOAD_AHEAD) data.loadMore();
  }, [lastIndex, rows.length, data]);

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

  // --- copying ---
  const valueAt = (row: DataRecord, column: string) => row[column];
  const copy = (text: string, what: string) => {
    navigator.clipboard.writeText(text).then(
      () => onNotice(what),
      () => onNotice("Couldn't copy to the clipboard"),
    );
  };
  const copySelection = (withHeaders: boolean) => {
    const range = selRef.current && rangeOf(selRef.current);
    if (!range) return;
    const values = selectedValues(range, rows, visibleIds, valueAt);
    const n = cellCount(range);
    copy(toTsv(values, withHeaders ? visibleIds.slice(range.left, range.right + 1) : undefined), n === 1 ? "Value copied" : `${n.toLocaleString()} cells copied`);
  };
  const copyJson = () => {
    const range = selRef.current && rangeOf(selRef.current);
    if (!range) return;
    const cols = visibleIds.slice(range.left, range.right + 1);
    const records = rows.slice(range.top, range.bottom + 1).map((r) => Object.fromEntries(cols.map((c) => [c, r[c] ?? null])));
    copy(JSON.stringify(records, null, 2), `${records.length.toLocaleString()} ${records.length === 1 ? "row" : "rows"} copied as JSON`);
  };

  // --- value viewer, menus ---
  const [viewing, setViewing] = useState<{ column: string; value: unknown } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);

  const addFilter = (f: Filter) => setFilters((fs) => [...fs, f]);

  const cellMenu = (row: number, col: number): MenuItem[] => {
    const column = visibleIds[col]!;
    const value = rows[row]?.[column];
    return [
      { label: "Copy", onSelect: () => copySelection(false), shortcut: "Ctrl+C" },
      { label: "Copy with headers", onSelect: () => copySelection(true), shortcut: "Ctrl+Shift+C" },
      { label: "Copy rows as JSON", onSelect: copyJson },
      { label: "View value", onSelect: () => setViewing({ column, value }), shortcut: "Enter" },
      { label: "Filter by this value", onSelect: () => addFilter(filterForValue(column, value)) },
      {
        label: "Exclude this value",
        onSelect: () => addFilter(value === null || value === undefined ? { field: column, op: "notNull" } : { ...filterForValue(column, value), op: "neq" }),
      },
    ];
  };

  const headerMenu = (columnId: string): MenuItem[] => {
    const sorted = sort.find((s) => s.field === columnId);
    const items: MenuItem[] = [
      { label: "Sort ascending", onSelect: () => setSort([{ field: columnId, direction: "asc" }]) },
      { label: "Sort descending", onSelect: () => setSort([{ field: columnId, direction: "desc" }]) },
    ];
    if (sorted) items.push({ label: "Clear sort", onSelect: () => setSort((s) => s.filter((x) => x.field !== columnId)) });
    items.push(
      { label: "Filter…", onSelect: () => setEditingFilter({ index: "new", field: columnId }) },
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
    const nRows = rows.length;
    const nCols = visibleIds.length;
    if (nRows === 0 || nCols === 0) return;
    const ctrl = e.ctrlKey || e.metaKey;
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
        if (current) setViewing({ column: visibleIds[col]!, value: rows[row]?.[visibleIds[col]!] });
        break;
      case "Escape":
        if (!current) return;
        setSelection({ anchor: sel.focus, focus: sel.focus });
        break;
      default:
        if (ctrl && e.key.toLowerCase() === "c") copySelection(e.shiftKey);
        else if (ctrl && e.key.toLowerCase() === "a") setSelection({ anchor: { row: 0, col: 0 }, focus: { row: nRows - 1, col: nCols - 1 } });
        else return;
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
    if (data.capped) return `Showing the first ${n.toLocaleString()} rows. Add a filter to narrow them down.`;
    if (data.done) return `${n.toLocaleString()} ${n === 1 ? "row" : "rows"}`;
    return `${n.toLocaleString()} rows loaded · scroll for more`;
  })();

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <FilterBar fields={fields} filters={filters} onChange={setFilters} editing={editingFilter} onEditingChange={setEditingFilter} />

      {data.error && rows.length === 0 ? (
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
          aria-label={`Rows of ${target.path[target.path.length - 1]}`}
          aria-rowcount={data.done ? rows.length + 1 : -1}
          aria-colcount={visible.length}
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
                const r = rows[item.index]!;
                const rowSelected = range && item.index >= range.top && item.index <= range.bottom;
                return (
                  <div
                    key={item.key}
                    role="row"
                    aria-rowindex={item.index + 2}
                    className={`absolute left-0 flex border-b border-border/50 ${item.index % 2 ? "bg-white/[0.015]" : ""}`}
                    style={{ transform: `translateY(${item.start}px)`, height: ROW_HEIGHT, width: totalWidth }}
                  >
                    <div
                      role="rowheader"
                      className={`sticky left-0 z-10 shrink-0 cursor-default select-none border-r border-border px-2 text-right leading-[26px] tabular-nums ${
                        rowSelected ? "bg-accent/25 text-text" : "bg-panel text-muted"
                      }`}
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
                    >
                      {(item.index + 1).toLocaleString()}
                    </div>
                    {visible.map((column, col) => {
                      const value = r[column.id];
                      const shown = displayCell(value, fieldByName.get(column.id));
                      const isSelected = range ? contains(range, item.index, col) : false;
                      const isFocus = selection?.focus.row === item.index && selection.focus.col === col;
                      const style: CSSProperties = { width: column.getSize() };
                      return (
                        <div
                          key={column.id}
                          role="gridcell"
                          aria-selected={isSelected}
                          className={`shrink-0 cursor-default select-none truncate border-r border-border/50 px-2 font-mono leading-[26px] ${KIND_CLASS[shown.kind]} ${
                            isSelected ? "bg-accent/20" : ""
                          } ${isFocus ? "outline outline-1 -outline-offset-1 outline-accent" : ""}`}
                          style={style}
                          title={shown.full ? undefined : shown.text.length > 30 ? shown.text : undefined}
                          onMouseDown={(e) => {
                            if (e.button !== 0) return;
                            const at = { row: item.index, col };
                            setSelection(e.shiftKey && selRef.current ? { anchor: selRef.current.anchor, focus: at } : { anchor: at, focus: at });
                            dragging.current = "cells";
                          }}
                          onMouseEnter={() => {
                            if (dragging.current === "cells" && selRef.current) setSelection({ anchor: selRef.current.anchor, focus: { row: item.index, col } });
                          }}
                          onDoubleClick={() => setViewing({ column: column.id, value })}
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
          {data.done && rows.length === 0 && (
            <p className="sticky left-0 p-4 text-sm text-muted">{filters.length ? "No rows match the filters." : "This table is empty."}</p>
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
        <button type="button" className="hover:text-text" onClick={data.reload} title="Reload rows">
          Reload
        </button>
      </footer>

      {menu && <Menu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
      {viewing && <ValueDialog column={viewing.column} value={viewing.value} field={fieldByName.get(viewing.column)} onCopy={copy} onClose={() => setViewing(null)} />}
    </div>
  );
}

function ValueDialog({
  column,
  value,
  field,
  onCopy,
  onClose,
}: {
  column: string;
  value: unknown;
  field?: FieldInfo | undefined;
  onCopy: (text: string, what: string) => void;
  onClose: () => void;
}) {
  const shown = displayCell(value, field);
  const text = shown.kind === "null" ? "NULL" : (shown.full ?? clipboardText(value));
  return (
    <Dialog title={column} onClose={onClose} wide>
      <p className="-mt-2 mb-2 font-mono text-xs text-muted">{field?.type}</p>
      <pre className={`max-h-[60vh] overflow-auto whitespace-pre-wrap break-all rounded-md border border-border bg-bg p-3 font-mono text-xs ${KIND_CLASS[shown.kind]}`}>
        {text}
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
