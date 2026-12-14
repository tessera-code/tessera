/**
 * Whether a host name or address is this computer: `localhost`, an IPv4 address in
 * 127.0.0.0/8, `::1` (also in brackets, or as ::ffff:127.x.x.x), or a Unix socket path,
 * which can only be local. Licensing treats databases there as local (ADR 0002). No name
 * lookup: a name that happens to resolve to this computer still counts as remote.
 */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (h === "localhost" || h.startsWith("/")) return true;
  if (h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  const v4 = /^(?:::ffff:)?127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return v4 !== null && v4.slice(1).every((part) => Number(part) <= 255);
}

/** `isLoopbackHost` for every host, and false for none: a connection is local only if all its servers are. */
export function allLoopback(hosts: readonly string[]): boolean {
  return hosts.length > 0 && hosts.every(isLoopbackHost);
}

/** Runs `check`, counting settings it can't read as remote. For `AdapterFactory.isLocal`, which must not throw. */
export function localWhen(check: () => boolean): boolean {
  try {
    return check();
  } catch {
    return false;
  }
}
