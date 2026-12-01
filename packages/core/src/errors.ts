/** Thrown for any write attempted through a connection marked read-only. */
export class ReadOnlyConnectionError extends Error {
  constructor(connectionName: string) {
    super(`"${connectionName}" is read-only. Turn off read-only mode in its settings to make changes.`);
    this.name = "ReadOnlyConnectionError";
  }
}
