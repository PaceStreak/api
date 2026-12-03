/**
 * Edge inputs for the import readers, with a summary that is JSON-safe (NaN, infinities, Maps and errors spelled
 * out). `import-edges.test.ts` checks every summary against `import-edges.expected.json`, which was recorded from
 * the readers before their CPU rewrite (2026-12): the rewrite had to give byte-for-byte the same answers.
 */
import { parse as parseHabits } from "../../src/modules/habits/importer.ts";
import { isoInstant, parse, pyFloat, when } from "../../src/modules/training/importers.ts";

const enc = (text: string) => new TextEncoder().encode(text);
const bytes = (...parts: (string | number[])[]) => {
  const chunks = parts.map((p) => (typeof p === "string" ? enc(p) : Uint8Array.from(p)));
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
};

/** Plain JSON for any reader output. */
export function plain(v: unknown): unknown {
  if (typeof v === "number") {
    if (Number.isNaN(v)) return "NaN";
    if (v === Number.POSITIVE_INFINITY) return "Infinity";
    if (v === Number.NEGATIVE_INFINITY) return "-Infinity";
    if (Object.is(v, -0)) return "-0";
    return v;
  }
  if (v === undefined) return "undefined";
  if (v instanceof Map) return { map: [...v].map(([k, x]) => [plain(k), plain(x)]) };
  if (Array.isArray(v)) return v.map(plain);
  if (v !== null && typeof v === "object")
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v;
}

function attempt(fn: () => unknown): unknown {
  try {
    return { ok: plain(fn()) };
  } catch (err) {
    return { error: err instanceof Error ? `${err.constructor.name}: ${err.message}` : String(err) };
  }
}

export const TIMES = [
  "2026-09-01T06:00:00Z",
  "2026-09-01T06:00:00z",
  "2026-09-01t06:00:00Z",
  "2026-09-01 06:00:00Z",
  "2026-09-01T06:00:00.123Z",
  "2026-09-01T06:00:00.123456789Z",
  "2026-09-01T06:00:00,5Z",
  "2026-09-01T06:00:00.1",
  "2026-09-01T06:00Z",
  "2026-09-01T06Z",
  "2026-09-01T0600Z",
  "2026-09-01T060000Z",
  "2026-09-01",
  "2026-09-01T06:00:00",
  "2026-09-01T06:00:00+05:30",
  "2026-09-01T06:00:00+0530",
  "2026-09-01T06:00:00+05",
  "2026-09-01T06:00:00-03:30",
  "2026-09-01T06:00:00+05:45",
  "2026-09-01T06:00:00 +05:45",
  "2026-09-01T06:00:00-00:00",
  "2026-09-01T06:00:00+14:00",
  "2026-09-01T06:00:00+23:59",
  "2026-09-01T06:00:00+24:00",
  "2026-09-01T06:00:00+05:60",
  "2026-09-01T06:00:00+99",
  "  2026-09-01T06:00:00Z  ",
  "2026-02-28T12:00:00Z",
  "2026-02-29T12:00:00Z",
  "2024-02-29T12:00:00Z",
  "2026-02-30T12:00:00Z",
  "2026-04-31T12:00:00Z",
  "2026-13-01T12:00:00Z",
  "2026-00-01T12:00:00Z",
  "2026-01-00T12:00:00Z",
  "2026-01-32T12:00:00Z",
  "2026-01-01T24:00:00Z",
  "2026-01-01T24:00:00",
  "2026-01-01T23:60:00Z",
  "2026-01-01T23:59:60Z",
  "2026-12-31T23:59:59.999+00:00",
  "1900-02-29T00:00:00Z",
  "2000-02-29T00:00:00Z",
  "0000-01-01T00:00:00Z",
  "0099-06-15T00:00:00Z",
  "0999-06-15T00:00:00+01:00",
  "1880-01-01T12:00:00",
  "1969-12-31T23:59:59.5Z",
  "9999-12-31T23:59:59Z",
  "2026-9-01T06:00:00Z",
  "20260901T060000Z",
  "2026-09-01T06:00:00ZZ",
  "2026-09-01T06:00:00+5:30",
  "",
  "not a date",
  // DST edges, read naive in the zones below.
  "2026-03-29T00:30:00",
  "2026-03-29T01:30:00",
  "2026-03-29T02:30:00",
  "2026-10-25T00:30:00",
  "2026-10-25T01:30:00",
  "2026-10-25T02:30:00",
  "2026-03-08T02:30:00",
  "2026-11-01T01:30:00",
  "2026-04-05T01:45:00",
  "2026-10-04T02:15:00",
  "1945-09-30T12:00:00",
  "1883-11-18T12:00:00",
  "2026-03-29",
  "2026-10-25 01:30",
];

export const ZONES = [
  "UTC",
  "Europe/London",
  "America/New_York",
  "America/St_Johns",
  "Asia/Kolkata",
  "Asia/Kathmandu",
  "Australia/Lord_Howe",
  "Pacific/Chatham",
  "Pacific/Kiritimati",
  "America/Sao_Paulo",
  "Not/AZone",
];

export const FLOATS = [
  "1",
  "-1",
  "+1",
  "1.",
  ".5",
  "-.5",
  "1.5e3",
  "1.5E-3",
  "1e",
  "1_000",
  "1__0",
  "_1",
  " 12.5 ",
  "\t3\n",
  "inf",
  "-Infinity",
  "+INF",
  "nan",
  "NaN",
  "-nan",
  "infinite",
  "0x10",
  "1,5",
  "",
  " ",
  "abc",
  "51.50735100000000000",
  "-0.12775800000000000",
  "35.200000762939453",
  "0",
  "-0",
  "00012",
  "1e400",
  "1.7976931348623157e308",
  "5e-324",
];

const GPX_HEAD = `<?xml version="1.0" encoding="UTF-8"?>\r\n<gpx version="1.1" creator="t" xmlns="http://www.topografix.com/GPX/1/1" xmlns:x="urn:x">\r\n`;
const pt = (lat: string, lon: string, inner: string) => `<trkpt lat="${lat}" lon="${lon}">${inner}</trkpt>`;
const trk = (name: string, ...points: string[]) =>
  `<trk><name>${name}</name><type>running</type><trkseg>${points.join("\r\n")}</trkseg></trk>\r\n`;

export const GPX: Record<string, Uint8Array> = {
  "offsets and odd times": enc(
    `${GPX_HEAD}${trk(
      "Odd &amp; zones",
      pt("51.5", "-0.12", "<ele>10</ele><time>2026-09-01T06:00:00+05:30</time>"),
      pt("51.501", "-0.12", "<ele>11.5</ele><time>2026-09-01T00:31:00.5Z</time>"),
      pt("51.502", "-0.12", "<ele>1_2</ele><time>2026-09-01T06:02:00+0530</time>"),
      pt("51.503", "-0.12", "<ele>nan</ele><time>2026-09-01T06:03:00+05</time>"),
      pt("51.504", "-0.12", "<ele>inf</ele><time>2026-09-01 00:34:00</time>"),
      pt("51.505", "-0.12", "<time>2026-02-30T00:35:00Z</time>"),
      pt("51.506", "-0.12", "<time>2026-09-01T24:00:00Z</time>"),
      pt("abc", "-0.12", "<time>2026-09-01T00:37:00Z</time>"),
      pt("51.507", "-0.12", "<time>2026-09-01T00:38:00-00:00</time>"),
    )}</gpx>`,
  ),
  "heart rates: missing, empty, odd": enc(
    `${GPX_HEAD}${trk(
      "HR",
      pt(
        "51.5",
        "-0.12",
        "<time>2026-09-01T06:00:00Z</time><extensions><x:TPE><x:hr>142</x:hr></x:TPE></extensions>",
      ),
      pt("51.5005", "-0.12", "<time>2026-09-01T06:00:05Z</time>"),
      pt(
        "51.501",
        "-0.12",
        "<time>2026-09-01T06:00:10Z</time><extensions><x:hr></x:hr><x:hr>150</x:hr></extensions>",
      ),
      pt(
        "51.5015",
        "-0.12",
        "<time>2026-09-01T06:00:15Z</time><extensions><x:hr> 151.9 </x:hr></extensions>",
      ),
      pt("51.502", "-0.12", "<time>2026-09-01T06:00:20Z</time><extensions><x:hr>abc</x:hr></extensions>"),
      pt("51.5025", "-0.12", "<time>2026-09-01T06:00:25Z</time><extensions><x:hr>1e2</x:hr></extensions>"),
      pt("51.503", "-0.12", "<extensions><x:hr>160</x:hr></extensions>"),
      pt("51.5035", "-0.12", "<time>2026-09-01T06:00:35Z</time><extensions><x:hr>300</x:hr></extensions>"),
    )}</gpx>`,
  ),
  "BOM, entities in attributes, CDATA, comments": enc(
    `﻿${GPX_HEAD}<!-- c -->${trk(
      "<![CDATA[Run]]> &#x2615; &lt;3",
      pt("&#53;1.5", "-0.12", "<ele>1<!-- x -->0</ele><time><![CDATA[2026-09-01T06:00:00Z]]></time>"),
      pt("51.51", "-0.12", "<ele>12</ele><time>2026-09-01T06:10:00Z</time>"),
    )}<?pi x?></gpx>\r\n`,
  ),
  "U+FFFF and U+FEFB before the root": enc(
    `￿ﻻ \n${GPX_HEAD}${trk("a", pt("1", "2", "<time>2026-09-01T06:00:00Z</time>"))}</gpx>`,
  ),
  "U+FFFE before the root": enc(`￾${GPX_HEAD}</gpx>`),
  "invalid UTF-8 in an element nobody reads": bytes(
    GPX_HEAD,
    "<metadata><desc>caf",
    [0xe9],
    "</desc></metadata>",
    trk(
      "ok",
      pt("1", "2", "<time>2026-09-01T06:00:00Z</time>"),
      pt("1.01", "2", "<time>2026-09-01T06:30:00Z</time>"),
    ),
    "</gpx>",
  ),
  "invalid UTF-8 in a track name": bytes(GPX_HEAD, "<trk><name>caf", [0xe9], "</name></trk></gpx>"),
  "invalid UTF-8 split by quotes in a tag": bytes(GPX_HEAD, '<trk x="', [0xc3], '"></trk></gpx>'),
  "ampersand in CDATA": enc(`${GPX_HEAD}<trk><name><![CDATA[a & b]]></name></trk></gpx>`),
  "undefined entity": enc(`${GPX_HEAD}<trk><name>&nbsp;</name></trk></gpx>`),
  "duplicate attribute": enc(`${GPX_HEAD}${trk("d", '<trkpt lat="1" lat="2" lon="3"/>')}</gpx>`),
  "close tag with a different prefix": enc(`${GPX_HEAD}<x:trk></y:trk></gpx>`),
  "close tag with spaces": enc(`${GPX_HEAD}<trk></ trk ></gpx>`),
  "not gpx after garbage": enc("<kml></kml>"),
  "not gpx": enc(`<?xml version="1.0"?><kml><Document/></kml>`),
  "text after the root": enc(`${GPX_HEAD}</gpx>x`),
  "unterminated comment": enc(`${GPX_HEAD}</gpx><!-- open`),
  "lt inside a tag": enc(`${GPX_HEAD}<trk <x></gpx>`),
  "quoted gt inside an attribute": enc(`${GPX_HEAD}<trk name="a>b"></trk></gpx>`),
  "no tracks": enc(`${GPX_HEAD}</gpx>`),
  "a track without timestamps": enc(`${GPX_HEAD}${trk("t", pt("1", "2", "<ele>3</ele>"))}</gpx>`),
  "self-closing points and nested tracks": enc(
    `${GPX_HEAD}<trk><trkseg><trkpt lat="1" lon="2"/><trkpt lat="1.01" lon="2"><time>2026-09-01T06:00:00Z</time></trkpt><trkpt lat="1.02" lon="2"><time>2026-09-01T06:20:00Z</time><trkpt lat="9" lon="9"><time>2027-01-01T00:00:00Z</time></trkpt></trkpt></trkseg></trk><extensions><trk><trkseg><trkpt lat="5" lon="5"><time>2026-01-01T00:00:00Z</time></trkpt></trkseg></trk></extensions></gpx>`,
  ),
};

const csv = (...lines: string[]) => enc(lines.join(""));

export const TRAINING_CSV: Record<string, Uint8Array> = {
  "CRLF, quotes, BOM, units": csv(
    "﻿Date,Activity Type,Duration,Distance,Elevation Gain,Name,Notes,RPE,Feel\r\n",
    '2026-09-01 07:00,Run,45:30,"10,5",120,"Run, easy","line one\r\nline two",7,4\r\n',
    "2026-09-02T07:00:00+05:30,Ride,1:02:03,1,234.5,0,Ride,,11,0\r\n",
    "2026-09-03,Swim,3600,,,,,,\r\n",
    "\r\n",
    '2026-09-04T06:00:00Z,"Weight Training",,,,"""Quoted"" title",,"5","5"\r\n',
    "2026-02-30,Run,10:00,5,,,,,\r\n",
    "bad,Run,10:00,5,,,,,\r\n",
    "2026-09-05T07:00:00,yoga,abc,,,,,,\r\n",
    "2026-09-06T07:00:00,walk,,1e2,,,,,\r\n",
  ),
  "minutes, miles, metres and a lone CR": csv(
    "date;x\r",
    "start_time,discipline,minutes,miles,metres,title\r",
    "2026-09-01T07:00:00,run,30.5,3.1,,a\r",
    "2026-09-02T07:00:00,ride,,,12000,b",
  ),
  "DST gap and overlap, naive": csv(
    "date,type,duration\n",
    "2026-03-29T00:30:00,run,600\n",
    "2026-03-29T01:30:00,run,600\n",
    "2026-03-29T02:30:00,run,600\n",
    "2026-10-25T00:30:00,run,600\n",
    "2026-10-25T01:30:00,run,600\n",
    "2026-10-25T02:30:00,run,600\n",
    "2026-03-29,run,600\n",
    "1883-11-18T12:00:00,run,600\n",
  ),
  "no date column": csv("when,type\n2026-09-01,run\n"),
  "header only": csv("date,type\n"),
  empty: csv(""),
  "invalid UTF-8": bytes("date,title\n2026-09-01,caf", [0xe9], "\n"),
  "invalid UTF-8 rescued by quote removal": bytes('date,title\n2026-09-01,"caf', [0xc3], '"', [0xa9], "\n"),
  "a field over the size limit": csv("date,notes\n", `2026-09-01,"${"é".repeat(65_537)}"\n`),
  "a field at the size limit": csv("date,notes\n", `2026-09-01,"${"é".repeat(65_536)}"\n`),
  "unterminated quote": csv('date,notes\n2026-09-01,"open\nstill open'),
};

export const HABIT_FILES: Record<string, Uint8Array> = {
  "Loop wide": csv(
    "Date,Meditate,Read,Run,\n",
    "2026-09-03,2,0,-1,\n",
    "2026-09-02,1,2,0,\n",
    "2026-09-01,2,2,3,\n",
    "2026-09-01,0,2,2,\n",
  ),
  "wide amounts with commas and underscores": csv(
    "day;Water;Steps;Odd\r\n",
    "2026/09/01;1,5;10_000;inf\r\n",
    "2026-09-02;2;1e3;nan\r\n",
    "2026-02-29;3;4;5\r\n",
    "2024-02-29;3;4;5\r\n",
    "0000-01-01;1;1;-2\r\n",
  ),
  "long with casefold and long names": csv(
    "﻿date,habit,value\n",
    "2026-09-01,Straße,1\n",
    "2026-09-01,STRASSE,2\n",
    "2026-09-02,straße,1\n",
    `2026-09-02,${"🏃".repeat(70)},1\n`,
    `2026-09-03,  ${"a".repeat(65)}  ,1\n`,
    "2026-09-03,Σίσυφος,1\n",
    "2026-09-04,ΣΊΣΥΦΟΣ,0\n",
    "2026-09-04,Read,-1\n",
    "2026-09-05,Read,x\n",
    "2026-13-01,Read,1\n",
    "2026-09-05T10:00:00,Read,\n",
  ),
  "long without a value column, tab separated": csv(
    "Date\tTask\n2026-09-01\tFloss\n2026-09-01\tFloss\n2026-09-02\tFloss\n",
  ),
  "latin-1": bytes("date,habit\n2026-09-01,Caf", [0xe9], "\n2026-09-02,Caf", [0xe9], "\n"),
  "UTF-16LE with BOM": Uint8Array.from([
    0xff,
    0xfe,
    ...[..."date,habit\n2026-09-01,Run\n"].flatMap((c) => [c.charCodeAt(0), 0]),
  ]),
  "UTF-16BE with BOM": Uint8Array.from([
    0xfe,
    0xff,
    ...[..."date,habit\n2026-09-01,Run\n"].flatMap((c) => [0, c.charCodeAt(0)]),
  ]),
  "double BOM": bytes([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf], "date,habit\n2026-09-01,Run\n"),
  "quoted newlines in names": csv('date,habit\n2026-09-01,"Run\nfast"\n2026-09-02,"a ""b"""\n'),
  "American dates": csv("date,habit\n09/01/2026,Run\n"),
  "no date column": csv("when,habit\n2026-09-01,Run\n"),
  "nothing done": csv("date,Run\n2026-09-01,0\n"),
  "blank rows only": csv("date,Run\n,\n \n"),
};

export function summarise(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const tz of ZONES)
    for (const t of TIMES) out[`isoInstant ${tz} ${JSON.stringify(t)}`] = attempt(() => isoInstant(t, tz));
  for (const tz of ZONES)
    for (const t of TIMES) out[`when ${tz} ${JSON.stringify(t)}`] = attempt(() => when(t, tz));
  for (const f of FLOATS) out[`pyFloat ${JSON.stringify(f)}`] = attempt(() => pyFloat(f));
  for (const [name, data] of Object.entries(GPX))
    out[`gpx ${name}`] = attempt(() => parse("a.gpx", data, "UTC", null));
  for (const [name, data] of Object.entries(TRAINING_CSV))
    for (const tz of ["UTC", "Europe/London", "Asia/Kolkata"])
      out[`csv ${tz} ${name}`] = attempt(() => parse("a.csv", data, tz, null));
  // The fields recorded before the CPU rewrite; the ones added since are covered where they are used.
  for (const [name, data] of Object.entries(HABIT_FILES))
    out[`habits ${name}`] = attempt(() =>
      parseHabits("h.csv", data).map(({ name, days, binary }) => ({ name, days, binary })),
    );
  return out;
}
