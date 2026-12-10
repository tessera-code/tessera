import { useEffect, useMemo, useRef, useState } from "react";
import type { ObjectRef } from "@tessera/core";
import { ChevronIcon, KindIcon, RefreshIcon } from "../components/icons";
import { Button, Menu, Spinner, type MenuItem } from "../components/ui";
import { keyOf, nameOf, OPENABLE_KINDS, visibleRows, type Row } from "./tree-model";
import { plainRef, useObjectTree } from "./useObjectTree";

export type ObjectTab = "data" | "structure";

/** The whole connection, for engines whose tables sit at the top of the tree (SQLite). */
const ROOT: ObjectRef = { path: [], kind: "database" };

/**
 * The object browser of an open connection: a lazily loaded tree with a
 * filter box. Clicking a table, view or collection opens it.
 */
export function Navigator({
  connectionId,
  preferredDatabase,
  selected,
  onOpen,
  onOpenQuery,
  onCompare,
  onDiagram,
  canDiagram,
  importLabel,
  onImport,
  refreshRequest,
  onCopy,
}: {
  connectionId: string;
  preferredDatabase?: string | undefined;
  selected: ObjectRef | null;
  onOpen: (ref: ObjectRef, tab: ObjectTab) => void;
  /** Opens a query tab that selects from the object; absent for engines without SQL. */
  onOpenQuery?: ((ref: ObjectRef) => void) | undefined;
  /** Opens schema compare with this schema as the target; absent for engines without it. */
  onCompare?: ((ref: ObjectRef) => void) | undefined;
  /**
   * Opens the ER diagram of a node that holds tables, as `canDiagram` says. When the
   * tree's top level is tables itself (SQLite), it's offered for the whole connection.
   */
  onDiagram?: ((ref: ObjectRef) => void) | undefined;
  canDiagram?: ((ref: ObjectRef) => boolean) | undefined;
  /**
   * The menu item that imports a file into a node (a table, or a schema or
   * database to make a new table in), or undefined when it can't. When the
   * tree's top level is tables (SQLite), the connection itself is offered.
   */
  importLabel?: ((ref: ObjectRef) => string | undefined) | undefined;
  onImport?: ((ref: ObjectRef) => void) | undefined;
  /** Reloads a node's children (e.g. after a table was made in it); `seq` changes each time. */
  refreshRequest?: { ref: ObjectRef; seq: number } | undefined;
  onCopy: (text: string, what: string) => void;
}) {
  const [filter, setFilter] = useState("");
  const { state, expand, collapse, refresh } = useObjectTree(connectionId, preferredDatabase, filter);
  const rows = useMemo(() => visibleRows(state, filter), [state, filter]);
  const [focused, setFocused] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ row: Row; x: number; y: number } | null>(null);
  const treeRef = useRef<HTMLUListElement>(null);
  const selectedKey = selected ? JSON.stringify(selected.path) : null;
  const topLevelTables = state.roots?.some((key) => state.nodes[key]?.ref.kind === "table") ?? false;
  const rootImport = onImport && topLevelTables ? importLabel?.(ROOT) : undefined;

  useEffect(() => {
    if (!refreshRequest) return;
    void refresh(refreshRequest.ref.path.length === 0 ? null : keyOf(refreshRequest.ref));
    // Only a new request reloads, not a new refresh function.
  }, [refreshRequest?.seq]);

  // Keep the focused row valid as rows appear and disappear.
  const focusKey = focused && rows.some((r) => r.key === focused) ? focused : (rows[0]?.key ?? null);

  const focusRow = (key: string | undefined) => {
    if (!key) return;
    setFocused(key);
    treeRef.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)?.focus();
  };

  useEffect(() => {
    if (focused && document.activeElement?.closest("[role=tree]")) {
      treeRef.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(focused)}"]`)?.focus();
    }
  }, [focused, rows]);

  const activate = (row: Row) => {
    setFocused(row.key);
    if (OPENABLE_KINDS.has(row.node.ref.kind)) onOpen(row.node.ref, "data");
    else if (row.node.ref.hasChildren) (row.open ? collapse : expand)(row.key);
  };

  const onKeyDown = (e: React.KeyboardEvent, row: Row, index: number) => {
    const { node } = row;
    switch (e.key) {
      case "ArrowDown":
        focusRow(rows[index + 1]?.key);
        break;
      case "ArrowUp":
        focusRow(rows[index - 1]?.key);
        break;
      case "Home":
        focusRow(rows[0]?.key);
        break;
      case "End":
        focusRow(rows[rows.length - 1]?.key);
        break;
      case "ArrowRight":
        if (node.ref.hasChildren && !row.open) expand(row.key);
        else if (row.open) focusRow(rows[index + 1]?.parent === row.key ? rows[index + 1]?.key : undefined);
        break;
      case "ArrowLeft":
        if (row.open && node.expanded) collapse(row.key);
        else focusRow(row.parent ?? undefined);
        break;
      case "Enter":
        activate(row);
        break;
      case "ContextMenu": {
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        setMenu({ row, x: r.left + 32, y: r.bottom });
        break;
      }
      default:
        if (e.shiftKey && e.key === "F10") {
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          setMenu({ row, x: r.left + 32, y: r.bottom });
          break;
        }
        return;
    }
    e.preventDefault();
  };

  const menuItems = ({ key, node, open }: Row): MenuItem[] => {
    const ref = node.ref;
    const items: MenuItem[] = [];
    if (OPENABLE_KINDS.has(ref.kind)) {
      items.push({ label: "Open data", onSelect: () => onOpen(ref, "data"), shortcut: "Enter" });
      items.push({ label: "View structure", onSelect: () => onOpen(ref, "structure") });
      if (onOpenQuery) items.push({ label: "Open in query editor", onSelect: () => onOpenQuery(ref) });
    }
    if (onDiagram && canDiagram?.(ref)) items.push({ label: "View ER diagram", onSelect: () => onDiagram(plainRef(ref)) });
    const importing = onImport ? importLabel?.(ref) : undefined;
    if (importing) items.push({ label: importing, onSelect: () => onImport!(plainRef(ref)) });
    if (onCompare && ref.kind === "schema") items.push({ label: "Compare schema…", onSelect: () => onCompare(ref) });
    if (ref.hasChildren) {
      items.push(open ? { label: "Collapse", onSelect: () => collapse(key) } : { label: "Expand", onSelect: () => expand(key) });
      items.push({ label: "Refresh", onSelect: () => void refresh(key) });
    }
    items.push({ label: "Copy name", onSelect: () => onCopy(nameOf(ref), "Name") });
    if (ref.path.length > 1) items.push({ label: "Copy full path", onSelect: () => onCopy(ref.path.join("."), "Path") });
    return items;
  };

  return (
    <nav aria-label="Database objects" className="flex w-72 shrink-0 flex-col border-r border-border">
      <div className="flex items-center gap-1 border-b border-border p-2">
        <input
          type="search"
          aria-label="Filter objects"
          placeholder="Filter"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && filter) {
              setFilter("");
              e.stopPropagation();
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              focusRow(rows[0]?.key);
            }
          }}
          className="min-w-0 flex-1 rounded-md border border-border bg-bg px-2.5 py-1 text-sm outline-none focus:border-accent"
        />
        {onDiagram && topLevelTables && (
          <Button variant="ghost" className="px-2 text-xs" title="View the ER diagram of all tables" onClick={() => onDiagram({ path: [], kind: "database" })}>
            ER
          </Button>
        )}
        {rootImport && (
          <Button variant="ghost" className="px-2 text-xs" title={rootImport.replace(/…$/, "")} onClick={() => onImport!(ROOT)}>
            Import
          </Button>
        )}
        <Button variant="ghost" className="px-2" title="Refresh" aria-label="Refresh all" onClick={() => void refresh(null)}>
          <RefreshIcon />
        </Button>
      </div>

      <div className="flex-1 overflow-auto py-1">
        {state.rootError ? (
          <ul>
            <TreeError message={state.rootError.message} onRetry={() => void refresh(null)} depth={0} />
          </ul>
        ) : !state.roots ? (
          <div className="p-3">
            <Spinner className="text-muted" />
          </div>
        ) : rows.length === 0 ? (
          <p className="px-3 py-2 text-sm text-muted">{filter ? "Nothing loaded matches." : "Nothing to show."}</p>
        ) : (
          <ul ref={treeRef} role="tree" aria-label="Database objects" className="text-sm">
            {rows.map((row, index) => (
              <TreeRow
                key={row.key}
                row={row}
                filter={filter}
                focusable={row.key === focusKey}
                selected={row.key === selectedKey}
                onActivate={() => activate(row)}
                onToggle={() => (row.open ? collapse(row.key) : expand(row.key))}
                onKeyDown={(e) => onKeyDown(e, row, index)}
                onFocus={() => setFocused(row.key)}
                onMenu={(x, y) => {
                  setFocused(row.key);
                  setMenu({ row, x, y });
                }}
                onRetry={() => void refresh(row.key)}
              />
            ))}
          </ul>
        )}
        {filter && rows.length > 0 && (
          <p className="px-3 py-2 text-xs text-muted">Searches what's loaded. Expand a database to search inside it.</p>
        )}
      </div>

      {menu && <Menu x={menu.x} y={menu.y} items={menuItems(menu.row)} onClose={() => setMenu(null)} />}
    </nav>
  );
}

function TreeRow({
  row,
  filter,
  focusable,
  selected,
  onActivate,
  onToggle,
  onKeyDown,
  onFocus,
  onMenu,
  onRetry,
}: {
  row: Row;
  filter: string;
  focusable: boolean;
  selected: boolean;
  onActivate: () => void;
  onToggle: () => void;
  onKeyDown: (e: React.KeyboardEvent) => void;
  onFocus: () => void;
  onMenu: (x: number, y: number) => void;
  onRetry: () => void;
}) {
  const { node, depth, open } = row;
  const ref = node.ref;
  const indent = { paddingLeft: 8 + depth * 14 };
  return (
    <>
      <li
        role="treeitem"
        data-key={row.key}
        tabIndex={focusable ? 0 : -1}
        aria-level={depth + 1}
        aria-expanded={ref.hasChildren ? open : undefined}
        aria-selected={selected}
        aria-label={`${nameOf(ref)}, ${ref.kind}`}
        style={indent}
        onClick={onActivate}
        onKeyDown={onKeyDown}
        onFocus={onFocus}
        onContextMenu={(e) => {
          e.preventDefault();
          onMenu(e.clientX, e.clientY);
        }}
        className={`flex cursor-default select-none items-center gap-1.5 py-1 pr-2 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent ${
          selected ? "bg-accent/20" : "hover:bg-white/5"
        }`}
      >
        <span
          className="flex size-4 shrink-0 items-center justify-center text-muted"
          onClick={(e) => {
            if (!ref.hasChildren) return;
            e.stopPropagation();
            onToggle();
          }}
        >
          {ref.hasChildren && <ChevronIcon open={open} />}
        </span>
        <KindIcon kind={ref.kind} className={ref.kind === "view" ? "text-warning/80" : "text-muted"} />
        <span className="truncate">
          <Highlight text={nameOf(ref)} needle={filter} />
        </span>
        {node.loading && <Spinner className="ml-auto size-3 text-muted" />}
      </li>
      {open && node.error && <TreeError message={node.error.message} onRetry={onRetry} depth={depth + 1} />}
      {open && node.children?.length === 0 && !filter && (
        <li role="none" className="py-1 text-xs text-muted" style={{ paddingLeft: 8 + (depth + 1) * 14 + 22 }}>
          Empty
        </li>
      )}
    </>
  );
}

function TreeError({ message, onRetry, depth }: { message: string; onRetry: () => void; depth: number }) {
  return (
    <li role="none" className="py-1 pr-2 text-xs text-danger" style={{ paddingLeft: 8 + depth * 14 + 22 }}>
      {message}{" "}
      <button type="button" className="text-accent underline" onClick={onRetry}>
        Retry
      </button>
    </li>
  );
}

function Highlight({ text, needle }: { text: string; needle: string }) {
  const n = needle.trim();
  const at = n ? text.toLowerCase().indexOf(n.toLowerCase()) : -1;
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark className="rounded-sm bg-warning/30 text-text">{text.slice(at, at + n.length)}</mark>
      {text.slice(at + n.length)}
    </>
  );
}
