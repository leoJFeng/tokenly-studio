"""Looking at files for the office assistant (Studio docs/18).

- image_pages(): pictures and scanned PDF pages as JPEG files for a model that can see them (read_image).
- preview(): an Excel / Word / PowerPoint deliverable as JSON the app shows in its preview and prints to PDF.
"""
from __future__ import annotations

import base64
import io
import json
import os
import re

IMAGE_EXT = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tif", ".tiff"}
LOOK_DIR = "/tmp/look"
MAX_SIDE = 2000  # pixels: enough to read small print on an invoice, small enough to send


def _jpeg(img) -> bytes:
    from PIL import Image

    if img.mode not in ("RGB", "L"):
        bg = Image.new("RGB", img.size, "white")
        bg.paste(img, mask=img.convert("RGBA").split()[-1])
        img = bg
    w, h = img.size
    if max(w, h) > MAX_SIDE:
        r = MAX_SIDE / max(w, h)
        img = img.resize((max(1, int(w * r)), max(1, int(h * r))))
    buf = io.BytesIO()
    img.convert("RGB").save(buf, format="JPEG", quality=88)
    return buf.getvalue()


def _pdf_page_image(page):
    """The biggest picture on a PDF page (a scanned page is one picture), or None."""
    from PIL import Image

    best = None
    for im in getattr(page, "images", []) or []:
        try:
            pic = im.image if getattr(im, "image", None) is not None else Image.open(io.BytesIO(im.data))
        except Exception:  # noqa: BLE001
            continue
        if best is None or pic.size[0] * pic.size[1] > best.size[0] * best.size[1]:
            best = pic
    return best


def image_pages(path: str, pages: list[int] | None = None, limit: int = 10) -> str:
    """Writes the pictures to look at into /tmp/look and returns JSON: [{"file", "label"}] or {"error"}."""
    from PIL import Image

    os.makedirs(LOOK_DIR, exist_ok=True)
    for f in os.listdir(LOOK_DIR):
        os.remove(os.path.join(LOOK_DIR, f))
    if not os.path.exists(path):
        return json.dumps({"error": f"找不到文件：{os.path.basename(path)}"}, ensure_ascii=False)
    ext = os.path.splitext(path)[1].lower()
    out = []
    if ext in IMAGE_EXT:
        img = Image.open(path)
        frames = getattr(img, "n_frames", 1)
        for i in range(min(frames, limit)):
            if frames > 1:
                img.seek(i)
            name = f"{LOOK_DIR}/{i + 1}.jpg"
            open(name, "wb").write(_jpeg(img.copy()))
            out.append({"file": name, "label": os.path.basename(path) + (f" 第 {i + 1} 帧" if frames > 1 else "")})
    elif ext == ".pdf":
        from pypdf import PdfReader

        r = PdfReader(path)
        if r.is_encrypted:
            try:
                r.decrypt("")
            except Exception:  # noqa: BLE001
                return json.dumps({"error": "加密的 PDF，需要密码"}, ensure_ascii=False)
        want = [p for p in (pages or range(1, len(r.pages) + 1)) if 1 <= p <= len(r.pages)][:limit]
        missing = []
        for p in want:
            pic = _pdf_page_image(r.pages[p - 1])
            if pic is None:
                missing.append(p)
                continue
            name = f"{LOOK_DIR}/p{p}.jpg"
            open(name, "wb").write(_jpeg(pic))
            out.append({"file": name, "label": f"{os.path.basename(path)} 第 {p} 页"})
        if not out:
            return json.dumps({"error": f"第 {'、'.join(map(str, missing))} 页没有图片（这几页的文字可以直接用 pypdf 读取）"}, ensure_ascii=False)
    else:
        return json.dumps({"error": "只能看图片（png、jpg 等）和扫描版 PDF"}, ensure_ascii=False)
    return json.dumps(out, ensure_ascii=False)


# ── Preview ──────────────────────────────────────────────────────────


def _cell(v) -> str:
    if v is None:
        return ""
    if isinstance(v, float):
        return f"{v:,.2f}".rstrip("0").rstrip(".") if abs(v) < 1e15 else str(v)
    if isinstance(v, int) and not isinstance(v, bool):
        return f"{v:,}"
    if hasattr(v, "strftime"):
        return v.strftime("%Y-%m-%d") if not getattr(v, "hour", 0) else v.strftime("%Y-%m-%d %H:%M")
    return str(v)


def _fmt(v, fmt: str) -> str:
    """A number as Excel's cell format shows it (percent, fixed decimals, thousands); else _cell()."""
    if isinstance(v, (int, float)) and not isinstance(v, bool) and fmt and fmt != "General":
        f = fmt.split(";")[0]
        m = re.match(r"[0#]+", f.split(".", 1)[1]) if "." in f else None
        dec = min(len(m.group()) if m else 0, 6)
        if "%" in f:
            return f"{v * 100:.{dec}f}%"
        if "0" in f:
            return f"{v:,.{dec}f}" if "," in f else f"{v:.{dec}f}"
    return _cell(v)


# ── Formulas without a cached value ─────────────────────────────────
# Files written by openpyxl / xlsxwriter carry formulas but no results until Excel opens them. For the preview and
# the PDF the common functions are worked out here; anything else keeps showing the formula.

_TOKEN = re.compile(
    r'\s*(?:(?P<str>"(?:[^"]|"")*")'
    r"|(?P<ref>(?:(?:'(?:[^']|'')+'|[A-Za-z_\u4e00-\u9fff][\w.\u4e00-\u9fff]*)!)?\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?)"
    r"|(?P<num>\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)"
    r"|(?P<fn>[A-Z][A-Z0-9.]*)\("
    r"|(?P<bool>TRUE|FALSE)\b"
    r"|(?P<op><>|<=|>=|[-+*/^&=<>%(),])"
    r")"
)


class _Unsupported(Exception):
    pass


def _flat(args):
    for a in args:
        if isinstance(a, list):
            yield from a
        else:
            yield a


def _nums(args):
    return [v for v in _flat(args) if isinstance(v, (int, float)) and not isinstance(v, bool)]


def _num(v):
    if v is None or v == "":
        return 0
    if isinstance(v, bool):
        return int(v)
    if isinstance(v, (int, float)):
        return v
    try:
        return float(str(v).replace(",", ""))
    except ValueError:
        raise _Unsupported("text in arithmetic")


def _crit(v, c):
    c = "" if c is None else c
    if isinstance(c, str):
        m = re.match(r"^(<>|<=|>=|=|<|>)?(.*)$", c, re.S)
        op, rhs = m.group(1) or "=", m.group(2)
        try:
            rhs_v = float(rhs)
        except ValueError:
            rhs_v = rhs
    else:
        op, rhs_v = "=", c
    if isinstance(rhs_v, float) and isinstance(v, (int, float)) and not isinstance(v, bool):
        a, b = v, rhs_v
    else:
        a, b = ("" if v is None else str(v)).strip().lower(), str(rhs_v).strip().lower()
        if op not in ("=", "<>"):
            return False
    return {"=": a == b, "<>": a != b, "<": a < b, ">": a > b, "<=": a <= b, ">=": a >= b}[op]


def _ifs(sum_range, pairs):
    out = []
    for i in range(len(pairs[0][0])):
        if all(i < len(rng) and _crit(rng[i], c) for rng, c in pairs):
            out.append(sum_range[i] if sum_range is not None else 1)
    return out


def _round(x, n=0):
    from decimal import ROUND_HALF_UP, Decimal

    return float(Decimal(str(_num(x))).quantize(Decimal(1).scaleb(-int(n)), rounding=ROUND_HALF_UP))


_FUNCS = {
    "SUM": lambda *a: sum(_nums(a)),
    "AVERAGE": lambda *a: (sum(_nums(a)) / len(_nums(a))) if _nums(a) else 0,
    "MIN": lambda *a: min(_nums(a), default=0),
    "MAX": lambda *a: max(_nums(a), default=0),
    "COUNT": lambda *a: len(_nums(a)),
    "COUNTA": lambda *a: sum(1 for v in _flat(a) if v not in (None, "")),
    "ROUND": _round,
    "ABS": lambda x: abs(_num(x)),
    "IF": lambda c, a=True, b=False: a if c else b,
    "IFERROR": lambda a, b: a,
    "AND": lambda *a: all(_flat(a)),
    "OR": lambda *a: any(_flat(a)),
    "SUMIF": lambda rng, c, s=None: sum(_nums(_ifs(s if s is not None else rng, [(rng, c)]))),
    "COUNTIF": lambda rng, c: len(_ifs(None, [(rng, c)])),
    "SUMIFS": lambda s, *a: sum(_nums(_ifs(s, list(zip(a[::2], a[1::2]))))),
    "COUNTIFS": lambda *a: len(_ifs(None, list(zip(a[::2], a[1::2])))),
    "AVERAGEIF": lambda rng, c, s=None: (lambda v: sum(v) / len(v) if v else 0)(_nums(_ifs(s if s is not None else rng, [(rng, c)]))),
}


class _Calc:
    """Works out formula cells of one workbook (values from the formulas workbook, memoised, no cycles)."""

    def __init__(self, wb):
        self.wb = wb
        self.memo = {}
        self.busy = set()

    def cell(self, sheet, ref):
        from openpyxl.utils import coordinate_to_tuple

        key = (sheet, ref)
        if key in self.memo:
            return self.memo[key]
        if key in self.busy:
            raise _Unsupported("cycle")
        r, c = coordinate_to_tuple(ref)
        v = self.wb[sheet].cell(row=r, column=c).value
        if isinstance(v, str) and v.startswith("="):
            self.busy.add(key)
            try:
                v = self.formula(sheet, v)
            finally:
                self.busy.discard(key)
        self.memo[key] = v
        return v

    def rng(self, sheet, a, b):
        from openpyxl.utils import coordinate_to_tuple, get_column_letter

        (r1, c1), (r2, c2) = coordinate_to_tuple(a), coordinate_to_tuple(b)
        r2 = min(r2, self.wb[sheet].max_row or r2)
        return [self.cell(sheet, f"{get_column_letter(c)}{r}") for r in range(r1, r2 + 1) for c in range(c1, c2 + 1)]

    def formula(self, sheet, f):
        toks, pos, body = [], 0, f[1:].strip()
        while pos < len(body):
            m = _TOKEN.match(body, pos)
            if not m or m.end() == pos:
                raise _Unsupported(body[pos:pos + 10])
            pos = m.end()
            toks.append((m.lastgroup, m.group(m.lastgroup)))
        env = {"_R": lambda sh, ref: (lambda v: 0 if v is None else v)(self.cell(sh, ref)), "_G": self.rng, "_N": _num, "_C": lambda *a: "".join(_text(x) for x in a)}
        env.update({"_F_" + k.replace(".", "_"): v for k, v in _FUNCS.items()})
        expr = self._py(toks, sheet)
        return eval(expr, {"__builtins__": {}}, env)  # noqa: S307 – only the names above, inside the sandbox

    def _py(self, toks, sheet):
        """Tokens → a Python expression. & joins text at the lowest precedence, as in Excel."""
        parts, depth, cur = [], 0, []
        for t in toks:
            if t[1] in ("(",) or t[0] == "fn":
                depth += 1
            elif t[1] == ")":
                depth -= 1
            if t == ("op", "&") and depth == 0:
                parts.append(cur)
                cur = []
            else:
                cur.append(t)
        parts.append(cur)
        if len(parts) > 1:
            return "_C(" + ", ".join(self._py(p, sheet) for p in parts) + ")"
        out = []
        for kind, v in toks:
            if kind == "str":
                out.append(repr(v[1:-1].replace('""', '"')))
            elif kind == "num":
                out.append(v)
            elif kind == "bool":
                out.append("True" if v == "TRUE" else "False")
            elif kind == "fn":
                if v not in _FUNCS:
                    raise _Unsupported(v)
                out.append("_F_" + v.replace(".", "_") + "(")
            elif kind == "ref":
                sh, ref = sheet, v
                if "!" in v:
                    sh, ref = v.rsplit("!", 1)
                    sh = sh[1:-1].replace("''", "'") if sh.startswith("'") else sh
                ref = ref.replace("$", "")
                if ":" in ref:
                    a, b = ref.split(":")
                    out.append(f"_G({sh!r}, {a!r}, {b!r})")
                else:
                    out.append(f"_R({sh!r}, {ref!r})")
            elif v == "&":
                raise _Unsupported("& inside a function")
            else:
                out.append({"=": "==", "<>": "!=", "^": "**", "%": "/100"}.get(v, v))
        # A single empty cell counts as 0 (as in Excel arithmetic); ranges keep their blanks for COUNTA and the like.
        return " ".join(out)


def _text(v):
    if v is None:
        return ""
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v)


def _xlsx(path, max_rows=200, max_cols=30):
    from openpyxl import load_workbook

    wb = load_workbook(path, data_only=True)
    wbf = None
    calc = None
    sheets = []
    for ws in wb.worksheets:
        rows, formulas = [], 0
        cells = list(ws.iter_rows(max_row=min(ws.max_row or 1, max_rows), max_col=min(ws.max_column or 1, max_cols)))
        for r in cells:
            rows.append([_fmt(c.value, c.number_format) for c in r])
        # Cells saved as formulas without a cached value (made by openpyxl / xlsxwriter, never opened in Excel)
        # read back empty: work them out, or show the formula so the preview is not blank.
        if any(not c for r in rows for c in r):
            if wbf is None:
                wbf = load_workbook(path)
                calc = _Calc(wbf)
            fws = wbf[ws.title]
            for i, r in enumerate(cells):
                for j, c in enumerate(r):
                    v = fws.cell(row=c.row, column=c.column).value
                    if isinstance(v, str) and v.startswith("=") and not rows[i][j]:
                        try:
                            got = calc.cell(ws.title, c.coordinate)
                            rows[i][j] = _fmt(got, c.number_format) if not isinstance(got, (list, type(None))) else ""
                        except Exception:  # noqa: BLE001 – anything unsupported: show the formula
                            rows[i][j] = v
                            formulas += 1
        while rows and not any(rows[-1]):
            rows.pop()
        width = max((max((i + 1 for i, c in enumerate(r) if c), default=0) for r in rows), default=0)
        rows = [r[:width] for r in rows]
        sheets.append({"name": ws.title, "rows": rows, "total_rows": ws.max_row or len(rows), "total_cols": ws.max_column or width, "formulas": formulas})
    return {"kind": "xlsx", "sheets": sheets}


def _docx(path):
    from docx import Document
    from docx.oxml.ns import qn

    doc = Document(path)
    blocks = []
    body = doc.element.body
    tables = {t._tbl: t for t in doc.tables}
    paras = {p._p: p for p in doc.paragraphs}
    for el in body.iterchildren():
        if el in paras:
            p = paras[el]
            for blip in el.iter(qn("a:blip")):
                rid = blip.get(qn("r:embed"))
                part = doc.part.related_parts.get(rid)
                if part is not None and getattr(part, "content_type", "").startswith("image/"):
                    blocks.append({"t": "img", "mime": part.content_type, "data": base64.b64encode(part.blob).decode()})
            text = p.text.strip()
            if not text:
                continue
            style = (p.style.name or "").lower() if p.style is not None else ""
            if style.startswith("title"):
                blocks.append({"t": "h1", "text": text})
            elif style.startswith("heading"):
                level = "".join(ch for ch in style if ch.isdigit()) or "1"
                blocks.append({"t": "h" + str(min(int(level) + 1, 4)), "text": text})
            elif "list" in style:
                blocks.append({"t": "li", "text": text})
            else:
                blocks.append({"t": "p", "text": text})
        elif el in tables:
            t = tables[el]
            rows = []
            for r in t.rows[:60]:
                rows.append([c.text.strip() for c in r.cells][:12])
            blocks.append({"t": "table", "rows": rows})
    return {"kind": "docx", "blocks": blocks}


def _pptx_text(path):
    from pptx import Presentation

    prs = Presentation(path)
    slides = []
    for s in prs.slides:
        texts, table = [], None
        for sh in s.shapes:
            if sh.has_text_frame and sh.text_frame.text.strip():
                texts.append(sh.text_frame.text.strip())
            if getattr(sh, "has_table", False) and sh.has_table:
                table = [[c.text for c in r.cells] for r in sh.table.rows][:12]
        slides.append({"kind": "text", "texts": texts[:12], "table": table})
    return {"kind": "pptx", "slides": slides}


def _spec_deck(spec: dict, font_path: str | None):
    """A make_report deck from its spec, slide by slide in the order render_pptx makes them; charts as PNG."""
    import office_render as R

    T = R.THEMES.get(spec.get("theme") or "navy", R.THEMES["navy"])
    slides = [{"kind": "cover", "theme": T, "title": spec.get("title", ""), "subtitle": spec.get("subtitle", ""), "meta": " · ".join(x for x in [spec.get("author"), spec.get("date")] if x)}]
    if spec.get("summary"):
        slides.append({"kind": "summary", "title": "核心结论", "points": list(spec["summary"])[:5]})
    for b in spec.get("blocks", []):
        s = dict(b)
        if b.get("kind") == "chart" and b.get("chart"):
            try:
                s["png"] = base64.b64encode(R._chart_png(b["chart"], T, font_path, width=8.0, height=3.6)).decode()
            except Exception as e:  # noqa: BLE001
                s["chart_error"] = str(e)[:200]
        slides.append(s)
    return {"kind": "pptx", "spec": True, "title": spec.get("title", ""), "slides": slides}


def preview(path: str, spec_path: str | None = None, font_path: str | None = None) -> str:
    """JSON for the app's preview of one deliverable."""
    ext = os.path.splitext(path)[1].lower()
    try:
        if ext == ".pptx" and spec_path and os.path.exists(spec_path):
            data = _spec_deck(json.load(open(spec_path, encoding="utf8")), font_path)
        elif ext in (".xlsx", ".xlsm"):
            data = _xlsx(path)
        elif ext == ".docx":
            data = _docx(path)
        elif ext == ".pptx":
            data = _pptx_text(path)
        elif ext in (".csv", ".txt", ".md"):
            text = open(path, "rb").read()[:200_000].decode("utf-8", errors="replace")
            data = {"kind": "text", "text": text}
        else:
            data = {"kind": "none"}
    except Exception as e:  # noqa: BLE001
        data = {"kind": "error", "error": f"{type(e).__name__}: {str(e)[:300]}"}
    return json.dumps(data, ensure_ascii=False)
