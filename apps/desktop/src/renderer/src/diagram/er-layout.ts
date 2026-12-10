import { Graph, layout as dagreLayout } from "@dagrejs/dagre";
import type { FieldInfo } from "@tessera/core";
import type { Diagram, DiagramLink, DiagramTable } from "./er-model";

/**
 * Where everything in an ER diagram goes. Tables linked by foreign keys are
 * laid out in layers by dagre, referenced tables to the left of the tables
 * that refer to them; tables with no links go in a grid underneath. Links run
 * from the referring column's row to the referenced column's row.
 */

export const HEADER_HEIGHT = 28;
export const ROW_HEIGHT = 20;
export const PAD_X = 10;
/** Room for the PK / FK badge before a column's name. */
export const BADGE_WIDTH = 24;
const MIN_WIDTH = 140;
const MAX_WIDTH = 420;
const GAP = 60;

/** Measures text in the diagram's font, in pixels. `mono` is for type names. */
export type Measure = (text: string, mono: boolean) => number;

/** A rough measure for when there's no canvas (tests): average glyph widths at 12px. */
export const approximateMeasure: Measure = (text, mono) => text.length * (mono ? 7.2 : 6.8);

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Layout {
  boxes: Map<string, Box>;
  /** The rows each table shows, in order. */
  rows: Map<string, FieldInfo[]>;
  width: number;
  height: number;
}

/** The columns a table shows: all of them, or only key columns (primary or foreign). */
export function shownRows(table: DiagramTable, diagram: Diagram, keysOnly: boolean): FieldInfo[] {
  if (!keysOnly) return table.fields;
  const linked = new Set<string>();
  for (const link of diagram.links) {
    if (link.from === table.id) link.fields.forEach((f) => linked.add(f));
    if (link.to === table.id) link.referencedFields.forEach((f) => linked.add(f));
  }
  return table.fields.filter((f) => f.isPrimaryKey || linked.has(f.name));
}

/** Names of the columns of `table` that are part of a foreign key it has. */
export function foreignKeyColumns(table: DiagramTable, diagram: Diagram): Set<string> {
  return new Set(diagram.links.filter((l) => l.from === table.id).flatMap((l) => l.fields));
}

function boxSize(table: DiagramTable, rows: FieldInfo[], measure: Measure): { width: number; height: number } {
  const header = measure(table.name, false) + 2 * PAD_X + 8;
  const widest = rows.reduce((w, f) => Math.max(w, BADGE_WIDTH + measure(f.name, false) + 16 + measure(f.type, true)), 0);
  const width = Math.ceil(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, header, widest + 2 * PAD_X)));
  return { width, height: HEADER_HEIGHT + Math.max(1, rows.length) * ROW_HEIGHT + 6 };
}

export function layoutDiagram(diagram: Diagram, keysOnly: boolean, measure: Measure = approximateMeasure): Layout {
  const rows = new Map(diagram.tables.map((t) => [t.id, shownRows(t, diagram, keysOnly)]));
  const sizes = new Map(diagram.tables.map((t) => [t.id, boxSize(t, rows.get(t.id)!, measure)]));
  const linked = new Set(diagram.links.filter((l) => l.from !== l.to).flatMap((l) => [l.from, l.to]));
  const boxes = new Map<string, Box>();
  let width = 0;
  let height = 0;

  if (linked.size > 0) {
    // Layers left to right suit a few tables; many tables make tall layers, and then layers
    // from top to bottom fill a wide screen better. Keep whichever needs less zooming out.
    const across = layers(diagram, linked, sizes, "LR");
    const down = layers(diagram, linked, sizes, "TB");
    const best = fitScale(down) > fitScale(across) * 1.1 ? down : across;
    for (const [id, box] of best.boxes) boxes.set(id, box);
    width = best.width;
    height = best.height;
  }

  // Tables with no links: rows of a grid as wide as the rest of the diagram (or wide enough for a few).
  const loose = diagram.tables.filter((t) => !linked.has(t.id));
  if (loose.length > 0) {
    const rowWidth = Math.max(width, 1200);
    let x = 0;
    let y = linked.size > 0 ? height + GAP : 0;
    let rowHeight = 0;
    for (const table of loose) {
      const size = sizes.get(table.id)!;
      if (x > 0 && x + size.width > rowWidth) {
        x = 0;
        y += rowHeight + GAP / 2;
        rowHeight = 0;
      }
      boxes.set(table.id, { x, y, ...size });
      width = Math.max(width, x + size.width);
      height = Math.max(height, y + size.height);
      x += size.width + GAP / 2;
      rowHeight = Math.max(rowHeight, size.height);
    }
  }
  return { boxes, rows, width, height };
}

type Placed = { boxes: Map<string, Box>; width: number; height: number };

/** The zoom that fits a layout in a typical diagram pane, at most full size: bigger is better. */
const fitScale = (p: Placed) => Math.min(1, 1100 / p.width, 700 / p.height);

/** dagre's layered layout of the linked tables, referenced tables first (left, or top). */
function layers(diagram: Diagram, linked: Set<string>, sizes: Map<string, { width: number; height: number }>, rankdir: "LR" | "TB"): Placed {
  const g = new Graph({ multigraph: true });
  g.setGraph(rankdir === "LR" ? { rankdir, nodesep: 30, ranksep: 110, edgesep: 20 } : { rankdir, nodesep: 50, ranksep: 90, edgesep: 20 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const id of linked) g.setNode(id, { ...sizes.get(id)! });
  for (const link of diagram.links) if (link.from !== link.to) g.setEdge(link.to, link.from, {}, link.id);
  dagreLayout(g);
  const boxes = new Map<string, Box>();
  let minX = Infinity;
  let minY = Infinity;
  for (const id of linked) {
    const node = g.node(id);
    const size = sizes.get(id)!;
    const box = { x: Math.round(node.x - size.width / 2), y: Math.round(node.y - size.height / 2), ...size };
    boxes.set(id, box);
    minX = Math.min(minX, box.x);
    minY = Math.min(minY, box.y);
  }
  let width = 0;
  let height = 0;
  for (const box of boxes.values()) {
    box.x -= minX;
    box.y -= minY;
    width = Math.max(width, box.x + box.width);
    height = Math.max(height, box.y + box.height);
  }
  return { boxes, width, height };
}

/** The middle of a column's row, or of the header when the column isn't shown. */
function rowY(layout: Layout, tableId: string, field: string | undefined): number {
  const box = layout.boxes.get(tableId)!;
  const index = (layout.rows.get(tableId) ?? []).findIndex((f) => f.name === field);
  return index < 0 ? box.y + HEADER_HEIGHT / 2 : box.y + HEADER_HEIGHT + index * ROW_HEIGHT + ROW_HEIGHT / 2;
}

export interface LinkGeometry {
  /** SVG path data for the line. */
  path: string;
  /** Where it meets the referring table, and which way it leaves it (-1 left, 1 right). */
  from: { x: number; y: number; side: -1 | 1 };
  /** Where it meets the referenced table, and on which side. */
  to: { x: number; y: number; side: -1 | 1 };
}

/**
 * The line of a foreign key: from the side of the referring table facing the
 * referenced one, to the facing side of that. Tables above one another, and
 * a table referring to itself, are joined on their right.
 */
export function linkGeometry(link: DiagramLink, layout: Layout): LinkGeometry | null {
  const a = layout.boxes.get(link.from);
  const b = layout.boxes.get(link.to);
  if (!a || !b) return null;
  const y1 = rowY(layout, link.from, link.fields[0]);
  const y2 = rowY(layout, link.to, link.referencedFields[0]);
  let side1: -1 | 1;
  let side2: -1 | 1;
  if (a.x >= b.x + b.width + 20) [side1, side2] = [-1, 1];
  else if (b.x >= a.x + a.width + 20) [side1, side2] = [1, -1];
  else [side1, side2] = [1, 1];
  const x1 = side1 < 0 ? a.x : a.x + a.width;
  const x2 = side2 < 0 ? b.x : b.x + b.width;
  const reach = side1 === side2 ? Math.max(40, Math.abs(x2 - x1) / 2 + 30) : Math.max(40, Math.abs(x2 - x1) / 2);
  const c1 = x1 + side1 * reach;
  const c2 = x2 + side2 * reach;
  return {
    path: `M ${x1} ${y1} C ${c1} ${y1}, ${c2} ${y2}, ${x2} ${y2}`,
    from: { x: x1, y: y1, side: side1 },
    to: { x: x2, y: y2, side: side2 },
  };
}
