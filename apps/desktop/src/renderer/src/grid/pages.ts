import type { DataRecord, FieldInfo, Page } from "@tessera/core";
import type { IpcError } from "../../../shared/ipc";

/**
 * Rows loaded so far for one query (a sort and filter combination), page by
 * page as the user scrolls. Every query gets a new `generation`; a page that
 * arrives for an older generation is dropped, so a slow response can't mix
 * rows from a previous sort into the new one.
 */

/** Rows asked for per `read`. */
export const PAGE_SIZE = 500;
/** Rows kept in memory at most; past this the user is asked to filter. */
export const MAX_LOADED_ROWS = 200_000;

export interface PagesState {
  generation: number;
  rows: DataRecord[];
  fields: FieldInfo[];
  /** Where the next page starts; undefined before the first page and when done. */
  cursor?: string | undefined;
  /** No more rows on the server (or the in-memory limit was reached; see `capped`). */
  done: boolean;
  capped: boolean;
  loading: boolean;
  error?: IpcError | undefined;
}

export const initialPages = (generation = 0): PagesState => ({
  generation,
  rows: [],
  fields: [],
  done: false,
  capped: false,
  loading: false,
});

/** A new sort or filter: forget the rows and start again. */
export const restart = (s: PagesState): PagesState => initialPages(s.generation + 1);

export function canLoadMore(s: PagesState): boolean {
  return !s.loading && !s.done && !s.error && (s.rows.length === 0 || s.cursor !== undefined);
}

export const loadStarted = (s: PagesState): PagesState => ({ ...s, loading: true, error: undefined });

export function pageArrived(s: PagesState, generation: number, page: Page): PagesState {
  if (generation !== s.generation) return s;
  const rows = s.rows.length === 0 ? page.records : s.rows.concat(page.records);
  const capped = rows.length >= MAX_LOADED_ROWS && page.nextCursor !== undefined;
  return {
    ...s,
    rows: capped ? rows.slice(0, MAX_LOADED_ROWS) : rows,
    fields: s.fields.length > 0 ? s.fields : page.fields,
    cursor: capped ? undefined : page.nextCursor,
    done: capped || page.nextCursor === undefined,
    capped,
    loading: false,
  };
}

export function loadFailed(s: PagesState, generation: number, error: IpcError): PagesState {
  if (generation !== s.generation) return s;
  return { ...s, loading: false, error };
}
