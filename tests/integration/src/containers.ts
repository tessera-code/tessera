import { getContainerRuntimeClient } from "testcontainers";

let cached: Promise<boolean> | undefined;

/**
 * Whether Docker (or another container runtime Testcontainers supports) is
 * available. Locally, suites that need it are skipped with a warning when it
 * isn't. On CI (`CI` set), a missing runtime is an error: those suites must run.
 *
 * Use with top-level await in a test file:
 *   const docker = await dockerAvailable();
 *   defineAdapterContract("postgres", setup, { skip: !docker });
 */
export function dockerAvailable(): Promise<boolean> {
  cached ??= (async () => {
    try {
      await getContainerRuntimeClient();
      return true;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (process.env["CI"]) {
        throw new Error(`Integration tests need Docker on CI, but it isn't available: ${reason}`, { cause: err });
      }
      console.warn(
        "\n⚠ Docker isn't available, so integration tests that need a real database are skipped.\n" +
          "  Install and start Docker Desktop (or Podman) to run them locally.\n",
      );
      return false;
    }
  })();
  return cached;
}
