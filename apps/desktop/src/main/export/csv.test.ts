import { describe, expect, it } from "vitest";
import type { CsvOptions } from "../../shared/ipc";
import { checkCsvOptions, csvLine, encode, preamble } from "./csv";

const comma: CsvOptions = {
  delimiter: ",",
  header: true,
  encoding: "utf8",
  nullText: "",
};

describe("csvLine", () => {
  it("quotes only what needs quoting, as RFC 4180 does", () => {
    expect(csvLine(["plain", 42, 1.5, true, false], comma)).toBe("plain,42,1.5,true,false\r\n");
    expect(csvLine(["a,b", 'say "hi"', "two\nlines", "cr\rhere"], comma)).toBe('"a,b","say ""hi""","two\nlines","cr\rhere"\r\n');
    expect(csvLine([" padded", "tab\t", "in side"], comma)).toBe('" padded","tab\t",in side\r\n');
  });

  it("tells NULL from an empty string, or from text that reads like the NULL text", () => {
    expect(csvLine([null, "", undefined], comma)).toBe(',"",\r\n');
    expect(csvLine([null, "NULL", ""], { ...comma, nullText: "NULL" })).toBe('NULL,"NULL",\r\n');
  });

  it("writes objects and arrays as JSON", () => {
    expect(csvLine([{ a: 1, b: [true, null] }, [1, "x"]], comma)).toBe('"{""a"":1,""b"":[true,null]}","[1,""x""]"\r\n');
  });

  it("uses the chosen delimiter", () => {
    expect(csvLine(["a,b", "c;d", 1], { ...comma, delimiter: ";" })).toBe('a,b;"c;d";1\r\n');
    expect(csvLine(["a b", "c\td"], { ...comma, delimiter: "\t" })).toBe('a b\t"c\td"\r\n');
  });
});

describe("encodings", () => {
  it("adds a byte order mark only where it belongs", () => {
    expect(preamble("utf8")).toHaveLength(0);
    expect([...preamble("utf8-bom")]).toEqual([0xef, 0xbb, 0xbf]);
    expect([...preamble("utf16le")]).toEqual([0xff, 0xfe]);
    expect(preamble("latin1")).toHaveLength(0);
  });

  it("writes characters Latin-1 can't hold as ?", () => {
    expect(encode("café €5 😀", "latin1").toString("latin1")).toBe("café ?5 ?");
    expect(encode("café", "utf16le").toString("utf16le")).toBe("café");
  });
});

describe("checkCsvOptions", () => {
  it("refuses NULL text that would break the file", () => {
    expect(checkCsvOptions(comma)).toBeUndefined();
    expect(checkCsvOptions({ ...comma, nullText: "\\N" })).toBeUndefined();
    expect(checkCsvOptions({ ...comma, nullText: "a,b" })).toMatch(/delimiter/);
    expect(checkCsvOptions({ ...comma, nullText: '"' })).toMatch(/quotes/);
    expect(checkCsvOptions({ ...comma, nullText: " NULL" })).toMatch(/space/);
  });
});
