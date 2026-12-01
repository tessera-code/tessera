import { describe, expect, it } from "vitest";
import type { TesseraBridge } from "./ipc";
import { ApiError, unwrapBridge } from "./ipc-client";

describe("unwrapBridge", () => {
  const bridge = {
    app: { getInfo: async () => ({ ok: true, value: { name: "Tessera", version: "0.1.0", platform: "win32", electron: "45" } }) },
    db: {
      open: async (id: string) => ({ ok: false, error: { code: "auth-failed", message: `Wrong password for ${id}.`, detail: "28P01" } }),
    },
  } as unknown as TesseraBridge;
  const api = unwrapBridge(bridge);

  it("returns values from successful calls", async () => {
    expect((await api.app.getInfo()).name).toBe("Tessera");
  });

  it("throws ApiError with the code, message and detail of failed calls", async () => {
    const err = await api.db.open("abc").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: "auth-failed", message: "Wrong password for abc.", detail: "28P01" });
  });
});
