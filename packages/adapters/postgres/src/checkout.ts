import type { Pool, PoolClient } from "pg";

/** A pooled connection on loan, with the one way to give it back. */
export interface Checkout {
  client: PoolClient;
  /** Returns the connection to the pool, or closes it when `destroy` is set or it failed while on loan. */
  release(destroy: boolean): void;
}

const ignore = () => undefined;

/**
 * Borrows a connection from `pool`. pg.Pool only listens for errors on idle
 * connections, so a connection that drops while borrowed (between
 * statements) would raise an uncaught exception and crash the app. This
 * listens for that error for as long as the connection is on loan, and a
 * connection that failed is closed instead of going back to the pool.
 */
export async function checkout(pool: Pick<Pool, "connect">): Promise<Checkout> {
  const client = await pool.connect();
  let failed = false;
  const onError = () => {
    failed = true;
  };
  client.on("error", onError);
  return {
    client,
    release(destroy) {
      client.removeListener("error", onError);
      const discard = destroy || failed;
      // A closing connection can still report an error; it never returns to the pool, so this listener can't pile up.
      if (discard) client.on("error", ignore);
      client.release(discard);
    },
  };
}
