/**
 * Number guard (docs/06 C8 #1, docs/08): every number the office agent tells the user (answer text,
 * PPT / report content) must appear in something it actually computed (tool outputs) or was given
 * (file overview, the user's message), allowing for rounding and 万 / 亿 / % conversions. Numbers
 * that cannot be found are sent back to the model once to check.
 */

export type FoundNumber = { text: string; value: number; decimals: number; unit: string };

const NUM = /(?<![\w.])([-−]?\d[\d,]*(?:\.\d+)?)\s*(万|亿|%|％)?/g;

/** Numbers in a text, with how many decimals they were written with and their unit. */
export function numbersIn(text: string): FoundNumber[] {
  const out: FoundNumber[] = [];
  for (const m of String(text).matchAll(NUM)) {
    const raw = m[1].replace(/−/g, "-").replace(/,/g, "");
    const value = Number(raw);
    if (!Number.isFinite(value)) continue;
    out.push({ text: m[0].trim(), value, decimals: (raw.split(".")[1] ?? "").length, unit: m[2] ?? "" });
  }
  return out;
}

/** Every number in the evidence texts, as plain values. */
export function evidenceFrom(texts: string[]): number[] {
  const set = new Set<number>();
  for (const t of texts) for (const n of numbersIn(t)) set.add(n.value);
  return [...set];
}

function backed(n: FoundNumber, evidence: number[]): boolean {
  const tol = 0.5 * 10 ** -n.decimals + 1e-9;
  const v = Math.abs(n.value);
  for (const e0 of evidence) {
    const e = Math.abs(e0);
    if (Math.abs(e - v) <= tol) return true;
    if (n.unit === "万" && (Math.abs(e / 1e4 - v) <= tol || Math.abs(e - v * 1e4) <= tol * 1e4)) return true;
    if (n.unit === "亿" && (Math.abs(e / 1e8 - v) <= tol || Math.abs(e / 1e4 - v) <= tol)) return true;
    if ((n.unit === "%" || n.unit === "％" || !n.unit) && Math.abs(e * 100 - v) <= tol) return true; // a ratio shown as a percentage
  }
  return false;
}

/** Numbers in `text` the evidence does not back. Years, days of the month and list numbers are skipped. */
export function unbacked(text: string, evidence: number[]): string[] {
  const out = new Set<string>();
  for (const n of numbersIn(text)) {
    const v = Math.abs(n.value);
    if (!n.unit && Number.isInteger(v) && (v <= 31 || (v >= 1990 && v <= 2035))) continue;
    if (v === 100 && (n.unit === "%" || !n.unit)) continue; // "× 100%", "100%"
    if (!backed(n, evidence)) out.add(n.text);
  }
  return [...out];
}

type Block = {
  title?: string;
  subtitle?: string;
  takeaway?: string;
  note?: string;
  points?: string[];
  kpis?: { value?: string; note?: string }[];
  rows?: unknown[][];
  left?: { heading?: string; points?: string[] };
  right?: { heading?: string; points?: string[] };
  chart?: { series?: { values?: unknown[] }[] };
};

/** The text a reader sees in a make_report spec (titles, summary, KPIs, points, notes, tables, chart values). */
export function specText(spec: unknown): string {
  const s = (typeof spec === "string" ? safeJson(spec) : spec) as { title?: string; subtitle?: string; summary?: string[]; blocks?: Block[] } | null;
  if (!s || typeof s !== "object") return "";
  const parts: unknown[] = [s.title, s.subtitle, ...(s.summary ?? [])];
  for (const b of s.blocks ?? []) {
    parts.push(b.title, b.subtitle, b.takeaway, b.note, ...(b.points ?? []));
    for (const k of b.kpis ?? []) parts.push(k.value, k.note);
    for (const r of b.rows ?? []) parts.push(r.join(" "));
    for (const side of [b.left, b.right]) if (side) parts.push(side.heading, ...(side.points ?? []));
    if (b.chart) parts.push((b.chart.series ?? []).flatMap((x) => x.values ?? []).join(" "));
  }
  return parts.filter((p) => p !== undefined && p !== null && p !== "").join("\n");
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
