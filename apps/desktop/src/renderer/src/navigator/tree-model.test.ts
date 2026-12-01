import { describe, expect, it } from "vitest";
import type { Namespace } from "@tessera/core";
import { autoExpand, emptyTree, keyOf, patchNode, searchLoadCandidates, visibleRows, withChildren, type TreeState } from "./tree-model";

const db = (name: string): Namespace => ({ path: [name], kind: "database", hasChildren: true });
const schema = (d: string, s: string): Namespace => ({ path: [d, s], kind: "schema", hasChildren: true });
const table = (d: string, s: string, t: string): Namespace => ({ path: [d, s, t], kind: "table", hasChildren: false });
const k = (...path: string[]) => JSON.stringify(path);

/** shop > public > (customers, orders); shop > audit (not loaded); hr (not loaded). */
function sample(): TreeState {
  let s = withChildren(emptyTree(), null, [db("shop"), db("hr")]);
  s = withChildren(s, k("shop"), [schema("shop", "public"), schema("shop", "audit")]);
  s = withChildren(s, k("shop", "public"), [table("shop", "public", "customers"), table("shop", "public", "orders")]);
  s = patchNode(s, k("shop"), { expanded: true });
  return patchNode(s, k("shop", "public"), { expanded: true });
}

const names = (s: TreeState, filter?: string) => visibleRows(s, filter).map((r) => `${"  ".repeat(r.depth)}${r.node.ref.path.at(-1)}`);

describe("object tree", () => {
  it("shows expanded nodes and their loaded children in order", () => {
    expect(names(sample())).toEqual(["shop", "  public", "    customers", "    orders", "  audit", "hr"]);
    expect(names(patchNode(sample(), k("shop"), { expanded: false }))).toEqual(["shop", "hr"]);
  });

  it("keeps expanded state when a level is refreshed, and drops removed children", () => {
    const refreshed = withChildren(sample(), k("shop"), [schema("shop", "public")]);
    expect(names(refreshed)).toEqual(["shop", "  public", "    customers", "    orders", "hr"]);
  });

  it("filters by name, opening the way to matches even through collapsed nodes", () => {
    const collapsed = patchNode(sample(), k("shop"), { expanded: false });
    expect(names(collapsed, "ORD")).toEqual(["shop", "  public", "    orders"]);
    expect(visibleRows(collapsed, "ord")[0]?.open).toBe(true);
    expect(names(sample(), "nothing")).toEqual([]);
  });

  it("shows all children of a matching node that is expanded", () => {
    expect(names(sample(), "publ")).toEqual(["shop", "  public", "    customers", "    orders"]);
  });

  it("records each row's parent for keyboard navigation", () => {
    const rows = visibleRows(sample());
    expect(rows.find((r) => r.key === k("shop", "public", "orders"))?.parent).toBe(k("shop", "public"));
    expect(rows[0]?.parent).toBeNull();
  });

  it("auto-expands the preferred database, or an only child", () => {
    expect(autoExpand([db("postgres"), db("shop")], "shop")).toEqual(db("shop"));
    expect(autoExpand([db("postgres"), db("shop")])).toBeUndefined();
    expect(autoExpand([schema("shop", "public")])).toEqual(schema("shop", "public"));
    expect(autoExpand([table("a", "b", "c")])).toBeUndefined();
  });

  it("loads unexpanded schemas, but not databases, when searching", () => {
    expect(searchLoadCandidates(sample(), 10)).toEqual([k("shop", "audit")]);
    expect(searchLoadCandidates(patchNode(sample(), k("shop", "audit"), { loading: true }), 10)).toEqual([]);
  });

  it("keys nodes by path", () => {
    expect(keyOf({ path: ["a", "b.c"], kind: "table" })).toBe('["a","b.c"]');
  });
});
