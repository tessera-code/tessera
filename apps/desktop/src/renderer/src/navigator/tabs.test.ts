import { describe, expect, it } from "vitest";
import type { ObjectRef } from "@tessera/core";
import { closeTab, cycle, noTabs, openCompareTab, openQueryTab, openTab, tabId, type Tab } from "./tabs";

const t = (name: string): ObjectRef => ({ path: ["db", "public", name], kind: "table" });
const ids = (s: { tabs: Tab[] }) => s.tabs.map((x) => (x.kind === "object" ? x.target.path[2] : x.kind === "query" ? x.title : `compare ${x.target.path.join(".")}`));

describe("tabs", () => {
  it("opens new tabs beside the active one and reuses open ones", () => {
    let s = openTab(noTabs, t("a"), "data");
    s = openTab(s, t("b"), "data");
    s = { ...s, active: tabId(t("a")) };
    s = openTab(s, t("c"), "data");
    expect(ids(s)).toEqual(["a", "c", "b"]);
    s = openTab(s, t("b"), "structure");
    expect(ids(s)).toEqual(["a", "c", "b"]);
    expect(s.active).toBe(tabId(t("b")));
    expect(s.tabs[2]).toMatchObject({ view: "structure" });
  });

  it("activates the right neighbour, else the left, when closing the active tab", () => {
    let s = [t("a"), t("b"), t("c")].reduce((acc, x) => openTab(acc, x, "data"), noTabs);
    s = { ...s, active: tabId(t("b")) };
    s = closeTab(s, tabId(t("b")));
    expect(s.active).toBe(tabId(t("c")));
    s = closeTab(s, tabId(t("c")));
    expect(s.active).toBe(tabId(t("a")));
    s = closeTab(s, tabId(t("a")));
    expect(s).toMatchObject({ tabs: [], active: null });
  });

  it("keeps the active tab when closing another, and cycles with wrap-around", () => {
    let s = [t("a"), t("b")].reduce((acc, x) => openTab(acc, x, "data"), noTabs);
    expect(closeTab(s, tabId(t("a"))).active).toBe(tabId(t("b")));
    s = cycle(s, 1);
    expect(s.active).toBe(tabId(t("a")));
    expect(cycle(s, -1).active).toBe(tabId(t("b")));
  });
});

describe("query tabs", () => {
  it("numbers new query tabs and opens them beside the active tab", () => {
    let s = openTab(noTabs, t("a"), "data");
    s = openQueryTab(s, "SELECT 1");
    s = openQueryTab({ ...s, active: tabId(t("a")) });
    expect(ids(s)).toEqual(["a", "Query 2", "Query 1"]);
    expect(s.active).toBe("query:2");
    expect(s.tabs.find((x) => x.id === "query:1")).toMatchObject({ initialText: "SELECT 1" });
    // Numbers keep counting after closing.
    s = openQueryTab(closeTab(s, "query:2"));
    expect(s.active).toBe("query:3");
  });
});

describe("compare tabs", () => {
  it("opens one per schema beside the active tab, switching to it when it's open", () => {
    const schema: ObjectRef = { path: ["db", "public"], kind: "schema" };
    let s = openTab(noTabs, t("a"), "data");
    s = openTab(s, t("b"), "data");
    s = openCompareTab({ ...s, active: tabId(t("a")) }, schema);
    expect(ids(s)).toEqual(["a", "compare db.public", "b"]);
    expect(s.active).toBe('compare:["db","public"]');
    s = openCompareTab({ ...s, active: tabId(t("b")) }, schema);
    expect(s.tabs).toHaveLength(3);
    expect(s.active).toBe('compare:["db","public"]');
  });
});
