"""Tokenly office renderer (spike, docs/07): one content spec → a designed PowerPoint and Word report.

The model decides WHAT to say (conclusion-style titles, numbers, charts, tables); this module decides
HOW it looks (theme, fonts, layout, native charts, page furniture), so every deck looks professional
and consistent whatever model wrote the content.

Spec (JSON):
{
  "title": "2026 年度销售分析", "subtitle": "…", "author": "…", "date": "2026-11-23",
  "theme": "navy" | "teal" | "graphite",          # optional
  "summary": ["…", "…"],                          # 3-5 key conclusions (exec summary)
  "blocks": [                                      # each block = one slide = one report section
    {"kind": "section", "title": "…", "subtitle": "…"},
    {"kind": "kpis", "title": "…", "kpis": [{"label": "…", "value": "687.2 万", "note": "…", "trend": "up|down|flat"}]},
    {"kind": "chart", "title": "<the conclusion>", "chart": {"type": "line|column|bar|stacked_column|pie|doughnut",
        "categories": [...], "series": [{"name": "…", "values": [...]}], "unit": "万元", "highlight": [i, ...]},
     "points": ["…"], "source": "…"},
    {"kind": "table", "title": "…", "columns": [...], "rows": [[...]], "highlight_rows": [i], "note": "…"},
    {"kind": "bullets", "title": "…", "points": ["…"]},
    {"kind": "compare", "title": "…", "left": {"heading": "…", "points": [...]}, "right": {...}},
    {"kind": "closing", "title": "下一步", "points": ["…"]}
  ]
}
"""
from __future__ import annotations

import io
import re

THEMES = {
    "navy": {"primary": "1F3A5F", "accent": "E07A2F", "dark": "1A1A1A", "muted": "6B7280", "light": "F3F5F8", "line": "D9DEE5",
             "series": ["1F3A5F", "E07A2F", "3E8DA8", "9AA5B1", "6A994E", "B5838D"], "good": "2E7D4F", "bad": "C0392B"},
    "teal": {"primary": "0F5E63", "accent": "D9534F", "dark": "1A1A1A", "muted": "6B7280", "light": "F1F6F6", "line": "D5E0E0",
             "series": ["0F5E63", "D9534F", "5FA8A0", "A0AEC0", "E0A458", "7D6B91"], "good": "2E7D4F", "bad": "C0392B"},
    "graphite": {"primary": "2D3142", "accent": "2E86DE", "dark": "1A1A1A", "muted": "6B7280", "light": "F4F4F6", "line": "DDDDE3",
                 "series": ["2D3142", "2E86DE", "8D99AE", "EF8354", "4F9D69", "BFC0C0"], "good": "2E7D4F", "bad": "C0392B"},
}
FONT = "微软雅黑"  # Windows (and Office on Mac) have it; WPS maps it too.
FONT_LATIN = "Microsoft YaHei"


def _num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _numfmt(values) -> str:
    """Excel/PowerPoint number format for a set of values: decimals only when they matter."""
    nums = [n for n in (_num(v) for v in values) if n is not None]
    if not nums or all(n == int(n) for n in nums) or max(abs(n) for n in nums) >= 1000:
        return "#,##0"
    return "#,##0.0"


ORDER = {
    # WordprocessingML is strict about child order; appending out of order makes Word "repair" the file.
    "tcPr": ["cnfStyle", "tcW", "gridSpan", "hMerge", "vMerge", "tcBorders", "shd", "noWrap", "tcMar", "textDirection", "tcFitText", "vAlign", "hideMark"],
    "tblPr": ["tblStyle", "tblpPr", "tblOverlap", "bidiVisual", "tblStyleRowBandSize", "tblStyleColBandSize", "tblW", "jc", "tblCellSpacing", "tblInd", "tblBorders", "shd", "tblLayout", "tblCellMar", "tblLook"],
    "pPr": ["pStyle", "keepNext", "keepLines", "pageBreakBefore", "framePr", "widowControl", "numPr", "suppressLineNumbers", "pBdr", "shd", "tabs", "suppressAutoHyphens", "kinsoku", "wordWrap", "overflowPunct", "topLinePunct", "autoSpaceDE", "autoSpaceDN", "bidi", "adjustRightInd", "snapToGrid", "spacing", "ind", "contextualSpacing", "mirrorIndents", "suppressOverlap", "jc", "textDirection", "textAlignment", "textboxTightWrap", "outlineLvl", "divId", "cnfStyle", "rPr", "sectPr", "pPrChange"],
}


def _put(parent, child):
    """Inserts a w: child into tcPr / tblPr / pPr at its schema position (replacing one of the same tag)."""
    local = lambda el: el.tag.split("}")[1]
    order = ORDER[local(parent)]
    name = local(child)
    for old in [c for c in parent if local(c) == name]:
        parent.remove(old)
    idx = order.index(name)
    for c in parent:
        if local(c) in order and order.index(local(c)) > idx:
            c.addprevious(child)
            return child
    parent.append(child)
    return child


def _columns(cols, rows):
    """Per column: (numeric?, formatter). A column is numeric when at least half of its filled cells are
    numbers (placeholders like 「未提供」 stay as text but align with the numbers); numbers in a column share
    the decimals the model wrote (98.6 and 137 → 98.6 and 137.0)."""
    out = []
    for j in range(len(cols)):
        cells = [r[j] for r in rows if j < len(r) and r[j] not in (None, "")]
        nums = [v for v in cells if _num(v) is not None and not isinstance(v, bool)]
        pct = [v for v in cells if isinstance(v, str) and re.fullmatch(r"[-+−]?[\d,]+(\.\d+)?\s*%", v.strip())]
        if pct and len(pct) * 2 >= len(cells):  # "51.9%" columns: right-aligned, text kept as written
            out.append((True, lambda v: "—" if v in (None, "") else str(v)))
            continue
        numeric = bool(cells) and len(nums) * 2 >= len(cells)
        dec = 0
        for v in nums:
            t = str(v)
            if "." in t and "e" not in t.lower():
                dec = max(dec, min(2, len(t.split(".")[1].rstrip() or "0")))
        fmt = (lambda d: (lambda v: (f"{_num(v):,.{d}f}" if _num(v) is not None else ("—" if v in (None, "") else str(v)))))(dec)
        out.append((numeric, fmt if numeric else (lambda v: "—" if v in (None, "") else str(v))))
    return out


def _fit_size(s: str, width_in: float, base: int, minimum: int = 20) -> int:
    """Largest font size (pt, up to base) at which s fits on one line of width_in inches."""
    em = sum(1.0 if ord(ch) > 0x2E80 else 0.58 for ch in str(s))
    return max(minimum, min(base, int(width_in * 72 / max(em, 1) * 0.95)))


def _fmt(v, unit=""):
    """1234567.8 → '1,234,567.8'; keeps strings as they are."""
    n = _num(v)
    if n is None:
        return str(v)
    if abs(n) >= 100 or n == int(n):
        s = f"{n:,.0f}" if abs(n) >= 1000 or n == int(n) else f"{n:,.1f}"
    else:
        s = f"{n:,.2f}".rstrip("0").rstrip(".")
    return s


# ═══════════════════════════════════ PowerPoint ═══════════════════════════════════
def render_pptx(spec: dict, path: str):
    from pptx import Presentation
    from pptx.chart.data import CategoryChartData
    from pptx.dml.color import RGBColor
    from pptx.enum.chart import XL_CHART_TYPE, XL_LABEL_POSITION, XL_LEGEND_POSITION
    from pptx.enum.shapes import MSO_SHAPE
    from pptx.enum.text import MSO_ANCHOR, PP_ALIGN
    from pptx.oxml.ns import qn
    from pptx.util import Emu, Inches, Pt

    T = THEMES.get(spec.get("theme") or "navy", THEMES["navy"])
    rgb = lambda h: RGBColor.from_string(h)
    prs = Presentation()
    prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)
    W, H = prs.slide_width, prs.slide_height
    blank = prs.slide_layouts[6]

    # Theme fonts: every text box and chart defaults to 微软雅黑 (Latin and East Asian).
    from pptx.opc.constants import RELATIONSHIP_TYPE as RT

    theme_part = prs.slide_master.part.part_related_by(RT.THEME)
    xml = theme_part.blob.decode("utf8")
    xml = re.sub(r'(<a:(?:major|minor)Font>\s*<a:latin typeface=")[^"]*(")', rf"\g<1>{FONT_LATIN}\g<2>", xml)
    xml = re.sub(r'(<a:(?:major|minor)Font>(?:(?!</a:(?:major|minor)Font>).)*?<a:ea typeface=")[^"]*(")', rf"\g<1>{FONT}\g<2>", xml, flags=re.S)
    theme_part._blob = xml.encode("utf8")

    def cfont(font, size=None, color=None, bold=None):
        """A chart font in 微软雅黑 for Latin and East Asian text."""
        font.name = FONT_LATIN
        rPr = font._rPr
        ea = rPr.find(qn("a:ea"))
        if ea is None:
            ea = rPr.makeelement(qn("a:ea"), {})
            rPr.find(qn("a:latin")).addnext(ea)
        ea.set("typeface", FONT)
        if size:
            font.size = Pt(size)
        if color:
            font.color.rgb = rgb(color)
        if bold is not None:
            font.bold = bold

    def text(slide, x, y, w, h, s, size=14, bold=False, color=None, align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.TOP, wrap=True):
        tb = slide.shapes.add_textbox(x, y, w, h)
        tf = tb.text_frame
        tf.word_wrap = wrap
        tf.vertical_anchor = anchor
        tf.margin_left = tf.margin_right = Emu(0)
        tf.margin_top = tf.margin_bottom = Emu(0)
        lines = s if isinstance(s, list) else [s]
        for i, line in enumerate(lines):
            p = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
            p.alignment = align
            r = p.add_run()
            r.text = str(line)
            r.font.size = Pt(size)
            r.font.bold = bold
            r.font.color.rgb = rgb(color or T["dark"])
        return tb

    def rect(slide, x, y, w, h, fill, shape=MSO_SHAPE.RECTANGLE, line=None):
        s = slide.shapes.add_shape(shape, x, y, w, h)
        s.fill.solid()
        s.fill.fore_color.rgb = rgb(fill)
        if line:
            s.line.color.rgb = rgb(line)
            s.line.width = Pt(0.75)
        else:
            s.line.fill.background()
        s.shadow.inherit = False
        return s

    def bullets(slide, x, y, w, h, points, size=16, color=None, gap=10):
        tb = slide.shapes.add_textbox(x, y, w, h)
        tf = tb.text_frame
        tf.word_wrap = True
        tf.margin_left = tf.margin_right = Emu(0)
        for i, pt in enumerate(points):
            p = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
            p.space_after = Pt(gap)
            p.line_spacing = 1.15
            m = p.add_run()
            m.text = "▍"
            m.font.size = Pt(size)
            m.font.color.rgb = rgb(T["accent"])
            r = p.add_run()
            r.text = " " + str(pt)
            r.font.size = Pt(size)
            r.font.color.rgb = rgb(color or T["dark"])
        return tb

    page = {"n": 0}

    def content_slide(title, source=None):
        page["n"] += 1
        s = prs.slides.add_slide(blank)
        rect(s, Inches(0.6), Inches(0.55), Inches(0.09), Inches(0.62), T["accent"])
        text(s, Inches(0.85), Inches(0.45), Inches(11.8), Inches(0.85), title, size=26, bold=True, anchor=MSO_ANCHOR.MIDDLE)
        rect(s, Inches(0.6), Inches(1.42), W - Inches(1.2), Emu(9525), T["line"])
        rect(s, 0, H - Inches(0.42), W, Inches(0.42), T["light"])
        # Models often write the label themselves ("来源：…"): one label only.
        src = re.sub(r"^\s*(资料)?来源[:：]\s*", "", str(source)) if source else ""
        text(s, Inches(0.6), H - Inches(0.36), Inches(9), Inches(0.3), (f"资料来源：{src}" if src else spec.get("title", "")), size=9, color=T["muted"], anchor=MSO_ANCHOR.MIDDLE)
        text(s, W - Inches(1.6), H - Inches(0.36), Inches(1.0), Inches(0.3), str(page["n"] + 1), size=9, color=T["muted"], align=PP_ALIGN.RIGHT, anchor=MSO_ANCHOR.MIDDLE)
        return s

    # ── Cover ──
    s = prs.slides.add_slide(blank)
    rect(s, 0, 0, W, H, T["primary"])
    rect(s, Inches(0.9), Inches(2.55), Inches(1.1), Inches(0.08), T["accent"])
    text(s, Inches(0.9), Inches(2.8), Inches(11), Inches(1.2), spec.get("title", ""), size=44, bold=True, color="FFFFFF")
    if spec.get("subtitle"):
        text(s, Inches(0.9), Inches(4.0), Inches(11), Inches(0.8), spec["subtitle"], size=20, color="D6DEE8")
    meta = " · ".join(x for x in [spec.get("author"), spec.get("date")] if x)
    if meta:
        text(s, Inches(0.9), H - Inches(1.1), Inches(11), Inches(0.4), meta, size=14, color="AFC0D3")

    # ── Executive summary ──
    if spec.get("summary"):
        s = content_slide("核心结论")
        for i, pt in enumerate(spec["summary"][:5]):
            y = Inches(1.85) + i * Inches(1.0)
            c = rect(s, Inches(0.85), y, Inches(0.62), Inches(0.62), T["primary"], MSO_SHAPE.OVAL)
            c.text_frame.text = str(i + 1)
            c.text_frame.paragraphs[0].alignment = PP_ALIGN.CENTER
            c.text_frame.paragraphs[0].runs[0].font.size = Pt(18)
            c.text_frame.paragraphs[0].runs[0].font.bold = True
            c.text_frame.paragraphs[0].runs[0].font.color.rgb = rgb("FFFFFF")
            text(s, Inches(1.75), y, Inches(10.8), Inches(0.62), pt, size=18, anchor=MSO_ANCHOR.MIDDLE)

    def add_chart(s, c, x, y, w, h):
        kind = {"line": XL_CHART_TYPE.LINE_MARKERS, "column": XL_CHART_TYPE.COLUMN_CLUSTERED, "bar": XL_CHART_TYPE.BAR_CLUSTERED,
                "stacked_column": XL_CHART_TYPE.COLUMN_STACKED, "pie": XL_CHART_TYPE.PIE, "doughnut": XL_CHART_TYPE.DOUGHNUT}.get(c.get("type", "column"), XL_CHART_TYPE.COLUMN_CLUSTERED)
        cd = CategoryChartData()
        cats = [str(v) for v in c["categories"]]
        series = c["series"]
        if c.get("type") == "bar":  # horizontal bars read top-down like a ranking
            cats = cats[::-1]
            series = [{**sr, "values": sr["values"][::-1]} for sr in series]
        cd.categories = cats
        for sr in series:
            cd.add_series(sr.get("name", ""), [_num(v) for v in sr["values"]])
        ch = s.shapes.add_chart(kind, x, y, w, h, cd).chart
        ch.has_title = False  # the slide title says it
        cfont(ch.font, 12, T["muted"])
        fmt = _numfmt([v for sr in series for v in sr["values"]])
        pie = c.get("type") in ("pie", "doughnut")
        ch.has_legend = pie or len(series) > 1
        if ch.has_legend:
            ch.legend.position = XL_LEGEND_POSITION.BOTTOM if not pie else XL_LEGEND_POSITION.RIGHT
            ch.legend.include_in_layout = False
            cfont(ch.legend.font, 12)
        hi = set(c.get("highlight") or [])
        if c.get("type") == "bar":
            hi = {len(cats) - 1 - i for i in hi}
        plot = ch.plots[0]
        if pie:
            plot.has_data_labels = True
            plot.data_labels.number_format = "0%"
            plot.data_labels.show_percentage = True
            plot.data_labels.show_value = False
            cfont(plot.data_labels.font, 12, "FFFFFF", True)
            for i, pt in enumerate(plot.series[0].points):
                pt.format.fill.solid()
                pt.format.fill.fore_color.rgb = rgb(T["series"][i % len(T["series"])])
            return ch
        va = ch.value_axis
        va.has_major_gridlines = True
        # Bars and columns start at zero: an axis from 60 makes small gaps look large.
        if kind != XL_CHART_TYPE.LINE_MARKERS and all((_num(v) or 0) >= 0 for sr in series for v in sr["values"]):
            va.minimum_scale = 0
        va.major_gridlines.format.line.color.rgb = rgb(T["line"])
        va.format.line.fill.background()
        cfont(va.tick_labels.font, 11, T["muted"])
        va.tick_labels.number_format = "#,##0"  # gridline values are round; labels carry the decimals
        va.tick_labels.number_format_is_linked = False
        if c.get("unit"):
            va.has_title = True
            va.axis_title.text_frame.text = c["unit"]
            cfont(va.axis_title.text_frame.paragraphs[0].runs[0].font, 11, T["muted"], False)
        ca = ch.category_axis
        cfont(ca.tick_labels.font, 12, T["muted"])
        # Labels at the bottom edge, not on the zero line (negative bars would cover them).
        from pptx.enum.chart import XL_TICK_LABEL_POSITION

        ca.tick_label_position = XL_TICK_LABEL_POSITION.LOW
        ca.format.line.color.rgb = rgb(T["line"])
        ca.has_major_gridlines = False
        if kind in (XL_CHART_TYPE.COLUMN_CLUSTERED, XL_CHART_TYPE.BAR_CLUSTERED, XL_CHART_TYPE.COLUMN_STACKED):
            plot.gap_width = 60 if len(cats) > 6 else 90
            if c.get("type") == "stacked_column":
                plot.overlap = 100
        for k, sr in enumerate(plot.series):
            color = T["series"][k % len(T["series"])]
            if kind == XL_CHART_TYPE.LINE_MARKERS:
                sr.format.line.color.rgb = rgb(color)
                sr.format.line.width = Pt(2.75)
                sr.smooth = False
                sr.marker.size = 7
                sr.marker.format.fill.solid()
                sr.marker.format.fill.fore_color.rgb = rgb(color)
                sr.marker.format.line.color.rgb = rgb("FFFFFF")
            else:
                sr.invert_if_negative = False  # otherwise negative bars are drawn hollow
                sr.format.fill.solid()
                # One series: everything muted except the highlighted bars, so the eye lands on the point.
                base = T["series"][0] if len(series) > 1 or not hi else "B8C2CE"
                sr.format.fill.fore_color.rgb = rgb(color if len(series) > 1 else base)
                if len(series) == 1:
                    for i in hi:
                        if 0 <= i < len(cats):
                            p = sr.points[i]
                            p.format.fill.solid()
                            p.format.fill.fore_color.rgb = rgb(T["accent"])
                            # A data point has its own invertIfNegative (default: hollow when negative).
                            dpt = sr._element.get_or_add_dPt_for_point(i)
                            if dpt.find(qn("c:invertIfNegative")) is None:
                                inv = dpt.makeelement(qn("c:invertIfNegative"), {"val": "0"})
                                dpt.find(qn("c:idx")).addnext(inv)
            if len(series) == 1 and kind != XL_CHART_TYPE.LINE_MARKERS and len(cats) <= 12:
                sr.data_labels.show_value = True
                sr.data_labels.number_format = fmt
                sr.data_labels.number_format_is_linked = False
                cfont(sr.data_labels.font, 11, T["dark"])
                sr.data_labels.position = XL_LABEL_POSITION.OUTSIDE_END
        if kind == XL_CHART_TYPE.LINE_MARKERS and len(series) == 1:
            for i in hi:
                if 0 <= i < len(cats):
                    p = plot.series[0].points[i]
                    p.marker.size = 11
                    p.marker.format.fill.solid()
                    p.marker.format.fill.fore_color.rgb = rgb(T["accent"])
                    p.data_label.has_text_frame = False
                    p.data_label.show_value = True
                    p.data_label.number_format = fmt
                    p.data_label.number_format_is_linked = False
                    p.data_label.position = XL_LABEL_POSITION.ABOVE
                    cfont(p.data_label.font, 12, T["accent"], True)
        return ch

    def table(s, cols, rows, x, y, w, hi=(), max_rows=12):
        rows = rows[:max_rows]
        shape = s.shapes.add_table(len(rows) + 1, len(cols), x, y, w, Inches(0.45) * (len(rows) + 1))
        tbl = shape.table
        # Plain style: we colour cells ourselves.
        tbl._tbl.tblPr.set("bandRow", "0")
        tbl._tbl.tblPr.set("firstRow", "0")
        spec_cols = _columns(cols, rows)
        numeric = [c[0] for c in spec_cols]
        def put(cell, s, bold, color, right):
            cell.text_frame.text = ""
            p = cell.text_frame.paragraphs[0]
            p.alignment = PP_ALIGN.RIGHT if right else PP_ALIGN.LEFT
            r = p.add_run()
            r.text = s
            r.font.size = Pt(13)
            r.font.bold = bold
            r.font.color.rgb = rgb(color)
            cell.vertical_anchor = MSO_ANCHOR.MIDDLE

        for j, c in enumerate(cols):
            cell = tbl.cell(0, j)
            cell.fill.solid()
            cell.fill.fore_color.rgb = rgb(T["primary"])
            put(cell, str(c), True, "FFFFFF", numeric[j])
        for i, r in enumerate(rows):
            for j in range(len(cols)):
                v = r[j] if j < len(r) else ""
                cell = tbl.cell(i + 1, j)
                cell.fill.solid()
                cell.fill.fore_color.rgb = rgb("FCE9DC" if i in hi else ("FFFFFF" if i % 2 == 0 else T["light"]))
                put(cell, spec_cols[j][1](v), i in hi, T["dark"], numeric[j])
        return shape

    for b in spec.get("blocks", []):
        k = b.get("kind")
        if k == "section":
            page["n"] += 1
            s = prs.slides.add_slide(blank)
            rect(s, 0, 0, Inches(4.6), H, T["primary"])
            text(s, Inches(0.8), Inches(2.9), Inches(3.4), Inches(1.4), f"{page['n'] + 1:02d}", size=60, bold=True, color="FFFFFF")
            text(s, Inches(5.4), Inches(2.9), Inches(7.2), Inches(1.0), b.get("title", ""), size=36, bold=True)
            if b.get("subtitle"):
                text(s, Inches(5.4), Inches(3.95), Inches(7.2), Inches(1.0), b["subtitle"], size=18, color=T["muted"])
        elif k == "kpis":
            s = content_slide(b.get("title", ""), b.get("source"))
            kp = b.get("kpis", [])[:4]
            n = max(1, len(kp))
            gap = Inches(0.35)
            cw = (W - Inches(1.2) - gap * (n - 1)) / n
            for i, kpi in enumerate(kp):
                x = Inches(0.6) + i * (cw + gap)
                rect(s, x, Inches(2.1), cw, Inches(3.3), T["light"])
                rect(s, x, Inches(2.1), cw, Inches(0.08), T["primary"])
                text(s, x + Inches(0.35), Inches(2.5), cw - Inches(0.7), Inches(0.5), kpi.get("label", ""), size=16, color=T["muted"])
                val = str(kpi.get("value", ""))
                text(s, x + Inches(0.35), Inches(3.05), cw - Inches(0.7), Inches(1.1), val, size=_fit_size(val, (cw - Inches(0.7)) / 914400, 40 if n <= 3 else 34), bold=True, color=T["primary"])
                if kpi.get("note"):
                    trend = kpi.get("trend")
                    arrow = {"up": "▲ ", "down": "▼ "}.get(trend, "")
                    col = {"up": T["good"], "down": T["bad"]}.get(trend, T["muted"])
                    text(s, x + Inches(0.35), Inches(4.35), cw - Inches(0.7), Inches(0.9), arrow + kpi["note"], size=14, color=col)
            if b.get("takeaway"):
                text(s, Inches(0.6), Inches(5.85), W - Inches(1.2), Inches(0.6), b["takeaway"], size=16, color=T["dark"])
        elif k == "chart":
            s = content_slide(b.get("title", ""), b.get("source"))
            pts = b.get("points") or []
            cw = Inches(8.1) if pts else W - Inches(1.2)
            add_chart(s, b["chart"], Inches(0.5), Inches(1.75), cw, Inches(5.05))
            if pts:
                ph = min(Inches(4.85), Inches(1.15) + sum(Inches(0.5) + Inches(0.32) * (len(str(p)) // 15) for p in pts))
                rect(s, Inches(8.95), Inches(1.85), Inches(3.8), ph, T["light"])
                text(s, Inches(9.25), Inches(2.05), Inches(3.3), Inches(0.45), b.get("points_title", "要点"), size=15, bold=True, color=T["primary"])
                bullets(s, Inches(9.25), Inches(2.6), Inches(3.3), Inches(4.0), pts, size=14, gap=12)
        elif k == "table":
            s = content_slide(b.get("title", ""), b.get("source"))
            table(s, b.get("columns", []), b.get("rows", []), Inches(0.6), Inches(1.8), W - Inches(1.2), set(b.get("highlight_rows") or []))
            if b.get("note"):
                text(s, Inches(0.6), H - Inches(1.05), W - Inches(1.2), Inches(0.5), b["note"], size=13, color=T["muted"])
        elif k in ("bullets", "closing"):
            s = content_slide(b.get("title", ""), b.get("source"))
            bullets(s, Inches(0.85), Inches(1.95), W - Inches(1.8), Inches(4.8), b.get("points", [])[:6], size=20, gap=16)
        elif k == "compare":
            s = content_slide(b.get("title", ""), b.get("source"))
            longest = max(len(b.get("left", {}).get("points", [])), len(b.get("right", {}).get("points", [])), 1)
            ph = min(Inches(4.9), Inches(1.35) + Inches(0.62) * longest)
            for i, side in enumerate([b.get("left", {}), b.get("right", {})]):
                x = Inches(0.6) + i * Inches(6.2)
                rect(s, x, Inches(1.85), Inches(5.9), ph, T["light"])
                rect(s, x, Inches(1.85), Inches(5.9), Inches(0.7), T["primary"] if i == 0 else T["accent"])
                text(s, x + Inches(0.3), Inches(1.85), Inches(5.3), Inches(0.7), side.get("heading", ""), size=18, bold=True, color="FFFFFF", anchor=MSO_ANCHOR.MIDDLE)
                bullets(s, x + Inches(0.3), Inches(2.8), Inches(5.3), Inches(3.8), side.get("points", []), size=16)
    prs.save(path)
    return path


# ═══════════════════════════════════ Word ═══════════════════════════════════
def _chart_png(c: dict, T: dict, font_path: str | None, width=7.0, height=3.0) -> bytes:
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from matplotlib import font_manager

    if font_path:
        font_manager.fontManager.addfont(font_path)
        name = font_manager.FontProperties(fname=font_path).get_name()
        plt.rcParams["font.sans-serif"] = [name, "DejaVu Sans"]
    plt.rcParams["axes.unicode_minus"] = False
    col = lambda h: "#" + h
    fig, ax = plt.subplots(figsize=(width, height), dpi=200)
    cats = [str(v) for v in c["categories"]]
    series = c["series"]
    hi = set(c.get("highlight") or [])
    kind = c.get("type", "column")
    dec = 1 if _numfmt([v for sr in series for v in sr["values"]]).endswith(".0") else 0
    lab = lambda v: f"{v:,.{dec}f}"
    if kind in ("pie", "doughnut"):
        vals = [_num(v) or 0 for v in series[0]["values"]]
        wedges, *_ = ax.pie(vals, labels=cats, colors=[col(T["series"][i % 6]) for i in range(len(vals))], autopct="%1.0f%%", startangle=90,
                            counterclock=False, wedgeprops={"width": 0.45 if kind == "doughnut" else 1, "edgecolor": "white"}, textprops={"fontsize": 9})
        ax.axis("equal")
    else:
        import numpy as np

        x = np.arange(len(cats))
        n = len(series)
        for k, sr in enumerate(series):
            vals = [_num(v) or 0 for v in sr["values"]]
            color = col(T["series"][k % 6])
            if kind == "line":
                ax.plot(x, vals, marker="o", lw=2.2, color=color, label=sr.get("name"), markersize=4.5)
                for i in hi:
                    if 0 <= i < len(vals) and n == 1:
                        ax.plot(x[i], vals[i], "o", color=col(T["accent"]), markersize=8, zorder=5)
                        ax.annotate(lab(vals[i]), (x[i], vals[i]), textcoords="offset points", xytext=(0, 8), ha="center", fontsize=9, color=col(T["accent"]), fontweight="bold")
            else:
                colors = [col(T["accent"]) if (n == 1 and i in hi) else (color if n > 1 or not hi else "#B8C2CE") for i in range(len(vals))]
                wbar = 0.7 / n
                if kind == "bar":
                    ax.barh(x[::-1] + k * wbar, vals, height=wbar, color=colors, label=sr.get("name"))
                else:
                    ax.bar(x + (k - (n - 1) / 2) * wbar, vals, width=wbar, color=colors, label=sr.get("name"))
                if n == 1:
                    for i, v in enumerate(vals):
                        if kind == "bar":
                            ax.text(v, x[::-1][i], " " + lab(v), va="center" if v >= 0 else "center", ha="left" if v >= 0 else "right", fontsize=8, color=col(T["dark"]))
                        else:
                            ax.text(x[i], v, lab(v), ha="center", va="bottom" if v >= 0 else "top", fontsize=8, color=col(T["dark"]))
        if kind == "bar":
            ax.set_yticks(x[::-1])
            ax.set_yticklabels(cats)
        else:
            ax.set_xticks(x)
            ax.set_xticklabels(cats)
            if any((_num(v) or 0) < 0 for sr in series for v in sr["values"]):
                ax.axhline(0, color="#" + T["muted"], lw=0.8)
        axis = ax.xaxis if kind == "bar" else ax.yaxis
        axis.set_major_formatter(matplotlib.ticker.FuncFormatter(lambda v, _: f"{v:,.0f}"))
        for side in ("top", "right"):
            ax.spines[side].set_visible(False)
        ax.spines["left"].set_color("#" + T["line"])
        ax.spines["bottom"].set_color("#" + T["line"])
        ax.grid(axis="x" if kind == "bar" else "y", color="#" + T["line"], lw=0.7)
        ax.set_axisbelow(True)
        ax.tick_params(colors="#" + T["muted"], labelsize=9)
        if c.get("unit"):
            (ax.set_xlabel if kind == "bar" else ax.set_ylabel)(c["unit"], color="#" + T["muted"], fontsize=9)
        if n > 1:
            ax.legend(frameon=False, fontsize=9, loc="upper center", bbox_to_anchor=(0.5, -0.12), ncol=n)
    fig.tight_layout()
    buf = io.BytesIO()
    fig.savefig(buf, format="png", facecolor="white")
    plt.close(fig)
    return buf.getvalue()


def render_docx(spec: dict, path: str, font_path: str | None = None):
    from docx import Document
    from docx.enum.section import WD_SECTION
    from docx.enum.table import WD_TABLE_ALIGNMENT
    from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_BREAK
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Cm, Pt, RGBColor

    T = THEMES.get(spec.get("theme") or "navy", THEMES["navy"])
    rgb = lambda h: RGBColor.from_string(h)
    doc = Document()
    sec = doc.sections[0]
    sec.page_height, sec.page_width = Cm(29.7), Cm(21.0)
    sec.left_margin = sec.right_margin = Cm(2.3)
    sec.top_margin, sec.bottom_margin = Cm(2.4), Cm(2.2)

    def set_font(style_or_run, size=None, bold=None, color=None):
        f = style_or_run.font
        f.name = FONT_LATIN
        rpr = (style_or_run.element if hasattr(style_or_run, "element") else style_or_run._element).get_or_add_rPr()
        rpr.get_or_add_rFonts().set(qn("w:eastAsia"), FONT)
        if size:
            f.size = Pt(size)
        if bold is not None:
            f.bold = bold
        if color:
            f.color.rgb = rgb(color)

    st = doc.styles
    set_font(st["Normal"], 10.5, color="262626")
    st["Normal"].paragraph_format.line_spacing = 1.45
    st["Normal"].paragraph_format.space_after = Pt(6)
    for name, size, color, before, after in [("Heading 1", 16, T["primary"], 18, 8), ("Heading 2", 13, T["dark"], 12, 6), ("Title", 28, T["primary"], 0, 6)]:
        set_font(st[name], size, True, color)
        st[name].paragraph_format.space_before = Pt(before)
        st[name].paragraph_format.space_after = Pt(after)
        st[name].paragraph_format.keep_with_next = True
    # Heading 1 gets a thin rule under it.
    pPr = st["Heading 1"].element.get_or_add_pPr()
    bdr = OxmlElement("w:pBdr")
    bottom = OxmlElement("w:bottom")
    for k, v in {"w:val": "single", "w:sz": "6", "w:space": "4", "w:color": T["line"]}.items():
        bottom.set(qn(k), v)
    bdr.append(bottom)
    _put(pPr, bdr)

    def shade(cell, hexcolor):
        tcPr = cell._tc.get_or_add_tcPr()
        sh = OxmlElement("w:shd")
        sh.set(qn("w:val"), "clear")
        sh.set(qn("w:color"), "auto")
        sh.set(qn("w:fill"), hexcolor)
        _put(tcPr, sh)

    def borders(table, color, inside=True):
        tblPr = table._tbl.tblPr
        b = OxmlElement("w:tblBorders")
        for edge in ("top", "left", "bottom", "right", "insideH", "insideV"):
            e = OxmlElement(f"w:{edge}")
            on = edge in ("top", "bottom") or (inside and edge == "insideH")
            e.set(qn("w:val"), "single" if on else "nil")
            e.set(qn("w:sz"), "4")
            e.set(qn("w:color"), color)
            b.append(e)
        _put(tblPr, b)

    def cell_text(cell, s, size=10, bold=False, color="262626", align=WD_ALIGN_PARAGRAPH.LEFT):
        cell.text = ""
        p = cell.paragraphs[0]
        p.alignment = align
        p.paragraph_format.space_after = Pt(0)
        p.paragraph_format.line_spacing = 1.2
        r = p.add_run(str(s))
        set_font(r, size, bold, color)
        return p

    def field(paragraph, instr):
        r = paragraph.add_run()
        for tag, attr in [("w:fldChar", "begin"), ("w:instrText", instr), ("w:fldChar", "end")]:
            el = OxmlElement(tag)
            if tag == "w:instrText":
                el.set(qn("xml:space"), "preserve")
                el.text = instr
            else:
                el.set(qn("w:fldCharType"), attr)
            r._r.append(el)

    # ── Cover ──
    for _ in range(6):
        doc.add_paragraph()
    band = doc.add_table(rows=1, cols=1)
    band.alignment = WD_TABLE_ALIGNMENT.LEFT
    c = band.cell(0, 0)
    shade(c, T["primary"])
    c.width = Cm(16.4)
    cell_text(c, spec.get("title", ""), 28, True, "FFFFFF")
    c.paragraphs[0].paragraph_format.space_before = Pt(28)
    c.paragraphs[0].paragraph_format.left_indent = Cm(0.8)
    if spec.get("subtitle"):
        p = c.add_paragraph()
        r = p.add_run(spec["subtitle"])
        set_font(r, 14, False, "D6DEE8")
        p.paragraph_format.space_after = Pt(28)
        p.paragraph_format.left_indent = Cm(0.8)
    else:
        c.paragraphs[0].paragraph_format.space_after = Pt(28)
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(18)
    r = p.add_run(" · ".join(x for x in [spec.get("author"), spec.get("date")] if x))
    set_font(r, 11, False, T["muted"])
    doc.add_paragraph().add_run().add_break(WD_BREAK.PAGE)

    # Header / footer on the body pages.
    sec.different_first_page_header_footer = True
    hp = sec.header.paragraphs[0]
    hr = hp.add_run(spec.get("title", ""))
    set_font(hr, 9, False, T["muted"])
    hp.alignment = WD_ALIGN_PARAGRAPH.RIGHT
    fp = sec.footer.paragraphs[0]
    fp.alignment = WD_ALIGN_PARAGRAPH.CENTER
    field(fp, "PAGE")
    for r in fp.runs:
        set_font(r, 9, False, T["muted"])

    fig_no = {"n": 0}
    tab_no = {"n": 0}

    def caption(label, s):
        p = doc.add_paragraph()
        p.alignment = WD_ALIGN_PARAGRAPH.CENTER
        r = p.add_run(f"{label}  {s}")
        set_font(r, 9, False, T["muted"])
        p.paragraph_format.space_after = Pt(12)

    def add_table(cols, rows, hi=()):
        tab_no["n"] += 1
        spec_cols = _columns(cols, rows)
        numeric = [c[0] for c in spec_cols]
        t = doc.add_table(rows=len(rows) + 1, cols=len(cols))
        t.alignment = WD_TABLE_ALIGNMENT.CENTER
        borders(t, T["line"])
        width = lambda v: sum(2 if ord(ch) > 0x2E80 else 1 for ch in str(v))
        need = [max([width(cols[j])] + [width(_fmt(r[j]) if j < len(r) else "") for r in rows]) + 2 for j in range(len(cols))]
        total = sum(need)
        for j in range(len(cols)):
            for cell in t.columns[j].cells:
                cell.width = Cm(16.4 * need[j] / total)
        for j, h in enumerate(cols):
            shade(t.cell(0, j), T["primary"])
            cell_text(t.cell(0, j), h, 10, True, "FFFFFF", WD_ALIGN_PARAGRAPH.RIGHT if numeric[j] else WD_ALIGN_PARAGRAPH.LEFT)
        for i, r in enumerate(rows):
            for j in range(len(cols)):
                v = r[j] if j < len(r) else ""
                cell = t.cell(i + 1, j)
                if i in hi:
                    shade(cell, "FCE9DC")
                elif i % 2:
                    shade(cell, T["light"])
                cell_text(cell, spec_cols[j][1](v), 10, i in hi, "262626", WD_ALIGN_PARAGRAPH.RIGHT if numeric[j] else WD_ALIGN_PARAGRAPH.LEFT)
        # Repeat the header row on every page.
        trPr = t.rows[0]._tr.get_or_add_trPr()
        h = OxmlElement("w:tblHeader")
        h.set(qn("w:val"), "true")
        trPr.append(h)
        return t

    def callout(s, color=None):
        t = doc.add_table(rows=1, cols=1)
        cell = t.cell(0, 0)
        shade(cell, T["light"])
        tcPr = cell._tc.get_or_add_tcPr()
        b = OxmlElement("w:tcBorders")
        left = OxmlElement("w:left")
        for k, v in {"w:val": "single", "w:sz": "24", "w:color": color or T["accent"]}.items():
            left.set(qn(k), v)
        b.append(left)
        _put(tcPr, b)
        cell_text(cell, s, 10.5, False, "262626")
        cell.paragraphs[0].paragraph_format.space_before = Pt(6)
        cell.paragraphs[0].paragraph_format.space_after = Pt(6)
        doc.add_paragraph().paragraph_format.space_after = Pt(2)

    def chapter(title):
        h = doc.add_heading(f"{sec_no}  {title}", 1)
        h.paragraph_format.page_break_before = sec_no > 1
        return h

    def bullet_list(points):
        for pt in points:
            p = doc.add_paragraph(style="List Bullet")
            r = p.add_run(str(pt))
            set_font(r, 10.5)
            p.paragraph_format.space_after = Pt(3)

    # ── Summary ──
    sec_no = 0
    if spec.get("summary"):
        sec_no += 1
        chapter("核心结论")
        for i, pt in enumerate(spec["summary"]):
            p = doc.add_paragraph()
            r = p.add_run(f"{i + 1}. ")
            set_font(r, 10.5, True, T["accent"])
            r = p.add_run(str(pt))
            set_font(r, 10.5)

    for b in spec.get("blocks", []):
        k = b.get("kind")
        if k in ("section", "closing"):
            sec_no += 1
            chapter(b.get("title", ""))
            if b.get("subtitle"):
                p = doc.add_paragraph(b["subtitle"])
                p.paragraph_format.keep_with_next = True
                for r in p.runs:
                    set_font(r, 10.5, False, T["muted"])
            if k == "closing":
                bullet_list(b.get("points", []))
            continue
        if k == "kpis":
            kp = b.get("kpis", [])[:4]
            if b.get("title"):
                doc.add_heading(b["title"], 2)
            t = doc.add_table(rows=1, cols=max(1, len(kp)))
            t.alignment = WD_TABLE_ALIGNMENT.CENTER
            for i, kpi in enumerate(kp):
                cell = t.cell(0, i)
                shade(cell, T["light"])
                cell_text(cell, kpi.get("label", ""), 9, False, T["muted"], WD_ALIGN_PARAGRAPH.CENTER).paragraph_format.space_before = Pt(8)
                p = cell.add_paragraph()
                p.alignment = WD_ALIGN_PARAGRAPH.CENTER
                r = p.add_run(str(kpi.get("value", "")))
                set_font(r, 18, True, T["primary"])
                if kpi.get("note"):
                    p = cell.add_paragraph()
                    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
                    arrow = {"up": "▲ ", "down": "▼ "}.get(kpi.get("trend"), "")
                    r = p.add_run(arrow + kpi["note"])
                    set_font(r, 9, False, {"up": T["good"], "down": T["bad"]}.get(kpi.get("trend"), T["muted"]))
                    p.paragraph_format.space_after = Pt(8)
            borders(t, "FFFFFF", inside=False)
            if b.get("takeaway"):
                doc.add_paragraph()
                callout(b["takeaway"])
            else:
                doc.add_paragraph()
            continue
        if b.get("title"):
            doc.add_heading(b["title"], 2)
        if k == "chart":
            fig_no["n"] += 1
            png = _chart_png(b["chart"], T, font_path)
            doc.add_picture(io.BytesIO(png), width=Cm(15.5))
            doc.paragraphs[-1].alignment = WD_ALIGN_PARAGRAPH.CENTER
            doc.paragraphs[-1].paragraph_format.keep_with_next = True
            caption(f"图 {fig_no['n']}", b.get("caption") or b.get("title", ""))
            if b.get("points"):
                bullet_list(b["points"])
            if b.get("source"):
                p = doc.add_paragraph()
                r = p.add_run(f"资料来源：{b['source']}")
                set_font(r, 8.5, False, T["muted"])
        elif k == "table":
            add_table(b.get("columns", []), b.get("rows", []), set(b.get("highlight_rows") or []))
            caption(f"表 {tab_no['n']}", b.get("caption") or b.get("title", ""))
            if b.get("note"):
                callout(b["note"], T["primary"])
        elif k == "bullets":
            bullet_list(b.get("points", []))
        elif k == "compare":
            t = doc.add_table(rows=2, cols=2)
            borders(t, T["line"])
            for i, side in enumerate([b.get("left", {}), b.get("right", {})]):
                shade(t.cell(0, i), T["primary"] if i == 0 else T["accent"])
                cell_text(t.cell(0, i), side.get("heading", ""), 10.5, True, "FFFFFF")
                cell = t.cell(1, i)
                cell_text(cell, "", 10)
                for j, pt in enumerate(side.get("points", [])):
                    p = cell.paragraphs[0] if j == 0 else cell.add_paragraph()
                    r = p.add_run("• " + str(pt))
                    set_font(r, 10)
            doc.add_paragraph()
        for para in b.get("paragraphs", []):
            doc.add_paragraph(str(para))
    doc.save(path)
    return path


def validate(spec: dict) -> list[str]:
    """Problems the model should fix before rendering (empty list = fine)."""
    out = []
    if not spec.get("title"):
        out.append("缺少 title")
    kinds = {"section", "kpis", "chart", "table", "bullets", "compare", "closing"}
    for i, b in enumerate(spec.get("blocks", [])):
        k = b.get("kind")
        where = f"blocks[{i}]（{k}）"
        if k not in kinds:
            out.append(f"{where}：kind 只能是 {sorted(kinds)}")
            continue
        if k != "section" and not b.get("title"):
            out.append(f"{where}：缺少 title（写成结论，例如「华东完成率最低，仅 56.9%」）")
        if k == "chart":
            c = b.get("chart") or {}
            n = len(c.get("categories") or [])
            if not n or not c.get("series"):
                out.append(f"{where}：chart 需要 categories 和 series")
            for sr in c.get("series") or []:
                if len(sr.get("values") or []) != n:
                    out.append(f"{where}：series「{sr.get('name')}」有 {len(sr.get('values') or [])} 个值，categories 有 {n} 个")
                if any(_num(v) is None for v in sr.get("values") or []):
                    out.append(f"{where}：series「{sr.get('name')}」里有不是数字的值")
            if c.get("type") not in (None, "line", "column", "bar", "stacked_column", "pie", "doughnut"):
                out.append(f"{where}：chart.type 不支持 {c.get('type')}")
        if k == "table":
            cols = len(b.get("columns") or [])
            for j, r in enumerate(b.get("rows") or []):
                if len(r) != cols:
                    out.append(f"{where}：第 {j + 1} 行有 {len(r)} 列，表头有 {cols} 列")
            if len(b.get("rows") or []) > 12:
                out.append(f"{where}：一页最多 12 行，请汇总或拆成两页")
        if k == "kpis" and not 1 <= len(b.get("kpis") or []) <= 4:
            out.append(f"{where}：kpis 要 1–4 个")
        if k in ("bullets", "closing") and len(b.get("points") or []) > 6:
            out.append(f"{where}：要点最多 6 条")
    return out
