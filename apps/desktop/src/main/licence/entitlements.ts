import { TesseraError, type AdapterFactory, type ConnectionConfig } from "@tessera/core";

/**
 * Whether a connection reaches a database on this computer, where everything is free
 * (ADR 0002). A connection through an SSH tunnel is remote, whatever its host says: the
 * tunnel's far end is another machine.
 */
export function isLocalConnection(config: ConnectionConfig, factory: Pick<AdapterFactory, "isLocal">): boolean {
  return config.ssh === undefined && factory.isLocal?.(config) === true;
}

/**
 * Decides what needs a licence: paid functionality on remote databases (ADR 0002). Paid
 * features call `require` before doing anything.
 */
export class Entitlements {
  constructor(
    private readonly licence: { isLicensed(): boolean },
    private readonly factoryOf: (config: ConnectionConfig) => Pick<AdapterFactory, "isLocal">,
    /** Whether anything is locked at all (`LICENCES_ON_SALE`); when false, everything is allowed. */
    private readonly enforced: boolean,
  ) {}

  /** Whether `config` may use paid functionality: nothing is locked yet, it's local, or there's a licence. */
  allows(config: ConnectionConfig): boolean {
    return !this.enforced || this.licence.isLicensed() || isLocalConnection(config, this.factoryOf(config));
  }

  /**
   * Throws `licence-required` unless `config` may use paid functionality. `what` names it
   * for the message, as a sentence start: "Creating tables", "Schema compare".
   */
  require(config: ConnectionConfig, what: string): void {
    if (this.allows(config)) return;
    throw new TesseraError(
      "licence-required",
      `${what} on remote databases needs a Tessera licence. It's free on databases on this computer. Enter a licence key in Settings.`,
    );
  }
}
