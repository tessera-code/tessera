import type { ObjectRef } from "@tessera/core";
import type { ObjectTab as ObjectView } from "./Navigator";

/** Open tabs: one per opened object (beside the current tab), plus any number of query tabs. */

export interface ObjectTab {
  kind: "object";
  id: string;
  target: ObjectRef;
  view: ObjectView;
}

export interface QueryTab {
  kind: "query";
  id: string;
  title: string;
  /** The text the editor starts with. */
  initialText: string;
}

/** Schema compare, with this connection's schema as the target that a migration changes. */
export interface CompareTab {
  kind: "compare";
  id: string;
  target: ObjectRef;
}

export type Tab = ObjectTab | QueryTab | CompareTab;

export interface Tabs {
  tabs: Tab[];
  active: string | null;
  /** Numbers the next "Query N" tab. */
  nextQuery: number;
}

export const noTabs: Tabs = { tabs: [], active: null, nextQuery: 1 };

export const tabId = (target: ObjectRef): string => JSON.stringify(target.path);

function insertAfterActive(state: Tabs, tab: Tab): Tab[] {
  const at = state.tabs.findIndex((t) => t.id === state.active);
  const tabs = [...state.tabs];
  tabs.splice(at + 1, 0, tab);
  return tabs;
}

/** Opens `target` (or switches to it if it's already open) showing `view`. */
export function openTab(state: Tabs, target: ObjectRef, view: ObjectView): Tabs {
  const id = tabId(target);
  if (state.tabs.some((t) => t.id === id)) {
    return { ...state, tabs: state.tabs.map((t) => (t.id === id && t.kind === "object" ? { ...t, view } : t)), active: id };
  }
  return { ...state, tabs: insertAfterActive(state, { kind: "object", id, target, view }), active: id };
}

/** Opens a new query tab, optionally with some text to start from. */
export function openQueryTab(state: Tabs, initialText = ""): Tabs {
  const id = `query:${state.nextQuery}`;
  const tab: QueryTab = { kind: "query", id, title: `Query ${state.nextQuery}`, initialText };
  return { tabs: insertAfterActive(state, tab), active: id, nextQuery: state.nextQuery + 1 };
}

/** Opens schema compare for `target` (or switches to it if it's already open). */
export function openCompareTab(state: Tabs, target: ObjectRef): Tabs {
  const id = `compare:${tabId(target)}`;
  if (state.tabs.some((t) => t.id === id)) return { ...state, active: id };
  return { ...state, tabs: insertAfterActive(state, { kind: "compare", id, target }), active: id };
}

/** Closes a tab; closing the active one activates its right neighbour, else its left. */
export function closeTab(state: Tabs, id: string): Tabs {
  const at = state.tabs.findIndex((t) => t.id === id);
  if (at < 0) return state;
  const tabs = state.tabs.filter((t) => t.id !== id);
  if (state.active !== id) return { ...state, tabs };
  return { ...state, tabs, active: (tabs[at] ?? tabs[at - 1])?.id ?? null };
}

export function setView(state: Tabs, id: string, view: ObjectView): Tabs {
  return { ...state, tabs: state.tabs.map((t) => (t.id === id && t.kind === "object" ? { ...t, view } : t)) };
}

/** The tab `offset` places from the active one, wrapping around (Ctrl+Tab). */
export function cycle(state: Tabs, offset: number): Tabs {
  if (state.tabs.length === 0) return state;
  const at = Math.max(0, state.tabs.findIndex((t) => t.id === state.active));
  const next = state.tabs[(at + offset + state.tabs.length) % state.tabs.length]!;
  return { ...state, active: next.id };
}
