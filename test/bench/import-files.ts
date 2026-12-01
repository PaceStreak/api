/**
 * Realistic import files of a chosen size, for the reader benches (test/bench/readers.bench.ts). Deterministic: the
 * same size always gives the same bytes, so runs compare.
 *
 * - GPX: a Garmin Connect export (indented, namespaced TrackPointExtension with hr and cadence), one point a second.
 * - FIT: a Garmin-style activity (file_id, device_info, event, records with position, altitude, heart rate, cadence,
 *   distance, speed and a developer power field, a lap every kilometre, then session and activity).
 * - Strava CSV: Strava's `activities.csv` shape (~40 columns, quoted descriptions with commas and line breaks), with
 *   naive ISO dates read in the profile's zone.
 * - Habit CSVs: Loop Habit Tracker's wide `Checkmarks.csv` and a long one-row-per-tick export.
 */

/** Mulberry32: a small seeded PRNG. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const enc = new TextEncoder();
const START = Date.UTC(2026, 10, 1, 6, 30, 0);

/** Joins string parts until they reach `bytes`, then closes with `tail`. */
function fill(head: string, part: (i: number) => string, tail: string, bytes: number): Uint8Array {
  const parts = [head];
  let size = head.length + tail.length;
  for (let i = 0; size < bytes; i++) {
    const p = part(i);
    parts.push(p);
    size += p.length;
  }
  parts.push(tail);
  return enc.encode(parts.join(""));
}

export function gpxFile(bytes: number): Uint8Array {
  const r = rng(1);
  let lat = 51.50735;
  let lon = -0.12776;
  let ele = 35.2;
  const head = `<?xml version="1.0" encoding="UTF-8"?>
<gpx creator="Garmin Connect" version="1.1"
  xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/11.xsd"
  xmlns:ns3="http://www.garmin.com/xmlschemas/TrackPointExtension/v1"
  xmlns="http://www.topografix.com/GPX/1/1"
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:ns2="http://www.garmin.com/xmlschemas/GpxExtensions/v3">
  <metadata>
    <link href="connect.garmin.com">
      <text>Garmin Connect</text>
    </link>
    <time>${new Date(START).toISOString()}</time>
  </metadata>
  <trk>
    <name>Morning Run</name>
    <type>running</type>
    <trkseg>
`;
  const point = (i: number) => {
    lat += (r() - 0.3) * 0.00004;
    lon += (r() - 0.4) * 0.00006;
    ele += (r() - 0.5) * 0.6;
    const hr = 120 + Math.round(30 * Math.sin(i / 300) + r() * 6);
    return `      <trkpt lat="${lat.toFixed(17)}" lon="${lon.toFixed(17)}">
        <ele>${ele.toFixed(15)}</ele>
        <time>${new Date(START + i * 1000).toISOString()}</time>
        <extensions>
          <ns3:TrackPointExtension>
            <ns3:hr>${hr}</ns3:hr>
            <ns3:cad>${80 + Math.round(r() * 10)}</ns3:cad>
          </ns3:TrackPointExtension>
        </extensions>
      </trkpt>
`;
  };
  return fill(head, point, "    </trkseg>\n  </trk>\n</gpx>\n", bytes);
}

// ---- FIT -------------------------------------------------------------------------------------------------------

const FIT_EPOCH_S = 631065600;
const CRC_TABLE = [
  0x0000, 0xcc01, 0xd801, 0x1400, 0xf001, 0x3c00, 0x2800, 0xe401, 0xa001, 0x6c00, 0x7800, 0xb401, 0x5000,
  0x9c01, 0x8801, 0x4400,
];

function crc(bytes: Uint8Array, start = 0): number {
  let c = start;
  for (const b of bytes) {
    let tmp = CRC_TABLE[c & 0xf] as number;
    c = (c >> 4) & 0x0fff;
    c = c ^ tmp ^ (CRC_TABLE[b & 0xf] as number);
    tmp = CRC_TABLE[c & 0xf] as number;
    c = (c >> 4) & 0x0fff;
    c = c ^ tmp ^ (CRC_TABLE[(b >> 4) & 0xf] as number);
  }
  return c;
}

class Body {
  bytes: number[] = [];
  u8(v: number) {
    this.bytes.push(v & 0xff);
  }
  u16(v: number) {
    this.bytes.push(v & 0xff, (v >>> 8) & 0xff);
  }
  u32(v: number) {
    this.bytes.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  }
  define(local: number, global: number, fields: [number, number, number][], dev: number[] = []) {
    this.u8(0x40 | (dev.length ? 0x20 : 0) | local);
    this.u8(0);
    this.u8(0);
    this.u16(global);
    this.u8(fields.length);
    for (const f of fields) this.bytes.push(...f);
    if (dev.length) {
      this.u8(dev.length);
      for (const [i, size] of dev.entries()) this.bytes.push(i, size, 0);
    }
  }
}

export function fitFile(bytes: number): Uint8Array {
  const r = rng(2);
  const b = new Body();
  const t0 = START / 1000 - FIT_EPOCH_S;
  b.define(0, 0, [
    [0, 1, 0x00],
    [1, 2, 0x84],
    [2, 2, 0x84],
    [3, 4, 0x8c],
    [4, 4, 0x86],
  ]);
  b.u8(0);
  b.u8(4);
  b.u16(1);
  b.u16(3990);
  b.u32(3_456_789_012);
  b.u32(t0);
  b.define(1, 23, [
    [253, 4, 0x86],
    [0, 1, 0x02],
    [2, 2, 0x84],
    [4, 2, 0x84],
  ]);
  b.u8(1);
  b.u32(t0);
  b.u8(0);
  b.u16(1);
  b.u16(3990);
  // event (21): timer start
  b.define(2, 21, [
    [253, 4, 0x86],
    [0, 1, 0x00],
    [1, 1, 0x00],
  ]);
  b.u8(2);
  b.u32(t0);
  b.u8(0);
  b.u8(0);
  // record: timestamp, lat, long, distance, enhanced_speed, enhanced_altitude, heart_rate, cadence, temperature,
  // fractional_cadence, plus a 2-byte developer power field.
  b.define(
    3,
    20,
    [
      [253, 4, 0x86],
      [0, 4, 0x85],
      [1, 4, 0x85],
      [5, 4, 0x86],
      [73, 4, 0x86],
      [78, 4, 0x86],
      [2, 2, 0x84],
      [3, 1, 0x02],
      [4, 1, 0x02],
      [13, 1, 0x01],
      [53, 1, 0x02],
    ],
    [2],
  );
  const lapDef: [number, number, number][] = [
    [253, 4, 0x86],
    [2, 4, 0x86],
    [7, 4, 0x86],
    [8, 4, 0x86],
    [9, 4, 0x86],
    [21, 2, 0x84],
    [15, 1, 0x02],
    [16, 1, 0x02],
    [25, 1, 0x00],
    [39, 1, 0x00],
  ];
  b.define(4, 19, lapDef);
  let lat = Math.round((51.50735 / 180) * 2 ** 31);
  let lon = Math.round((-0.12776 / 180) * 2 ** 31);
  let dist = 0;
  let alt = 35.2;
  let lapStart = 0;
  let lapDist = 0;
  // Leave room for the session and activity messages at the end.
  let i = 0;
  for (; b.bytes.length + 14 + 2 + 120 < bytes; i++) {
    const speed = 2.8 + r() * 0.4;
    dist += speed;
    alt += (r() - 0.5) * 0.4;
    lat += Math.round((r() - 0.3) * 400);
    lon += Math.round((r() - 0.4) * 600);
    b.u8(3);
    b.u32(t0 + i);
    b.u32(lat);
    b.u32(lon);
    b.u32(Math.round(dist * 100));
    b.u32(Math.round(speed * 1000));
    b.u32(Math.round((alt + 500) * 5));
    b.u16(Math.round((alt + 500) * 5));
    b.u8(125 + Math.round(25 * Math.sin(i / 300) + r() * 5));
    b.u8(85 + Math.round(r() * 5));
    b.u8(18);
    b.u8(0);
    b.u16(250 + Math.round(r() * 40));
    if (dist - lapDist >= 1000) {
      b.u8(4);
      b.u32(t0 + i);
      b.u32(t0 + lapStart);
      b.u32((i - lapStart) * 1000);
      b.u32((i - lapStart) * 1000);
      b.u32(Math.round((dist - lapDist) * 100));
      b.u16(5);
      b.u8(150);
      b.u8(170);
      b.u8(1);
      b.u8(0);
      lapStart = i;
      lapDist = dist;
    }
  }
  b.define(5, 18, [
    [253, 4, 0x86],
    [2, 4, 0x86],
    [5, 1, 0x00],
    [6, 1, 0x00],
    [7, 4, 0x86],
    [8, 4, 0x86],
    [9, 4, 0x86],
    [22, 2, 0x84],
    [16, 1, 0x02],
    [17, 1, 0x02],
  ]);
  b.u8(5);
  b.u32(t0 + i);
  b.u32(t0);
  b.u8(1);
  b.u8(0);
  b.u32(i * 1000);
  b.u32(i * 1000);
  b.u32(Math.round(dist * 100));
  b.u16(120);
  b.u8(148);
  b.u8(178);
  // activity (34): timestamp, num_sessions
  b.define(6, 34, [
    [253, 4, 0x86],
    [1, 2, 0x84],
  ]);
  b.u8(6);
  b.u32(t0 + i);
  b.u16(1);
  const out = new Uint8Array(14 + b.bytes.length + 2);
  const view = new DataView(out.buffer);
  out[0] = 14;
  out[1] = 0x20;
  view.setUint16(2, 2132, true);
  view.setUint32(4, b.bytes.length, true);
  out.set([0x2e, 0x46, 0x49, 0x54], 8);
  view.setUint16(12, crc(out.subarray(0, 12)), true);
  out.set(b.bytes, 14);
  view.setUint16(14 + b.bytes.length, crc(out.subarray(0, 14 + b.bytes.length)), true);
  return out;
}

// ---- CSV -------------------------------------------------------------------------------------------------------

const STRAVA_HEADER = [
  "Activity ID",
  "Activity Date",
  "Activity Name",
  "Activity Type",
  "Activity Description",
  "Elapsed Time",
  "Distance",
  "Max Heart Rate",
  "Relative Effort",
  "Commute",
  "Activity Private Note",
  "Activity Gear",
  "Filename",
  "Athlete Weight",
  "Bike Weight",
  "Moving Time",
  "Max Speed",
  "Average Speed",
  "Elevation Gain",
  "Elevation Loss",
  "Elevation Low",
  "Elevation High",
  "Max Grade",
  "Average Grade",
  "Max Cadence",
  "Average Cadence",
  "Average Heart Rate",
  "Max Watts",
  "Average Watts",
  "Calories",
  "Max Temperature",
  "Average Temperature",
  "Total Work",
  "Perceived Exertion",
  "Weighted Average Power",
  "Power Count",
  "Prefer Perceived Exertion",
  "Grade Adjusted Distance",
  "Average Elapsed Speed",
  "Dirt Distance",
];

const TYPES = ["Run", "Ride", "Walk", "Hike", "Swim", "Weight Training", "Yoga", "Rowing"];
const NAMES = [
  "Morning Run",
  "Lunch Ride",
  "Evening Walk",
  "Recovery jog",
  "Long run, easy",
  "Intervals 6x800",
];
const NOTES = [
  "",
  "",
  "Felt good",
  '"Easy, conversational" pace; legs heavy after Saturday',
  "Track session:\n6x800 @ 3:40/km\n90s jog recovery",
  "Café stop ☕ halfway, 12 °C",
];

const csvCell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
const pad = (n: number) => String(n).padStart(2, "0");

/** Naive local ISO date-times, a session about every 20 hours from 2018 on. */
function naive(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

export function stravaCsv(bytes: number): Uint8Array {
  const r = rng(3);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)] as T;
  const base = Date.UTC(2018, 0, 1, 7, 0, 0);
  const row = (i: number) => {
    const elapsed = 1200 + Math.round(r() * 5400);
    const km = (3 + r() * 30).toFixed(2);
    const cells = [
      String(1_000_000_000 + i * 137),
      naive(base + i * 20 * 3600_000 + Math.round(r() * 3600) * 1000),
      pick(NAMES),
      pick(TYPES),
      pick(NOTES),
      String(elapsed),
      km,
      String(150 + Math.round(r() * 40)),
      String(Math.round(r() * 200)),
      r() < 0.1 ? "true" : "false",
      "",
      r() < 0.5 ? "Pegasus 41" : "",
      `activities/${10_000_000 + i}.fit.gz`,
      "70.0",
      "",
      String(elapsed - Math.round(r() * 300)),
      (3 + r() * 5).toFixed(1),
      (2 + r() * 2).toFixed(3),
      (r() * 300).toFixed(1),
      (r() * 300).toFixed(1),
      (r() * 50).toFixed(1),
      (50 + r() * 200).toFixed(1),
      (r() * 20).toFixed(1),
      (r() * 0.5).toFixed(6),
      String(90 + Math.round(r() * 10)),
      (80 + r() * 10).toFixed(4),
      (130 + r() * 30).toFixed(4),
      "",
      "",
      String(300 + Math.round(r() * 900)),
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      (Number(km) * 1000 + r() * 50).toFixed(1),
      (2 + r() * 2).toFixed(4),
      "0.0",
    ];
    return `${cells.map(csvCell).join(",")}\n`;
  };
  return fill(`${STRAVA_HEADER.map(csvCell).join(",")}\n`, row, "", bytes);
}

const HABITS = [
  "Meditate",
  "Read 20 pages",
  "No sugar",
  "Stretch",
  "Journal",
  "Floss",
  "Walk 8k steps",
  "Water",
];

/** Loop Habit Tracker's `Checkmarks.csv`: newest day first, 2 done, 0 not, -1 unknown, 1 implied. */
export function loopCsv(bytes: number): Uint8Array {
  const r = rng(4);
  const last = Date.UTC(2026, 10, 30);
  const row = (i: number) => {
    const day = new Date(last - i * 86_400_000).toISOString().slice(0, 10);
    const cells = HABITS.map(() => {
      const x = r();
      return x < 0.55 ? "2" : x < 0.8 ? "0" : x < 0.9 ? "1" : "-1";
    });
    return `${day},${cells.join(",")},\n`;
  };
  return fill(`Date,${HABITS.join(",")},\n`, row, "", bytes);
}

/** One row per tick: date, habit, amount (a tracker's export or a hand-made sheet). */
export function longHabitCsv(bytes: number): Uint8Array {
  const r = rng(5);
  const first = Date.UTC(2000, 0, 1);
  let day = 0;
  let h = 0;
  const row = () => {
    h = (h + 1 + Math.floor(r() * 3)) % HABITS.length;
    if (h < 2) day++;
    const date = new Date(first + day * 86_400_000).toISOString().slice(0, 10);
    const amount = h % 3 === 0 ? String(5 + Math.round(r() * 40)) : "1";
    return `${date},${HABITS[h]},${amount}\r\n`;
  };
  return fill("date,habit,value\r\n", row, "", bytes);
}
