/**
 * A rectangular cell selection. `anchor` is where it started, `focus` the
 * cell that moves with the keyboard or mouse. Positions are row and visible
 * column indexes.
 */

export interface CellPos {
  row: number;
  col: number;
}

export interface Selection {
  anchor: CellPos;
  focus: CellPos;
}

export interface Range {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export function rangeOf({ anchor, focus }: Selection): Range {
  return {
    top: Math.min(anchor.row, focus.row),
    bottom: Math.max(anchor.row, focus.row),
    left: Math.min(anchor.col, focus.col),
    right: Math.max(anchor.col, focus.col),
  };
}

export function contains(range: Range, row: number, col: number): boolean {
  return row >= range.top && row <= range.bottom && col >= range.left && col <= range.right;
}

export const cellCount = (r: Range): number => (r.bottom - r.top + 1) * (r.right - r.left + 1);

/** Keeps a position inside a grid of `rows` × `cols`. */
export function clamp(pos: CellPos, rows: number, cols: number): CellPos {
  return { row: Math.max(0, Math.min(rows - 1, pos.row)), col: Math.max(0, Math.min(cols - 1, pos.col)) };
}

/** Moves the focus; with `extend` (Shift) the anchor stays, otherwise the selection collapses to one cell. */
export function moveSelection(sel: Selection, to: CellPos, extend: boolean, rows: number, cols: number): Selection {
  const focus = clamp(to, rows, cols);
  return { anchor: extend ? sel.anchor : focus, focus };
}

/** Whole rows `from`–`to` across `cols` columns. */
export function rowSelection(from: number, to: number, cols: number): Selection {
  return { anchor: { row: from, col: 0 }, focus: { row: to, col: Math.max(0, cols - 1) } };
}

/** The selected values, row by row, for copying. */
export function selectedValues<R>(range: Range, rows: R[], columns: string[], get: (row: R, column: string) => unknown): unknown[][] {
  const out: unknown[][] = [];
  const cols = columns.slice(range.left, range.right + 1);
  for (let i = range.top; i <= range.bottom && i < rows.length; i++) {
    const row = rows[i]!;
    out.push(cols.map((c) => get(row, c)));
  }
  return out;
}
