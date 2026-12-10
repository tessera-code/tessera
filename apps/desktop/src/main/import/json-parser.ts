import { TesseraError } from "@tessera/core";

/**
 * Reads a JSON file of records as it streams in: either one array of
 * objects (`[{…}, {…}]`) or JSON Lines (one object per line). Which one is
 * decided by the first character. Feed it text with `push`, then call `end`.
 */
export class JsonRecordParser {
  private style: "array" | "lines" | undefined;
  private ended = false;
  /** Array: nesting inside the current item; strings are skipped. */
  private depth = 0;
  private inString = false;
  private escaped = false;
  private item = "";
  private inItem = false;
  private count = 0;
  private line = "";

  push(text: string): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    let i = 0;
    if (!this.style) {
      while (i < text.length && isSpace(text[i]!)) i++;
      if (i === text.length) return out;
      if (text[i] === "﻿") i++;
      if (text[i] === "[") {
        this.style = "array";
        i++;
      } else if (text[i] === "{") {
        this.style = "lines";
      } else {
        throw new TesseraError("invalid-input", "This isn't a JSON file Tessera can import: it should hold an array of objects, or one object per line.");
      }
    }
    if (this.style === "lines") this.pushLines(text.slice(i), out);
    else this.pushArray(text, i, out);
    return out;
  }

  /** Throws when the file stopped part way through. */
  end(): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    if (this.style === "lines") {
      if (this.line.trim()) this.addLine(this.line, out);
      this.line = "";
    } else if (this.style === "array" && !this.ended) {
      throw new TesseraError("invalid-input", "The JSON file ends before its array does: it may have been cut short.");
    }
    return out;
  }

  private pushLines(text: string, out: Record<string, unknown>[]): void {
    const lines = (this.line + text).split("\n");
    this.line = lines.pop()!;
    for (const line of lines) if (line.trim()) this.addLine(line, out);
  }

  private addLine(line: string, out: Record<string, unknown>[]): void {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (err) {
      throw new TesseraError("invalid-input", `Record ${this.count + 1} of the file isn't valid JSON: ${(err as Error).message}`);
    }
    out.push(this.record(value));
  }

  private pushArray(text: string, from: number, out: Record<string, unknown>[]): void {
    let start = this.inItem ? from : -1;
    for (let i = from; i < text.length; i++) {
      const c = text[i]!;
      if (this.ended) {
        if (!isSpace(c)) throw new TesseraError("invalid-input", "The JSON file has more after its array ends.");
        continue;
      }
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (c === "\\") this.escaped = true;
        else if (c === '"') this.inString = false;
        continue;
      }
      if (this.depth === 0 && (c === "," || c === "]")) {
        if (this.inItem) {
          this.addItem(this.item + text.slice(start, i), out);
          this.item = "";
          this.inItem = false;
          start = -1;
        } else if (c === "," || this.count > 0) {
          throw new TesseraError("invalid-input", `The JSON array has an empty item after record ${this.count}.`);
        }
        if (c === "]") this.ended = true;
        continue;
      }
      if (!this.inItem) {
        if (isSpace(c)) continue;
        this.inItem = true;
        start = i;
      }
      if (c === '"') this.inString = true;
      else if (c === "{" || c === "[") this.depth++;
      else if (c === "}" || c === "]") this.depth--;
    }
    if (this.inItem && start >= 0) this.item += text.slice(start);
  }

  private addItem(text: string, out: Record<string, unknown>[]): void {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (err) {
      throw new TesseraError("invalid-input", `Record ${this.count + 1} of the file isn't valid JSON: ${(err as Error).message}`);
    }
    out.push(this.record(value));
  }

  private record(value: unknown): Record<string, unknown> {
    this.count++;
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new TesseraError("invalid-input", `Record ${this.count} of the file isn't an object, so it has no fields to import.`);
    }
    return value as Record<string, unknown>;
  }
}

function isSpace(c: string): boolean {
  return c === " " || c === "\n" || c === "\r" || c === "\t";
}
