import type { Namespace, ObjectRef } from "@tessera/core";
import type { IpcError } from "../../../shared/ipc";

/**
 * The object browser's state: a lazily loaded tree of namespaces. Kept free
 * of React so the rules (refresh, filtering, which rows show) can be tested.
 */

export interface TreeNode {
  ref: Namespace;
  expanded: boolean;
  loading: boolean;
  error?: IpcError | undefined;
  /** Child keys once loaded; undefined until then. */
  children?: string[] | undefined;
}

export interface TreeState {
  /** Top-level keys once loaded. */
  roots?: string[] | undefined;
  rootLoading: boolean;
  rootError?: IpcError | undefined;
  nodes: Record<string, TreeNode>;
}

export const emptyTree = (): TreeState => ({ rootLoading: false, nodes: {} });

export const keyOf = (ref: ObjectRef): string => JSON.stringify(ref.path);

/** Kinds whose rows can be read (opened as data). */
export const OPENABLE_KINDS: ReadonlySet<ObjectRef["kind"]> = new Set(["table", "view", "collection"]);

export const nameOf = (ref: ObjectRef): string => ref.path[ref.path.length - 1] ?? "";

/**
 * Stores freshly loaded children of `parent` (or the top level). Nodes that
 * are still there keep their expanded state and loaded children, so a
 * refresh doesn't collapse the tree.
 */
export function withChildren(state: TreeState, parent: string | null, children: Namespace[]): TreeState {
  const nodes = { ...state.nodes };
  const keys = children.map((ref) => {
    const key = keyOf(ref);
    const old = nodes[key];
    nodes[key] = old ? { ...old, ref, loading: false } : { ref, expanded: false, loading: false };
    return key;
  });
  if (parent === null) return { ...state, nodes, roots: keys, rootLoading: false, rootError: undefined };
  const node = nodes[parent];
  if (node) nodes[parent] = { ...node, children: keys, loading: false, error: undefined };
  return { ...state, nodes };
}

export function patchNode(state: TreeState, key: string, patch: Partial<TreeNode>): TreeState {
  const node = state.nodes[key];
  return node ? { ...state, nodes: { ...state.nodes, [key]: { ...node, ...patch } } } : state;
}

export interface Row {
  key: string;
  node: TreeNode;
  depth: number;
  parent: string | null;
  /** Shown expanded: its own flag, or forced open because a descendant matches the filter. */
  open: boolean;
}

/**
 * The rows to draw, in order. With a filter, a node shows when its name
 * contains the text (case-insensitive) or a loaded descendant's does; nodes
 * on the way to a match are shown open. A matching node that is expanded
 * shows all its children.
 */
export function visibleRows(state: TreeState, filter = ""): Row[] {
  const needle = filter.trim().toLowerCase();
  const rows: Row[] = [];
  const matches = (key: string) => nameOf(state.nodes[key]!.ref).toLowerCase().includes(needle);
  const memo = new Map<string, boolean>();
  const descendantMatches = (key: string): boolean => {
    if (memo.has(key)) return memo.get(key)!;
    const result = (state.nodes[key]?.children ?? []).some((c) => state.nodes[c] && (matches(c) || descendantMatches(c)));
    memo.set(key, result);
    return result;
  };

  const walk = (keys: string[], depth: number, parent: string | null, filtering: boolean) => {
    for (const key of keys) {
      const node = state.nodes[key];
      if (!node) continue;
      const self = filtering && matches(key);
      const below = filtering && descendantMatches(key);
      if (filtering && !self && !below) continue;
      const open = below || node.expanded;
      rows.push({ key, node, depth, parent, open });
      if (open && node.children) walk(node.children, depth + 1, key, filtering && !(self && node.expanded && !below));
    }
  };
  walk(state.roots ?? [], 0, null, needle !== "");
  return rows;
}

/**
 * Keys to expand automatically after `parent`'s children load, so a single
 * database with a single schema opens straight to its tables: the child named
 * `preferred` (the connection's default database), else an only child.
 */
export function autoExpand(children: Namespace[], preferred?: string): Namespace | undefined {
  const expandable = children.filter((c) => c.hasChildren);
  if (preferred) {
    const match = expandable.find((c) => nameOf(c) === preferred);
    if (match) return match;
  }
  return expandable.length === 1 && children.length === 1 ? expandable[0] : undefined;
}

/**
 * While filtering, containers whose children aren't loaded yet are loaded too,
 * so a search finds tables in schemas nobody expanded. Databases are left
 * alone: opening one can mean a new server connection.
 */
export function searchLoadCandidates(state: TreeState, limit: number): string[] {
  return Object.entries(state.nodes)
    .filter(([, n]) => n.ref.hasChildren && n.ref.kind !== "database" && !n.children && !n.loading && !n.error)
    .slice(0, limit)
    .map(([key]) => key);
}
