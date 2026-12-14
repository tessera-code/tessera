import { describe, expect, it } from "vitest";
import { allLoopback, isLoopbackHost } from "./locality.js";

describe("isLoopbackHost", () => {
  it("recognises this computer", () => {
    for (const host of ["localhost", "LOCALHOST", " localhost ", "127.0.0.1", "127.1.2.3", "::1", "[::1]", "::ffff:127.0.0.1", "/var/run/postgresql"]) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
  });

  it("treats everything else as remote", () => {
    for (const host of ["", "db.example.com", "localhost.example.com", "10.0.0.5", "192.168.1.10", "128.0.0.1", "127.0.0.256", "::2", "0.0.0.0"]) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
  });
});

describe("allLoopback", () => {
  it("needs every host to be local", () => {
    expect(allLoopback(["localhost", "127.0.0.1"])).toBe(true);
    expect(allLoopback(["localhost", "db.example.com"])).toBe(false);
    expect(allLoopback([])).toBe(false);
  });
});
