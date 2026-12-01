import { connect } from "node:net";
import { describe, expect, it } from "vitest";
import { GenericContainer, Wait } from "testcontainers";
import { dockerAvailable } from "./containers.js";

const docker = await dockerAvailable();

// Proves the container plumbing works (locally and on CI) independently of
// any adapter, so a failure here points at Docker, not at adapter code.
describe.skipIf(!docker)("Docker via Testcontainers", () => {
  it("starts a database container and reaches its port", async () => {
    const container = await new GenericContainer("redis:7-alpine")
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
      .start();
    try {
      const reached = await new Promise<boolean>((resolve, reject) => {
        const socket = connect(container.getMappedPort(6379), container.getHost(), () => {
          socket.end();
          resolve(true);
        });
        socket.on("error", reject);
      });
      expect(reached).toBe(true);
    } finally {
      await container.stop();
    }
  });
});
