/**
 * One deliverable (the JSON office_view.preview() makes) as a standalone HTML page (docs/18): shown in the app's
 * preview (a sandboxed iframe, no scripts) and printed to PDF by the desktop app. All text is escaped; pictures are
 * only base64 PNG / JPEG / GIF / WEBP data from our own Python. Decks are 16:9 pages in the order PowerPoint shows them.
 */

export type PreviewData =
  | { kind: "xlsx"; sheets: { name: string; rows: string[][]; total_rows: number; total_cols: number; formulas?: number }[] }
  | { kind: "docx"; blocks: ({ t: "h1" | "h2" | "h3" | "h4" | "p" | "li"; text: string } | { t: "table"; rows: string[][] } | { t: "img"; mime: string; data: string })[] }
  | { kind: "pptx"; spec?: boolean; title?: string; slides: Slide[] }
  | { kind: "text"; text: string }
  | { kind: "none" }
  | { kind: "error"; error: string };

type Theme = { primary: string; accent: string; dark: string; muted: string; light: string; line: string; good: string; bad: string };
type Slide = Record<string, unknown> & { kind: string };

const esc = (v: unknown) =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
const hex = (v: unknown, fallback: string) => (typeof v === "string" && /^[0-9a-fA-F]{6}$/.test(v) ? `#${v}` : fallback);
const img = (mime: unknown, data: unknown) =>
  typeof data === "string" && /^[A-Za-z0-9+/=\s]+$/.test(data) && /^image\/(png|jpeg|gif|webp)$/.test(String(mime)) ? `<img src="data:${mime};base64,${data.replace(/\s/g, "")}">` : "";
const list = (v: unknown) => (Array.isArray(v) ? v : []);

function table(rows: unknown[][], head = true, highlight: number[] = []) {
  if (!rows.length) return "";
  const [first, ...rest] = head ? rows : [[], ...rows];
  return `<table>${head ? `<thead><tr>${list(first).map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead>` : ""}<tbody>${rest
    .map((r, i) => `<tr${highlight.includes(i) ? ' class="hl"' : ""}>${list(r).map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`)
    .join("")}</tbody></table>`;
}

function slideHtml(s: Slide, n: number, T: Theme, deckTitle: string) {
  const foot = `<div class="foot"><span>${esc(s.source ? `资料来源：${String(s.source).replace(/^\s*(资料)?来源[:：]\s*/, "")}` : deckTitle)}</span><span>${n}</span></div>`;
  const head = (title: unknown) => `<div class="st"><i></i>${esc(title)}</div>`;
  const pts = (v: unknown) => `<ul>${list(v).map((p) => `<li>${esc(p)}</li>`).join("")}</ul>`;
  let body = "";
  switch (s.kind) {
    case "cover":
      return `<section class="slide cover" data-page="${n}" style="background:${T.primary}"><div class="bar" style="background:${T.accent}"></div><h1>${esc(s.title)}</h1>${s.subtitle ? `<h2>${esc(s.subtitle)}</h2>` : ""}<div class="meta">${esc(s.meta)}</div></section>`;
    case "section":
      return `<section class="slide sec" data-page="${n}"><div class="left" style="background:${T.primary}">${String(n).padStart(2, "0")}</div><div class="right"><h1>${esc(s.title)}</h1>${s.subtitle ? `<h2>${esc(s.subtitle)}</h2>` : ""}</div></section>`;
    case "summary":
      body = `<ol class="sum">${list(s.points).map((p) => `<li><b style="background:${T.primary}"></b>${esc(p)}</li>`).join("")}</ol>`;
      break;
    case "kpis":
      body = `<div class="kpis">${list(s.kpis)
        .map((k: Record<string, unknown>) => {
          const tr = k.trend === "up" ? `<em style="color:${T.good}">▲</em>` : k.trend === "down" ? `<em style="color:${T.bad}">▼</em>` : "";
          return `<div class="kpi"><div class="v" style="color:${T.primary}">${esc(k.value)}${tr}</div><div class="l">${esc(k.label)}</div>${k.note ? `<div class="n">${esc(k.note)}</div>` : ""}</div>`;
        })
        .join("")}</div>${s.takeaway ? `<p class="take">${esc(s.takeaway)}</p>` : ""}`;
      break;
    case "chart":
      body = `<div class="chart">${s.png ? img("image/png", s.png) : `<div class="muted">（图表：${esc((s.chart as { type?: string })?.type)}）</div>`}${s.points ? pts(s.points) : ""}</div>`;
      break;
    case "table":
      body = `${table([list(s.columns), ...list(s.rows).map(list)], true, list(s.highlight_rows).map(Number))}${s.note ? `<p class="muted">${esc(s.note)}</p>` : ""}`;
      break;
    case "compare": {
      const side = (x: Record<string, unknown> | undefined) => `<div class="side"><h3>${esc(x?.heading)}</h3>${pts(x?.points)}</div>`;
      body = `<div class="cmp">${side(s.left as Record<string, unknown>)}${side(s.right as Record<string, unknown>)}</div>`;
      break;
    }
    case "text":
      body = `${list(s.texts).slice(1).map((t) => `<p>${esc(t)}</p>`).join("")}${s.table ? table(list(s.table).map(list)) : ""}`;
      return `<section class="slide" data-page="${n}">${head(list(s.texts)[0] ?? "")}<div class="sb">${body}</div>${foot}</section>`;
    default:
      body = pts(s.points);
  }
  return `<section class="slide" data-page="${n}">${head(s.title)}<div class="sb">${body}</div>${foot}</section>`;
}

const CSS = `
*{box-sizing:border-box}body{margin:0;font-family:"Microsoft YaHei","PingFang SC","Noto Sans CJK SC",sans-serif;color:#1a1a1a;background:#e9ecf1}
.doc{max-width:820px;margin:0 auto;background:#fff;padding:48px 56px;line-height:1.75;font-size:14.5px}
.doc h1{font-size:26px;margin:0 0 18px}.doc h2{font-size:20px;margin:26px 0 10px}.doc h3{font-size:17px;margin:20px 0 8px}.doc h4{font-size:15px}
.doc img{max-width:100%;display:block;margin:12px auto}.doc li{margin-left:1.2em}
table{border-collapse:collapse;width:100%;margin:10px 0;font-size:12.5px}th,td{border:1px solid #d9dee5;padding:4px 8px;text-align:left;vertical-align:top}th{background:#f3f5f8}tr.hl td{background:#fff4e5}
.sheet{background:#fff;margin:0 0 18px;padding:16px 20px}.sheet h2{font-size:16px;margin:0 0 8px}.sheet td{white-space:nowrap}.wrap{overflow:auto}
.muted{color:#6b7280;font-size:12px}
.slide{width:960px;height:540px;margin:0 auto 18px;background:#fff;position:relative;overflow:hidden}
.slide .st{font-size:24px;font-weight:700;padding:30px 44px 12px;border-bottom:1px solid #d9dee5;display:flex;gap:14px;align-items:center}.slide .st i{width:6px;height:34px;background:var(--accent)}
.slide .sb{padding:20px 44px;font-size:15px}.slide ul{padding-left:1.2em;line-height:1.8}
.slide .foot{position:absolute;left:0;right:0;bottom:0;height:28px;background:#f3f5f8;display:flex;justify-content:space-between;padding:6px 44px;font-size:10px;color:#6b7280}
.cover{color:#fff;padding:150px 66px}.cover .bar{width:80px;height:6px;margin-bottom:18px}.cover h1{font-size:40px;margin:0}.cover h2{font-size:20px;font-weight:400;color:#d6dee8}.cover .meta{position:absolute;bottom:60px;color:#afc0d3}
.sec{display:flex}.sec .left{width:320px;color:#fff;font-size:58px;font-weight:700;padding:200px 50px}.sec .right{padding:200px 50px}.sec h1{font-size:32px;margin:0}.sec h2{font-size:18px;font-weight:400;color:#6b7280}
.sum{list-style:none;padding:0}.sum li{display:flex;gap:16px;align-items:center;margin:0 0 18px;font-size:17px}.sum b{flex:none;width:30px;height:30px;border-radius:50%}
.kpis{display:flex;gap:18px;margin-top:30px}.kpi{flex:1;background:#f3f5f8;padding:22px;border-radius:8px}.kpi .v{font-size:30px;font-weight:700}.kpi .l{margin-top:6px}.kpi .n{font-size:12px;color:#6b7280}.take{margin-top:28px;font-size:16px}
.chart img{max-width:100%;max-height:330px;display:block}.chart ul{font-size:14px}
.cmp{display:flex;gap:30px}.side{flex:1;background:#f3f5f8;padding:16px 20px;border-radius:8px}.side h3{margin:0}
pre{white-space:pre-wrap;font-size:13px}
@media print{body{background:#fff}.slide,.sheet{margin:0}.doc{padding:0;max-width:none}@page{margin:12mm}
.wrap{overflow:visible}.sheet{padding:0 0 12px;break-inside:auto}.sheet td,.sheet th{white-space:normal;word-break:normal;overflow-wrap:break-word;font-size:9px;padding:2px 4px}tr{break-inside:avoid}thead{display:table-header-group}}
`;
const DECK_PRINT = `.deck{padding:18px 0}@media print{@page{size:960px 540px;margin:0}html,body{margin:0;padding:0}.deck{padding:0}.slide{margin:0;break-after:page;page-break-after:always}.slide:last-child{break-after:auto;page-break-after:auto}}`;

/** The page for one deliverable. `title`: shown on top of tables and text. */
export function previewHtml(data: PreviewData, title = ""): string {
  let body = "";
  let extra = "";
  if (data.kind === "xlsx") {
    body = data.sheets
      .map(
        (s) =>
          `<div class="sheet"><h2>${esc(s.name)}</h2><div class="muted">${s.total_rows} 行 × ${s.total_cols} 列${s.rows.length < s.total_rows ? `，预览前 ${s.rows.length} 行` : ""}${s.formulas ? `；${s.formulas} 个公式单元格显示的是公式（用 Excel 打开会算出结果）` : ""}</div><div class="wrap">${table(s.rows)}</div></div>`,
      )
      .join("");
    body = `<div style="padding:18px">${body || '<div class="muted">（空表格）</div>'}</div>`;
  } else if (data.kind === "docx") {
    body = `<div class="doc">${data.blocks
      .map((b) => (b.t === "table" ? table(b.rows) : b.t === "img" ? img(b.mime, b.data) : b.t === "li" ? `<li>${esc(b.text)}</li>` : `<${b.t}>${esc(b.text)}</${b.t}>`))
      .join("")}</div>`;
  } else if (data.kind === "pptx") {
    const T = (data.slides[0]?.theme ?? {}) as Partial<Theme>;
    const theme: Theme = {
      primary: hex(T.primary, "#1F3A5F"),
      accent: hex(T.accent, "#E07A2F"),
      dark: "#1A1A1A",
      muted: "#6B7280",
      light: "#F3F5F8",
      line: "#D9DEE5",
      good: hex(T.good, "#2E7D4F"),
      bad: hex(T.bad, "#C0392B"),
    };
    extra = `:root{--accent:${theme.accent}}${DECK_PRINT}`;
    body = `<div class="deck">${data.slides.map((s, i) => slideHtml(s, i + 1, theme, data.title ?? title)).join("")}</div>`;
  } else if (data.kind === "text") {
    body = `<div class="doc"><pre>${esc(data.text)}</pre></div>`;
  } else if (data.kind === "error") {
    body = `<div class="doc"><p>无法预览：${esc(data.error)}</p></div>`;
  } else body = `<div class="doc"><p class="muted">这种文件不能预览，请用「打开」查看。</p></div>`;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><title>${esc(title)}</title><style>${CSS}${extra}</style></head><body>${body}</body></html>`;
}

/** How many pages a deck preview has (for 「修改第 N 页」). */
export const previewPages = (data: PreviewData) => (data.kind === "pptx" ? data.slides.length : 0);
