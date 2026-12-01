import { useCallback, useEffect, useRef, useState } from "react";
import type { ObjectRef } from "@tessera/core";
import { api } from "../api";
import { toIpcError } from "../connections/useConnections";
import { autoExpand, emptyTree, keyOf, patchNode, searchLoadCandidates, withChildren, type TreeState } from "./tree-model";

/** How many containers a search may load on its own, so a huge server can't be crawled by accident. */
const SEARCH_LOAD_BUDGET = 200;

/** Only `path` and `kind` cross IPC; main rejects unknown fields. */
export const plainRef = ({ path, kind }: ObjectRef): ObjectRef => ({ path, kind });

/**
 * The object tree of one open connection, loaded level by level as nodes
 * are expanded. `preferredDatabase` (the connection's default database) is
 * expanded on first load.
 */
export function useObjectTree(connectionId: string, preferredDatabase?: string, filter = "") {
  const [state, setState] = useState<TreeState>(emptyTree);
  const stateRef = useRef(state);
  stateRef.current = state;

  const load = useCallback(
    async (parent: string | null, { autoOpen = true, ref }: { autoOpen?: boolean; ref?: ObjectRef } = {}): Promise<void> => {
      const parentRef = ref ?? (parent === null ? undefined : stateRef.current.nodes[parent]?.ref);
      if (parent !== null && !parentRef) return;
      setState((s) => (parent === null ? { ...s, rootLoading: true, rootError: undefined } : patchNode(s, parent, { loading: true, error: undefined })));
      try {
        const children = await api.db.listNamespaces(connectionId, parentRef ? plainRef(parentRef) : undefined);
        setState((s) => withChildren(s, parent, children));
        const next = autoOpen ? autoExpand(children, parent === null ? preferredDatabase : undefined) : undefined;
        if (next) {
          const key = keyOf(next);
          setState((s) => patchNode(s, key, { expanded: true }));
          await load(key, { ref: next });
        }
      } catch (err) {
        const error = toIpcError(err);
        setState((s) => (parent === null ? { ...s, rootLoading: false, rootError: error } : patchNode(s, parent, { loading: false, error })));
      }
    },
    [connectionId, preferredDatabase],
  );

  useEffect(() => {
    setState(emptyTree());
    void load(null);
  }, [load]);

  const expand = useCallback(
    (key: string) => {
      const node = stateRef.current.nodes[key];
      if (!node?.ref.hasChildren) return;
      setState((s) => patchNode(s, key, { expanded: true }));
      if (!node.children && !node.loading) void load(key);
    },
    [load],
  );

  const collapse = useCallback((key: string) => setState((s) => patchNode(s, key, { expanded: false })), []);

  const refresh = useCallback((key: string | null) => load(key, { autoOpen: false }), [load]);

  // While searching, load unexpanded schemas so their tables can match.
  const budget = useRef(SEARCH_LOAD_BUDGET);
  useEffect(() => {
    if (!filter.trim()) {
      budget.current = SEARCH_LOAD_BUDGET;
      return;
    }
    const keys = searchLoadCandidates(state, Math.min(8, budget.current));
    budget.current -= keys.length;
    for (const key of keys) void load(key, { autoOpen: false });
  }, [filter, state, load]);

  return { state, expand, collapse, refresh };
}
