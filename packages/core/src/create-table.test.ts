import { describe, expect, it } from "vitest";
import { columnTypeProblem, createTableStatement, newNameProblem, newTablePath } from "./create-table.js";

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

describe("columnTypeProblem", () => {
  it.each(["text", "bigint", "double precision", "numeric(12, 2)", "numeric(12,2)", "nvarchar(max)", "VARCHAR2(4000 CHAR)", "timestamp with time zone", "timestamp(3) with time zone", "NUMBER(19)"])(
    "accepts %s",
    (type) => expect(columnTypeProblem(type)).toBeUndefined(),
  );

  it.each(["", "  ", "int; DROP TABLE x", "text DEFAULT 'a'", "varchar(10", "int -- comment", "a.b"])("refuses %j", (type) => {
    expect(columnTypeProblem(type)).toBeDefined();
  });
});

describe("newNameProblem", () => {
  it("accepts names with spaces, quotes and other scripts", () => {
    expect(newNameProblem('order "items"', "table")).toBeUndefined();
    expect(newNameProblem("prénom", "column")).toBeUndefined();
  });

  it("refuses empty, padded, overlong and control-character names", () => {
    expect(newNameProblem("", "table")).toBe("Give the table a name.");
    expect(newNameProblem(" a", "column")).toMatch(/starts or ends with a space/);
    expect(newNameProblem("x".repeat(129), "column")).toMatch(/longer than 128/);
    expect(newNameProblem("a\nb", "column")).toMatch(/control character/);
  });
});

describe("createTableStatement", () => {
  it("quotes each name and keeps each type", () => {
    expect(
      createTableStatement('"s"."t"', [
        { name: "id", type: "bigint" },
        { name: 'say "hi"', type: " text " },
      ], quote),
    ).toBe('CREATE TABLE "s"."t" (\n  "id" bigint,\n  "say ""hi""" text\n)');
  });

  it("refuses no columns, bad types and names that differ only in case", () => {
    expect(() => createTableStatement("t", [], quote)).toThrow(/at least one column/);
    expect(() => createTableStatement("t", [{ name: "a", type: "int); DROP TABLE x; --" }], quote)).toThrow(/doesn't look like a column type/);
    expect(() =>
      createTableStatement("t", [
        { name: "Name", type: "text" },
        { name: "name", type: "text" },
      ], quote),
    ).toThrow('Two columns are named "name".');
  });
});

describe("newTablePath", () => {
  it("adds the name to the parent's path", () => {
    expect(newTablePath({ path: ["db", "public"] }, 2, "items", "a schema")).toEqual(["db", "public", "items"]);
  });

  it("refuses the wrong kind of parent and bad names", () => {
    expect(() => newTablePath({ path: ["db"] }, 2, "items", "a schema")).toThrow("A new table goes in a schema.");
    expect(() => newTablePath({ path: ["db", "public"] }, 2, "", "a schema")).toThrow("Give the table a name.");
  });
});
