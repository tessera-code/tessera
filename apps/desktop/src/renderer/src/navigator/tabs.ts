import type { ObjectRef } from "@tessera/core";
import type { ObjectTab } from "./Navigator";

/** Open objects as tabs: one per object, opened beside the current tab. */

export interface Tab {
  id: string;
  target: ObjectRef;
  view: ObjectTab;
}

export interface Tabs {
  tabs: Tab[];
  active: string | null;
}

export const noTabs: Tabs = { tabs: [], active: null };

export const tabId = (target: ObjectRef): string => JSON.stringify(target.path);

/** Opens `target` (or switches to it if it's already open) showing `view`. */
export function openTab(state: Tabs, target: ObjectRef, view: ObjectTab): Tabs {
  const id = tabId(target);
  if (state.tabs.some((t) => t.id === id)) {
    return { tabs: state.tabs.map((t) => (t.id === id ? { ...t, view } : t)), active: id };
  }
  const at = state.tabs.findIndex((t) => t.id === state.active);
  const tabs = [...state.tabs];
  tabs.splice(at + 1, 0, { id, target, view });
  return { tabs, active: id };
}

/** Closes a tab; closing the active one activates its right neighbour, else its left. */
export function closeTab(state: Tabs, id: string): Tabs {
  const at = state.tabs.findIndex((t) => t.id === id);
  if (at < 0) return state;
  const tabs = state.tabs.filter((t) => t.id !== id);
  if (state.active !== id) return { tabs, active: state.active };
  return { tabs, active: (tabs[at] ?? tabs[at - 1])?.id ?? null };
}

export function setView(state: Tabs, id: string, view: ObjectTab): Tabs {
  return { ...state, tabs: state.tabs.map((t) => (t.id === id ? { ...t, view } : t)) };
}

/** The tab `offset` places from the active one, wrapping around (Ctrl+Tab). */
export function cycle(state: Tabs, offset: number): Tabs {
  if (state.tabs.length === 0) return state;
  const at = Math.max(0, state.tabs.findIndex((t) => t.id === state.active));
  const next = state.tabs[(at + offset + state.tabs.length) % state.tabs.length]!;
  return { ...state, active: next.id };
}
