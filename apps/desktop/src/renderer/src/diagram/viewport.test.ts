import { describe, expect, it } from "vitest";
import { centreOn, fitView, MAX_SCALE, MIN_SCALE, zoomAt } from "./viewport";

describe("viewport", () => {
  it("zooms around the pointer, within limits", () => {
    const view = zoomAt({ x: 10, y: 20, scale: 1 }, 2, 110, 220);
    expect(view).toEqual({ x: -90, y: -180, scale: 2 });
    // The diagram point under the pointer stays there: (110 - x) / scale is 100 before and after.
    expect((110 - view.x) / view.scale).toBe(100);
    expect(zoomAt(view, 100, 0, 0).scale).toBe(MAX_SCALE);
    expect(zoomAt(view, 0.0001, 0, 0).scale).toBe(MIN_SCALE);
  });

  it("fits big diagrams and centres small ones at their real size", () => {
    const big = fitView(2000, 1000, 1048, 548);
    expect(big.scale).toBe(0.5);
    expect(big.x).toBe(24);
    const small = fitView(200, 100, 1000, 600);
    expect(small).toEqual({ scale: 1, x: 400, y: 250 });
    expect(fitView(0, 0, 1000, 600).scale).toBe(1);
  });

  it("centres a table", () => {
    expect(centreOn({ x: 0, y: 0, scale: 2 }, { x: 100, y: 50, width: 100, height: 50 }, 800, 600)).toEqual({ x: 100, y: 150, scale: 2 });
  });
});
