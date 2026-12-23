"""Tokenly office helpers that run inside the Python sandbox (docs/06 C8).

overview(root) – what the system tells the model about the user's files before it starts: every file,
every sheet (hidden ones too), header shape, encoding, files that cannot be read and why, and a data
quality check of each table (duplicates, numbers stored as text, total rows, blank rows, label
variants, dates after today). The model cannot skip this, which is the point: in the docs/07
experiment models read only the first sheet or never noticed duplicated rows.
"""
from __future__ import annotations

import codecs
import datetime as _dt
import io
import os
import re
import unicodedata
import zipfile

_HAN_GAP = re.compile(r"[一-鿿]\s+[一-鿿]")  # "魏 志强": a space inside a Chinese name
TOTAL_WORDS = ("合计", "总计", "小计", "汇总", "total", "subtotal")
MAX_CELL = 24


def _short(v) -> str:
    s = "" if v is None else str(v)
    s = s.replace("\n", " ")
    return s if len(s) <= MAX_CELL else s[: MAX_CELL - 1] + "…"


def _row(values) -> str:
    return " | ".join(_short(v) for v in values)


def _norm_label(s: str) -> str:
    s = unicodedata.normalize("NFKC", str(s))
    s = re.sub(r"\s+", "", s)
    return re.sub(r"(市|省|区|公司|有限公司)$", "", s)


def _numeric_text(v) -> bool:
    return isinstance(v, str) and bool(re.fullmatch(r"\s*[-+]?[¥$]?\s*\d[\d,]*(\.\d+)?\s*(元|分|%|万)?\s*", v)) and v.strip() != ""


def _encrypted(head: bytes) -> bool:
    return head.startswith(b"\xd0\xcf\x11\xe0")  # OLE container: an encrypted .xlsx/.docx (or an old .xls/.doc)


# ── Data quality of one table ───────────────────────────────────────────────
DATE_RE = re.compile(r"^\s*\d{4}[-/年.]\d{1,2}([-/月.]\d{1,2})?")


def _plain_number(v) -> bool:
    try:
        float(str(v).strip())
        return True
    except ValueError:
        return False


def findings(df, today: _dt.date | None = None, all_text: bool = False) -> list[dict]:
    """Data-quality findings: {"kind", "col", "n", "example"}. all_text: every cell is text (CSV), so
    only numbers that cannot be read as plain numbers ("9分", "1,856.90") count as a problem."""
    import warnings

    import pandas as pd

    today = today or _dt.date.today()
    out = []
    add = lambda kind, n, col=None, example=None: n and out.append({"kind": kind, "col": col, "n": int(n), "example": example})
    add("blank", df.isna().all(axis=1).sum())
    body = df.dropna(how="all")
    if len(body.columns):
        first = body.iloc[:, 0].astype(str).str.strip().str.lower()
        add("total", first.str.startswith(TOTAL_WORDS).sum())
    add("dup", body.duplicated(keep="first").sum())
    # Rows that are not data (totals) do not count for empty cells.
    data = body[~first.str.startswith(TOTAL_WORDS)] if len(body.columns) else body
    # Rows equal except for an id column (报销单号, 订单号…): a double claim, or two real ones.
    ids = [c for c in data.columns if data[c].notna().all() and data[c].is_unique and data[c].map(lambda v: isinstance(v, str)).all() and len(data) > 5]
    rest = [c for c in data.columns if c not in ids]
    if ids and len(rest) >= 2:
        near = data[data.duplicated(subset=rest, keep=False) & ~data.duplicated(keep=False)]
        if len(near):
            ex = near.iloc[0]
            add("neardup", len(near) // 2 or 1, "、".join(map(str, ids)), " ".join(_short(ex[c]) for c in rest[:4]))
    # The same name twice in a name column: matching by name alone will mix them up.
    for c in data.columns:
        if re.search(r"姓名|名字|人员|员工|报销人|经办人|联系人|客户名", str(c)):
            counts = data[c].dropna().astype(str).str.replace(r"\s", "", regex=True).value_counts()
            same = counts[counts > 1]
            # Only for rosters (mostly unique names), not for transaction lists where names repeat.
            if len(same) and counts.size > 0.8 * data[c].notna().sum():
                add("samename", int(same.sum()), c, "、".join(f"{k}（{v}）" for k, v in same.head(4).items()))
    for col in body.columns:
        s_ = body[col]
        d_ = data[col]
        empty = d_.isna() | d_.map(lambda v: isinstance(v, str) and not v.strip())
        free_text = bool(re.search(r"建议|备注|说明|意见|评论|反馈|描述|留言|附言|remark|note|comment", str(col), re.I)) or (d_.dropna().astype(str).str.len().mean() > 12 if d_.notna().any() else False)
        if 0 < empty.sum() < len(d_) * 0.5 and not free_text:  # comments / notes may well be empty
            add("missing", empty.sum(), col)
        spaced = d_.map(lambda v: bool(isinstance(v, str) and len(v.strip()) <= 12 and (v != v.strip() or "　" in v or (" " in v.strip() and _HAN_GAP.search(v)))))
        if spaced.sum():
            add("spaces", spaced.sum(), col, _short(repr(d_[spaced].iloc[0])))
        txt = s_.map(_numeric_text)
        if all_text:
            txt = txt & ~s_.map(_plain_number)
        nums = s_.map(lambda v: isinstance(v, (int, float)) and not isinstance(v, bool)).sum()
        if txt.sum() and (all_text or nums or txt.sum() > 2):
            add("textnum", txt.sum(), col, _short(s_[txt].iloc[0]))
        if s_.dtype == object:
            vals = s_.dropna().astype(str)
            if 1 < vals.nunique() <= 200 and not vals.map(_plain_number).all():
                groups = {}
                for v in vals.unique():
                    groups.setdefault(_norm_label(v), set()).add(v)
                variants = [sorted(g) for g in groups.values() if len(g) > 1]
                if variants:
                    add("variant", len(variants), col, "；".join("/".join(f"「{x}」" for x in g) for g in variants[:4]))
        looks_date = re.search(r"日期|时间|date|time", str(col), re.I) or s_.dropna().astype(str).str.match(DATE_RE).mean() > 0.6
        if looks_date and not pd.api.types.is_numeric_dtype(s_):
            with warnings.catch_warnings():
                warnings.simplefilter("ignore")
                d = pd.to_datetime(s_, errors="coerce")
            if d.notna().sum() > len(s_) * 0.5:
                add("future", (d.dt.date > today).sum(), col, str(today))
    return out


TEXT = {
    "blank": lambda f: f"空行 {f['n']} 行",
    "total": lambda f: f"合计 / 小计行 {f['n']} 行（第一列是「合计」之类，汇总时要去掉）",
    "dup": lambda f: f"完全相同的行 {f['n']} 行（可能是重复导出，也可能是真实的相同记录：会改变结果，需要问用户）",
    "textnum": lambda f: f"「{f['col']}」有 {f['n']} 个数字写成了文本（如 {f['example']}），要转成数字",
    "variant": lambda f: f"「{f['col']}」同一个值有不同写法：{f['example']}",
    "future": lambda f: f"「{f['col']}」有 {f['n']} 个日期在今天（{f['example']}）之后",
    "missing": lambda f: f"「{f['col']}」有 {f['n']} 个空值（能由其他列算出的要补上并说明，例如 金额 = 数量 × 单价；算不出的会改变结果，需要说明或问用户）",
    "neardup": lambda f: f"除编号（{f['col']}）外其他列都相同的有 {f['n']} 组（如 {f['example']}）：可能是重复报销 / 重复下单，也可能是两笔真实的，一对一匹配时要单独处理，会改变结果，需要说明或问用户",
    "samename": lambda f: f"「{f['col']}」有同名：{f['example']}；只按姓名匹配会混淆，要结合部门 / 工号等区分",
    "spaces": lambda f: f"「{f['col']}」有 {f['n']} 个值带多余空格（如 {f['example']}，含全角空格），比对和分组前要去掉",
}


def quality(df, today: _dt.date | None = None, all_text: bool = False) -> list[str]:
    return [TEXT[f["kind"]](f) for f in findings(df, today, all_text)]


def _merge(groups: list[list[dict]]) -> list[dict]:
    """Findings of several sheets with the same header, summed per kind and column."""
    acc = {}
    for fs_ in groups:
        for f in fs_:
            k = (f["kind"], f["col"])
            if k in acc:
                acc[k]["n"] += f["n"] if f["kind"] != "variant" else 0
            else:
                acc[k] = dict(f)
    return list(acc.values())


# ── Readers ─────────────────────────────────────────────────────────────────
def _csv(path) -> tuple[list[str], object]:
    import pandas as pd

    raw = open(path, "rb").read()
    for enc in ("utf-8-sig", "utf-8", "gb18030"):
        try:
            text = raw.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    else:
        return [f"  无法识别编码（试了 UTF-8 和 GBK）"], None
    label = "GBK / GB18030" if enc == "gb18030" else ("UTF-8（带 BOM）" if raw.startswith(codecs.BOM_UTF8) else "UTF-8")
    df = pd.read_csv(io.StringIO(text), dtype=object, skip_blank_lines=False, keep_default_na=True)
    lines = [f"  编码 {label}（读取时用 encoding=\"{enc}\"）；{len(df)} 行 × {len(df.columns)} 列",
             f"  列：{_row(df.columns)}"]
    for _, r in df.head(3).iterrows():
        lines.append(f"  样例：{_row(r.values)}")
    return lines, df


def _sheet(ws, big, today):
    """One sheet: (header tuple or None, description lines, findings)."""
    import pandas as pd

    state = getattr(ws, "sheet_state", "visible")
    tag = "" if state == "visible" else "【隐藏的工作表】"
    rows = list(ws.iter_rows(values_only=True, max_row=None if not big else 2000))
    filled = [i for i, r in enumerate(rows) if any(v not in (None, "") for v in r)]
    merged = [] if big else list(ws.merged_cells.ranges)
    lines = [f"  工作表「{ws.title}」{tag}：{ws.max_row} 行 × {ws.max_column} 列" + (f"，合并单元格 {len(merged)} 处" if merged else "")]
    if not filled:
        return None, lines + ["    （空）"], [], tag
    # Rows above the first mostly-filled row are titles; merged cells there usually mean a 2-row header.
    widths = [sum(v not in (None, "") for v in r) for r in rows]
    top = filled[0]
    while top < len(rows) - 1 and widths[top] <= max(1, ws.max_column // 3):
        top += 1
    if top > filled[0]:
        lines.append(f"    第 1–{top} 行像是标题 / 说明：{_row(rows[filled[0]])}")
    head_rows = [top]
    if any(m.min_row - 1 <= top + 1 and m.max_row - 1 >= top for m in merged) and top + 1 < len(rows):
        head_rows.append(top + 1)
        lines.append(f"    表头可能有 2 行（第 {top + 1}–{top + 2} 行，含合并单元格）：")
    for h in head_rows:
        lines.append(f"    表头 第 {h + 1} 行：{_row(rows[h])}")
    for r in rows[head_rows[-1] + 1 : head_rows[-1] + 4]:
        lines.append(f"    样例：{_row(r)}")
    data = rows[head_rows[-1] + 1 :]
    fs_ = []
    if data:
        width = max(len(r) for r in data)
        # Column names: a 2-row header becomes "销售额/Q1" (merged top cells carried to the right); unique.
        cols, top_name = [], None
        for i in range(width):
            parts = []
            for k, h in enumerate(head_rows):
                v = rows[h][i] if i < len(rows[h]) else None
                if k == 0 and len(head_rows) > 1:
                    top_name = v if v not in (None, "") else top_name
                    v = top_name
                if v not in (None, "") and str(v) not in parts:
                    parts.append(str(v))
            name = "/".join(parts) or f"列{i + 1}"
            while name in cols:
                name += "'"
            cols.append(name)
        df = pd.DataFrame([list(r) + [None] * (width - len(r)) for r in data], columns=cols)
        fs_ = findings(df, today)
        for c in cols:
            if re.search(r"日期|时间|date", c, re.I):
                n = pd.to_numeric(df[c], errors="coerce")
                if n.between(20000, 60000).mean() > 0.6:
                    fs_.append({"kind": "serial", "col": c, "n": int(n.between(20000, 60000).sum()), "example": _short(df[c].dropna().iloc[0])})
    header = tuple(rows[h] for h in head_rows)
    return header, lines, fs_, tag


TEXT["serial"] = lambda f: f"「{f['col']}」是 Excel 日期序号（如 {f['example']}），要换算成日期（从 1899-12-30 起的天数）"


def _xlsx(path, today=None) -> list[str]:
    from openpyxl import load_workbook

    big = os.path.getsize(path) > 15_000_000
    wb = load_workbook(path, read_only=big, data_only=True)
    sheets = [(ws.title, *_sheet(ws, big, today)) for ws in wb.worksheets]
    lines, i = [], 0
    while i < len(sheets):
        title, header, desc, fs_, tag = sheets[i]
        j = i + 1
        while j < len(sheets) and header is not None and sheets[j][1] == header and not sheets[j][4] and not tag:
            j += 1
        if j - i >= 3:  # several sheets with the same header (months, stores…): describe once, sum the findings
            names = [s_[0] for s_ in sheets[i:j]]
            rows_total = sum(int(re.search(r"：(\d+) 行", s_[2][0]).group(1)) for s_ in sheets[i:j])
            lines.append(f"  {j - i} 个工作表表头相同：{'、'.join(names[:12])}{'…' if len(names) > 12 else ''}（共约 {rows_total} 行，需要合并在一起算）")
            lines += desc[1:]
            fs_ = _merge([s_[3] for s_ in sheets[i:j]])
            lines += [f"    ⚠ {TEXT[f['kind']](f)}（{j - i} 个表合计）" for f in fs_]
        else:
            for t, h, d, f_, tg in sheets[i:j]:
                lines += d + [f"    ⚠ {TEXT[f['kind']](f)}" for f in f_]
        i = j
    return lines


def _xls(path) -> list[str]:
    import xlrd

    book = xlrd.open_workbook(path)
    lines = ["  老格式 .xls（用 pandas.read_excel(..., engine=\"xlrd\") 读取）"]
    for sh in book.sheets():
        tag = "" if sh.visibility == 0 else "【隐藏的工作表】"
        lines.append(f"  工作表「{sh.name}」{tag}：{sh.nrows} 行 × {sh.ncols} 列")
        for r in range(min(4, sh.nrows)):
            lines.append(f"    {'表头' if r == 0 else '样例'}：{_row(sh.row_values(r))}")
    return lines


def _docx(path) -> list[str]:
    from docx import Document

    d = Document(path)
    paras = [p.text.strip() for p in d.paragraphs if p.text.strip()]
    lines = [f"  Word：{len(paras)} 段，{len(d.tables)} 个表格，约 {sum(len(p) for p in paras)} 字"]
    for p in paras[:3]:
        lines.append(f"    {_short(p) if len(p) < 60 else p[:60] + '…'}")
    return lines


def _pdf(path) -> list[str]:
    from pypdf import PdfReader

    r = PdfReader(path)
    if r.is_encrypted:
        try:
            r.decrypt("")
        except Exception:  # noqa: BLE001
            return ["  ✗ 加密的 PDF，需要密码，无法读取"]
    texts = [(p.extract_text() or "") for p in r.pages]
    chars = sum(len(t.strip()) for t in texts)
    lines = [f"  PDF：{len(r.pages)} 页，可提取文字约 {chars} 字"]
    if chars < 30 * len(r.pages):
        lines.append("    ⚠ 几乎没有文字，是扫描件 / 图片：用 read_image 按页识别（可以指定页码）")
    first = next((t.strip() for t in texts if t.strip()), "")
    if first:
        lines.append(f"    开头：{first[:60].replace(chr(10), ' ')}…")
    return lines


def _pptx(path) -> list[str]:
    from pptx import Presentation

    p = Presentation(path)
    titles = [s.shapes.title.text for s in p.slides if s.shapes.title is not None and s.shapes.title.has_text_frame]
    return [f"  PPT：{len(p.slides)} 页"] + [f"    {_short(t)}" for t in titles[:5]]


_HAN = re.compile(r"[一-鿿]")


def _file_problem(e: Exception) -> bool:
    """The file itself is broken or locked (as opposed to a bug in this overview)."""
    if isinstance(e, (PermissionError, zipfile.BadZipFile, UnicodeDecodeError)) or (isinstance(e, ValueError) and _HAN.search(str(e))):
        return True
    return type(e).__name__ in ("InvalidFileException", "XLRDError", "PdfReadError", "PackageNotFoundError", "EmptyFileError")


def overview(root: str = "/work/in", today: _dt.date | None = None) -> str:
    """Plain-text overview of every file under root (for the model, in Chinese)."""
    out = [f"用户的文件（{root}，只读）："]
    unreadable = []
    for dirpath, _, files in sorted(os.walk(root)):
        for name in sorted(files):
            path = os.path.join(dirpath, name)
            rel = os.path.relpath(path, root).replace("\\", "/")
            size = os.path.getsize(path)
            out.append(f"\n■ {rel}（{size / 1024:.0f} KB）")
            ext = os.path.splitext(name)[1].lower()
            try:
                head = open(path, "rb").read(8)
                if ext in (".xlsx", ".xlsm", ".docx", ".pptx") and _encrypted(head):
                    raise PermissionError("加密文件（打开需要密码），无法读取")
                if ext in (".xlsx", ".xlsm", ".docx", ".pptx") and not zipfile.is_zipfile(path):
                    raise ValueError("文件已损坏（不是完整的 Office 文件，可能下载或复制没完成），无法读取")
                if ext in (".csv", ".tsv", ".txt") and ext != ".txt":
                    lines, df = _csv(path)
                    out += lines
                    if df is not None:
                        # Big tables: check a sample (duplicates on the full table are cheap, the rest is not).
                        sample = df if len(df) <= 50_000 else df.sample(50_000, random_state=0)
                        qs = quality(sample, today, all_text=True)
                        if len(df) > 50_000:
                            qs = [q for q in qs if not q.startswith("完全相同")]
                            dup = int(df.duplicated().sum())
                            qs += [TEXT["dup"]({"n": dup})] if dup else []
                            qs = [q + ("（按 5 万行抽样）" if not q.startswith("完全相同") else "") for q in qs]
                        out += [f"  ⚠ {q}" for q in qs]
                elif ext in (".xlsx", ".xlsm"):
                    out += _xlsx(path, today)
                elif ext == ".xls":
                    out += _xls(path)
                elif ext == ".docx":
                    out += _docx(path)
                elif ext == ".pdf":
                    out += _pdf(path)
                elif ext == ".pptx":
                    out += _pptx(path)
                elif ext in (".txt", ".md"):
                    text = open(path, "rb").read().decode("utf-8", errors="replace")
                    out.append(f"  文本：约 {len(text)} 字；开头：{text[:60].strip()}…")
                elif ext in (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tif", ".tiff"):
                    try:
                        from PIL import Image

                        w, h = Image.open(path).size
                        out.append(f"  图片：{w}×{h}；内容要用 read_image 看")
                    except Exception:  # noqa: BLE001
                        out.append("  图片；内容要用 read_image 看")
                else:
                    out.append("  （这种文件类型没有预读）")
            except Exception as e:  # noqa: BLE001
                # Only a broken / locked file counts as unreadable; a bug in this overview must not.
                if _file_problem(e):
                    out.append(f"  ✗ {e if _HAN.search(str(e)) else f'无法读取：{type(e).__name__} {str(e)[:120]}'}")
                    unreadable.append(rel)
                else:
                    out.append(f"  （预读失败：{type(e).__name__} {str(e)[:100]}。文件可能是好的，请自己读取检查）")
    if unreadable:
        out.append(f"\n读不了的文件：{'、'.join(unreadable)}。结果里要单独列出，并说明合计 / 结论不包含它们。")
    return "\n".join(out)


# ── Row ledger (docs/06 C8 #2) ──────────────────────────────────────────────
class Ledger:
    """Where every row went. Each cleaning step records how many rows it removed; table() checks that
    rows in = rows kept + rows removed, and raises if not (a step that lost rows without saying so).

        led = Ledger(df, "销售流水")
        df = led.step("去掉空行", df.dropna(how="all"))
        df = led.step("去掉合计行", df[df["日期"] != "合计"])
        df = led.step("去掉完全相同的重复行（用户确认是重复导出）", df.drop_duplicates())
        led.note("金额为空，用 数量×单价 补上", 30)      # changed, not removed
        print(led.table())                                 # goes into the 数据处理说明
    """

    def __init__(self, df, name: str = "数据"):
        self.name = name
        self.start = len(df)
        self.rows = len(df)
        self.steps: list[tuple[str, int, str]] = []

    def step(self, rule: str, df_after):
        removed = self.rows - len(df_after)
        if removed < 0:
            raise ValueError(f"「{rule}」之后行数变多了（{self.rows} → {len(df_after)}），台账只记删除；增加行请先说明原因")
        self.steps.append((rule, removed, "删除"))
        self.rows = len(df_after)
        return df_after

    def note(self, rule: str, n: int):
        """A rule that changed values without removing rows (filled, converted, normalised)."""
        self.steps.append((rule, int(n), "修改"))

    def table(self) -> str:
        removed = sum(n for _, n, kind in self.steps if kind == "删除")
        if self.start - removed != self.rows:
            raise AssertionError(f"台账对不上：读入 {self.start} 行，删除合计 {removed} 行，应剩 {self.start - removed} 行，实际 {self.rows} 行")
        lines = [f"【{self.name}】读入 {self.start} 行"]
        lines += [f"- {rule}：{'删除' if kind == '删除' else '涉及'} {n} 行" for rule, n, kind in self.steps]
        lines.append(f"= 保留 {self.rows} 行（{self.start} − {removed}，已核对）")
        return "\n".join(lines)

    def frame(self):
        """The ledger as a DataFrame, for the 数据处理说明 sheet of an Excel output."""
        import pandas as pd

        self.table()  # raises if the rows do not add up
        rows = [{"处理规则": "读入", "行数": self.start, "说明": ""}]
        rows += [{"处理规则": r, "行数": (-n if k == "删除" else n), "说明": "删除" if k == "删除" else "修改（不删行）"} for r, n, k in self.steps]
        rows.append({"处理规则": "保留", "行数": self.rows, "说明": "已核对：读入 − 删除 = 保留"})
        return pd.DataFrame(rows)


# ── Reconciliation (docs/06 C8 #3) ──────────────────────────────────────────
def reconcile(computed, reference, label: str = "", tol: float = 0.01) -> str:
    """Compares computed results with reference totals from the files (合计 / 小计 rows, a total the
    user gave). Both are {key: number} (dicts or pandas Series). Returns a report; mismatches and keys
    found on only one side are listed, never hidden.

        print(reconcile(df.groupby("月")["金额"].sum(), totals_by_month, "按月合计 vs 表内合计行"))
    """
    c = {str(k): float(v) for k, v in dict(computed).items()}
    r = {str(k): float(v) for k, v in dict(reference).items()}
    ok, bad = [], []
    for k in sorted(set(c) | set(r), key=lambda x: (len(x), x)):
        if k not in c:
            bad.append(f"- {k}：参照 {r[k]:,.2f}，计算结果里没有")
        elif k not in r:
            bad.append(f"- {k}：计算 {c[k]:,.2f}，参照里没有")
        elif abs(c[k] - r[k]) > tol:
            bad.append(f"- {k}：计算 {c[k]:,.2f}，参照 {r[k]:,.2f}，差 {c[k] - r[k]:+,.2f}")
        else:
            ok.append(k)
    head = f"【对账】{label}：{len(ok)} 项一致" + (f"，{len(bad)} 项不一致（必须解释原因）" if bad else "，全部一致")
    return "\n".join([head] + bad)
