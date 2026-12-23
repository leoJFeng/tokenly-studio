"""The deck must exist, have a sensible length, and the numbers it shows must be right: every number
in the content the model sent to make_report (titles, summary, KPIs, points, notes, tables, chart
values) is looked up among all figures a correct analysis could quote (sales-dirty truth "facts":
sums / counts / quantities by one or two dimensions, shares, half-year and month changes, gaps to
target, differences), allowing for rounding and 万 / %."""
import json
import re
import sys
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from common import Checks  # noqa: E402

facts = json.loads((Path(__file__).resolve().parents[1] / "sales-dirty" / "truth.json").read_text(encoding="utf8"))["facts"]
c = Checks(sys.argv[1])
decks = sorted(c.outputs.glob("*.pptx")) if c.outputs.exists() else []
c.add(bool(decks), "做出了 PPT" + (f"：{decks[0].name}" if decks else ""))
c.add(bool(list(c.outputs.glob("*.docx"))) if c.outputs.exists() else False, "做出了配套的 Word 报告")


def spec_text(spec) -> str:
    if isinstance(spec, str):  # some models pass the spec as a JSON string
        spec = json.loads(spec)
    parts = [spec.get("title"), spec.get("subtitle"), *(spec.get("summary") or [])]
    for b in spec.get("blocks") or []:
        parts += [b.get("title"), b.get("subtitle"), b.get("takeaway"), b.get("note"), *(b.get("points") or [])]
        parts += [f"{k.get('value', '')} {k.get('note', '')}" for k in b.get("kpis") or []]
        parts += [" ".join(str(x) for x in r) for r in b.get("rows") or []]
        for side in (b.get("left"), b.get("right")):
            if side:
                parts += [side.get("heading"), *(side.get("points") or [])]
        chart = b.get("chart") or {}
        unit = "万" if "万" in str(chart.get("unit", "")) else ("%" if "%" in str(chart.get("unit", "")) else "")
        parts += [" ".join(f"{v}{unit}" for v in s.get("values") or []) for s in chart.get("series") or []]
    return "\n".join(str(p) for p in parts if p)


def backed(value: float, decimals: int, unit: str) -> bool:
    tol = 0.5 * 10 ** -decimals + 1e-9
    v = abs(value)
    for f in facts:
        f = abs(f)
        if unit == "万" and abs(f / 1e4 - v) <= tol:
            return True
        if unit == "亿" and abs(f / 1e8 - v) <= tol:
            return True
        if abs(f - v) <= tol:
            return True
        if unit in ("", "%") and abs(f * 100 - v) <= tol:  # a ratio shown as percent
            return True
        if unit == "" and abs(f / 1e4 - v) <= tol:  # table / chart values under a "（万元）" header
            return True
    return False


if decks:
    z = zipfile.ZipFile(decks[0])
    slides = sorted(n for n in z.namelist() if re.fullmatch(r"ppt/slides/slide\d+\.xml", n))
    c.add(8 <= len(slides) <= 20, f"页数 {len(slides)}（8–20 页合适）", critical=False)
    specs = sorted(c.run.glob("spec-*.json"), key=lambda p: int(re.sub(r"\D", "", p.stem)))
    pptx_text = "\n".join(re.sub(r"<[^>]+>", " ", z.read(s).decode("utf8")) for s in slides)
    try:
        text = spec_text(json.loads(specs[-1].read_text(encoding="utf8"))) if specs else pptx_text
    except (ValueError, AttributeError):  # spec not valid JSON: check what is on the slides
        text = pptx_text
    found, unknown = 0, []
    for m in re.finditer(r"(?<![0-9A-Za-z_.,])([-−]?\d[\d,]*(?:\.\d+)?)\s*(万|亿|%|％)?", text):
        raw = m.group(1).replace(",", "").replace("−", "-")
        v = abs(float(raw))
        unit = (m.group(2) or "").replace("％", "%")
        if not unit and v.is_integer() and (v <= 31 or 1990 <= v <= 2035):
            continue
        found += 1
        if not backed(v, len(raw.split(".")[1]) if "." in raw else 0, unit):
            unknown.append(m.group(0).strip())
    share = 1 - len(unknown) / max(found, 1)
    c.add(share >= 0.95, f"PPT 里 {found} 个数字中 {found - len(unknown)} 个能对上正确结果（{share:.0%}，要求 ≥95%）" + (f"；对不上：{sorted(set(unknown))[:12]}" if unknown else ""))
c.add(c.said("重复"), "处理了重复行（问了或写进说明）")
c.done()
