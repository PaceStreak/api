/**
 * Resumable CSV reader and Python-compatible CSV writer (DESIGN.md §13, spec/account.md §6).
 *
 * The reader follows Python's `csv` module with the excel dialect, which is RFC 4180 plus its
 * leniencies: a quote inside an unquoted field is literal, text after a closing quote is appended
 * (`"ab"c` reads as `abc`), and `\r\n`, `\n` or a lone `\r` ends a record. Blank lines are skipped,
 * as `csv.DictReader` does. It works on bytes: every delimiter is ASCII, so a slice may end anywhere
 * (inside a quoted field, between `\r` and `\n`, inside a UTF-8 sequence) and the next slice resumes
 * from `reader.state`, which is plain JSON.
 *
 * A whole file is read by `parseCsv`, which decodes it once and scans the text (`scanText`): decoding each field
 * on its own was most of an import's CPU. A file that is not valid UTF-8 as a whole goes through the byte reader,
 * which decodes field by field and so answers exactly as before (a field may still be valid once its quotes are
 * gone). Both readers give the same rows for the same bytes; the tests feed them the same files.
 */
import {
  binaryToBytes,
  bytesToBinary,
  concatBytes,
  decodeUtf8,
  FormatError,
  tryDecodeUtf8,
} from "./bytes.ts";

/** spec/training-a.md (importers.parse_csv). */
export const CSV_NOT_UTF8 = "CSV files need to be UTF-8.";
export const CSV_UNREADABLE = "That CSV file could not be read.";

/** Python's default `csv.field_size_limit()`. */
const DEFAULT_MAX_FIELD = 131072;

export type CsvState = {
  /** Total bytes fed so far. */
  offset: number;
  /** Bytes of the field being read (binary string). */
  field: string;
  /** Decoded fields of the record being read. */
  record: string[];
  /** 0 start of field, 1 unquoted, 2 inside quotes, 3 quote seen inside quotes, 4 after CR. */
  mode: 0 | 1 | 2 | 3 | 4;
  /** False until the first bytes are known not to be a partial BOM. */
  started: boolean;
  /** Leading bytes held while they could still be a BOM (binary string). */
  head: string;
  /** True once any field of the current record was quoted (so `""` is a record, not a blank line). */
  quoted: boolean;
};

export type CsvOptions = {
  /** One ASCII character. Default `,`. */
  delimiter?: string;
  maxFieldBytes?: number;
  /** Decodes a field's bytes. Default strict UTF-8, failing with "CSV files need to be UTF-8.". */
  decode?: (bytes: Uint8Array) => string;
};

export const initialCsvState = (): CsvState => ({
  offset: 0,
  field: "",
  record: [],
  mode: 0,
  quoted: false,
  started: false,
  head: "",
});

const QUOTE = 0x22;
const CR = 0x0d;
const BOM = [0xef, 0xbb, 0xbf];
const LF = 0x0a;

function delimiterCode(opts: CsvOptions): number {
  const d = opts.delimiter ?? ",";
  if (d.length !== 1 || d.charCodeAt(0) > 0x7f) throw new Error("delimiter must be one ASCII character");
  return d.charCodeAt(0);
}

export class CsvReader {
  state: CsvState;
  private readonly delim: number;
  private readonly maxField: number;
  private readonly decode: (bytes: Uint8Array) => string;

  constructor(state: CsvState = initialCsvState(), opts: CsvOptions = {}) {
    this.state = structuredClone(state);
    this.delim = delimiterCode(opts);
    this.maxField = opts.maxFieldBytes ?? DEFAULT_MAX_FIELD;
    this.decode = opts.decode ?? ((b) => decodeUtf8(b, CSV_NOT_UTF8));
  }

  /** Feeds the next bytes; returns the records completed by them. */
  push(chunk: Uint8Array): string[][] {
    const s = this.state;
    s.offset += chunk.length;
    let bytes: Uint8Array = chunk;
    if (!s.started) {
      // Strip a UTF-8 BOM ("utf-8-sig"), even when a slice ends inside it.
      const head = concatBytes(binaryToBytes(s.head), chunk);
      const prefix = head.subarray(0, 3).every((b, i) => b === BOM[i]);
      if (prefix && head.length < 3) {
        s.head = bytesToBinary(head);
        return [];
      }
      s.started = true;
      s.head = "";
      bytes = prefix ? head.subarray(3) : head;
    }
    return this.scan(bytes);
  }

  private scan(bytes: Uint8Array): string[][] {
    const s = this.state;
    const out: string[][] = [];
    // Accumulate the current field as byte ranges to avoid per-byte string building.
    let pending: Uint8Array[] = s.field ? [binaryToBytes(s.field)] : [];
    let pendingLen = pending[0]?.length ?? 0;
    let start = -1; // start of a run of plain field bytes in `bytes`
    const flushRun = (end: number) => {
      if (start !== -1 && end > start) {
        pending.push(bytes.subarray(start, end));
        pendingLen += end - start;
        if (pendingLen > this.maxField) throw new FormatError(CSV_UNREADABLE);
      }
      start = -1;
    };
    const endField = () => {
      const all = new Uint8Array(pendingLen);
      let at = 0;
      for (const p of pending) {
        all.set(p, at);
        at += p.length;
      }
      s.record.push(this.decode(all));
      pending = [];
      pendingLen = 0;
    };
    const endRecord = () => {
      const blank = s.record.length === 1 && s.record[0] === "" && !s.quoted;
      if (!blank) out.push(s.record);
      s.record = [];
      s.quoted = false;
    };

    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i] as number;
      if (s.mode === 4) {
        // After CR: a following LF belongs to the same line break; anything else starts a record.
        s.mode = 0;
        if (b === LF) continue;
      }
      switch (s.mode) {
        case 0:
          if (b === QUOTE) {
            s.mode = 2;
            s.quoted = true;
          } else if (b === this.delim) {
            endField();
          } else if (b === CR || b === LF) {
            endField();
            endRecord();
            if (b === CR) s.mode = 4;
          } else {
            s.mode = 1;
            start = i;
          }
          break;
        case 1:
          if (b === this.delim || b === CR || b === LF) {
            flushRun(i);
            endField();
            s.mode = 0;
            if (b !== this.delim) {
              endRecord();
              if (b === CR) s.mode = 4;
            }
          } else if (start === -1) {
            start = i;
          }
          break;
        case 2:
          if (b === QUOTE) {
            flushRun(i);
            s.mode = 3;
          } else if (start === -1) {
            start = i;
          }
          break;
        case 3:
          if (b === QUOTE) {
            // Doubled quote: a literal quote, still inside the quoted field.
            start = i;
            s.mode = 2;
          } else if (b === this.delim) {
            endField();
            s.mode = 0;
          } else if (b === CR || b === LF) {
            endField();
            endRecord();
            s.mode = b === CR ? 4 : 0;
          } else {
            // Python appends text after a closing quote to the field.
            s.mode = 1;
            start = i;
          }
          break;
        default:
          break;
      }
    }
    flushRun(bytes.length);
    s.field = pendingLen ? bytesToBinary(concatPending(pending, pendingLen)) : "";
    return out;
  }

  /** Ends the input: returns the last record if the file had no trailing newline. */
  end(): string[][] {
    const s = this.state;
    const out: string[][] = [];
    if (!s.started) {
      // One or two bytes that looked like the start of a BOM: they are content after all.
      s.started = true;
      const head = binaryToBytes(s.head);
      s.head = "";
      out.push(...this.scan(head));
    }
    // An unterminated quoted field ends at EOF, as in Python's non-strict reader.
    if (s.mode === 1 || s.mode === 2 || s.mode === 3 || s.record.length > 0 || s.field !== "") {
      s.record.push(this.decode(binaryToBytes(s.field)));
      s.field = "";
      const blank = s.record.length === 1 && s.record[0] === "" && !s.quoted;
      if (!blank) out.push(s.record);
    }
    s.record = [];
    s.mode = 0;
    s.quoted = false;
    return out;
  }
}

function concatPending(parts: Uint8Array[], len: number): Uint8Array {
  if (parts.length === 1 && parts[0]) return parts[0];
  const out = new Uint8Array(len);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Parses a whole CSV file. */
export function parseCsv(bytes: Uint8Array, opts: CsvOptions = {}): string[][] {
  if (opts.decode === undefined) {
    const bom = bytes.length >= 3 && bytes[0] === BOM[0] && bytes[1] === BOM[1] && bytes[2] === BOM[2];
    const text = tryDecodeUtf8(bom ? bytes.subarray(3) : bytes);
    if (text !== null) return scanText(text, delimiterCode(opts), opts.maxFieldBytes ?? DEFAULT_MAX_FIELD);
  }
  const r = new CsvReader(initialCsvState(), opts);
  return [...r.push(bytes), ...r.end()];
}

/**
 * Parses CSV text exactly as `parseCsv` parses its UTF-8 encoding (a leading U+FEFF is the BOM it strips; a lone
 * surrogate is U+FFFD, as the encoder writes it), without encoding and decoding it again.
 */
export function parseCsvText(text: string, opts: CsvOptions = {}): string[][] {
  if (opts.decode !== undefined) return parseCsv(new TextEncoder().encode(text), opts);
  let t = text.isWellFormed() ? text : text.toWellFormed();
  if (t.charCodeAt(0) === 0xfeff) t = t.slice(1);
  return scanText(t, delimiterCode(opts), opts.maxFieldBytes ?? DEFAULT_MAX_FIELD);
}

/** UTF-8 length of well-formed text. */
function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/**
 * The byte reader's state machine over decoded text, a field at a time: delimiters, quotes and line breaks are
 * ASCII, so they mean the same in UTF-16 as in UTF-8, and every other character is field content. Fields are slices
 * of the text; the limit is still on a field's UTF-8 bytes.
 */
function scanText(text: string, delim: number, maxField: number): string[][] {
  const out: string[][] = [];
  const n = text.length;
  let record: string[] = [];
  let quoted = false;
  const endRecord = () => {
    if (!(record.length === 1 && record[0] === "" && !quoted)) out.push(record);
    record = [];
    quoted = false;
  };
  /** Index of the next delimiter or line break at or after `from`, or `n`. */
  const fieldEnd = (from: number) => {
    let j = from;
    while (j < n) {
      const c = text.charCodeAt(j);
      if (c === delim || c === CR || c === LF) break;
      j++;
    }
    return j;
  };
  let i = 0;
  while (i < n) {
    let field: string;
    const first = text.charCodeAt(i);
    if (first === QUOTE) {
      quoted = true;
      field = "";
      let from = i + 1;
      for (;;) {
        const q = text.indexOf('"', from);
        if (q === -1) {
          // An unterminated quote runs to the end of the file.
          field += text.slice(from);
          i = n;
          break;
        }
        field += text.slice(from, q);
        if (text.charCodeAt(q + 1) === QUOTE) {
          field += '"';
          from = q + 2;
          continue;
        }
        // Text after the closing quote is appended, quotes in it literal.
        i = fieldEnd(q + 1);
        field += text.slice(q + 1, i);
        break;
      }
    } else if (first === delim || first === CR || first === LF) {
      field = "";
    } else {
      const end = fieldEnd(i + 1);
      field = text.slice(i, end);
      i = end;
    }
    if (field.length * 3 > maxField && utf8Length(field) > maxField) throw new FormatError(CSV_UNREADABLE);
    record.push(field);
    if (i === n) {
      endRecord();
      return out;
    }
    const c = text.charCodeAt(i++);
    if (c === delim) {
      if (i === n) {
        // A trailing delimiter ends the file with one more, empty, field.
        record.push("");
        endRecord();
        return out;
      }
      continue;
    }
    endRecord();
    if (c === CR && text.charCodeAt(i) === LF) i++;
  }
  return out;
}

export type CsvCell = string | number | boolean | null | undefined;

/**
 * One row as Python's `csv.writer` (excel dialect) writes it: quote only when a field holds the
 * delimiter, a quote, CR or LF; double inner quotes; `\r\n` terminator; None as empty; booleans as
 * `True`/`False`. Numbers use `String(n)`: pre-format floats where Python's repr differs (`1.0`).
 */
export function csvRow(cells: readonly CsvCell[]): string {
  if (cells.length === 1 && (cells[0] === "" || cells[0] === null || cells[0] === undefined)) {
    // Python quotes a lone empty field so the row is not read back as a blank line.
    return '""\r\n';
  }
  return `${cells.map(csvCell).join(",")}\r\n`;
}

function csvCell(cell: CsvCell): string {
  if (cell === null || cell === undefined) return "";
  const text = typeof cell === "boolean" ? (cell ? "True" : "False") : String(cell);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}
