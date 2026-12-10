/**
 * The standard data every adapter's contract table holds. Each adapter's
 * setup file creates a table/collection called CONTRACT_TABLE with exactly
 * these rows, using its engine's natural types:
 *
 * | field   | type                       | notes                         |
 * |---------|----------------------------|-------------------------------|
 * | `id`    | integer, primary key       | 1..120                        |
 * | `name`  | text, not null             | "name-001".."name-120"        |
 * | `score` | floating point, nullable   | null on every 10th row        |
 *
 * Names are zero-padded lowercase ASCII so that they sort the same under
 * every collation, and scores end in .5 so they are exact in binary floats.
 */
export const CONTRACT_TABLE = "tessera_contract";

export interface ContractRow {
  id: number;
  name: string;
  score: number | null;
}

export const CONTRACT_ROWS: readonly ContractRow[] = Array.from({ length: 120 }, (_, i) => {
  const id = i + 1;
  return {
    id,
    name: `name-${String(id).padStart(3, "0")}`,
    score: id % 10 === 0 ? null : ((id * 7) % 100) + 0.5,
  };
});

/** A row that is not in CONTRACT_ROWS, for insert tests. */
export const NEW_ROW: ContractRow = { id: 1000, name: "name-new", score: 42.5 };

/** The table the table-creation (import) tests make. */
export const IMPORT_TABLE = "tessera_import";
