import { describe, expect, it } from "vitest";
import { supportedSentence } from "./supported";

const engine = (engine: string, displayName: string) => ({ engine, displayName });

describe("supportedSentence", () => {
  it("lists every engine in registry order", () => {
    expect(supportedSentence([engine("postgres", "PostgreSQL"), engine("mysql", "MySQL / MariaDB"), engine("redis", "Redis")])).toBe(
      "PostgreSQL, MySQL / MariaDB and Redis are supported today.",
    );
  });

  it("leaves out the in-memory development engine", () => {
    expect(supportedSentence([engine("sqlite", "SQLite"), engine("memory", "In-memory (development)"), engine("oracle", "Oracle")])).toBe(
      "SQLite and Oracle are supported today.",
    );
  });

  it("handles one engine, and none", () => {
    expect(supportedSentence([engine("sqlite", "SQLite")])).toBe("SQLite is supported today.");
    expect(supportedSentence([engine("memory", "In-memory (development)")])).toBeNull();
    expect(supportedSentence([])).toBeNull();
  });
});
