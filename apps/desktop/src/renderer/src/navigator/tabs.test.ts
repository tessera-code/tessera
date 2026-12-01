import { describe, expect, it } from "vitest";
import type { ObjectRef } from "@tessera/core";
import { closeTab, cycle, noTabs, openTab, tabId } from "./tabs";

const t = (name: string): ObjectRef => ({ path: ["db", "public", name], kind: "table" });
const ids = (s: { tabs: { target: ObjectRef }[] }) => s.tabs.map((x) => x.target.path[2]);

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
    expect(s.tabs[2]?.view).toBe("structure");
  });

  it("activates the right neighbour, else the left, when closing the active tab", () => {
    let s = [t("a"), t("b"), t("c")].reduce((acc, x) => openTab(acc, x, "data"), noTabs);
    s = { ...s, active: tabId(t("b")) };
    s = closeTab(s, tabId(t("b")));
    expect(s.active).toBe(tabId(t("c")));
    s = closeTab(s, tabId(t("c")));
    expect(s.active).toBe(tabId(t("a")));
    s = closeTab(s, tabId(t("a")));
    expect(s).toEqual({ tabs: [], active: null });
  });

  it("keeps the active tab when closing another, and cycles with wrap-around", () => {
    let s = [t("a"), t("b")].reduce((acc, x) => openTab(acc, x, "data"), noTabs);
    expect(closeTab(s, tabId(t("a"))).active).toBe(tabId(t("b")));
    s = cycle(s, 1);
    expect(s.active).toBe(tabId(t("a")));
    expect(cycle(s, -1).active).toBe(tabId(t("b")));
  });
});
