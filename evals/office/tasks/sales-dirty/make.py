"""Test data for the office spike (dev machine only, host Python with pandas + openpyxl).

files/销售流水2025.xlsx: one sheet per month (1月 … 12月), columns 日期 区域 产品 销售员 数量 单价 金额,
made messy the way real exports are:
  - 金额 sometimes text with thousands separators ("1,234.50"), sometimes empty (then 数量 × 单价)
  - 区域 with stray spaces ("华东 ")
  - exact duplicate rows (an export run twice), blank rows between blocks
  - a 合计 row at the bottom of each sheet
files/区域目标.xlsx: yearly target per region; 西北 has sales but no target (must be reported, not invented).
truth.json: the right answers, computed from the clean records before they were made messy.
"""
import json
import random
from datetime import date, timedelta
from pathlib import Path

from openpyxl import Workbook

random.seed(20251123)
out = Path(__file__).parent / "files"
out.mkdir(exist_ok=True)

REGIONS = ["华东", "华南", "华北", "西南", "西北"]
PRODUCTS = {"智能音箱": 299.0, "降噪耳机": 899.0, "运动手环": 199.0, "平板支架": 59.9, "无线充电器": 129.0, "蓝牙键盘": 249.0}
SELLERS = ["张伟", "王芳", "李娜", "刘洋", "陈静", "杨磊", "赵敏", "黄强"]
# Some products fade in the second half (so "biggest decline" has a clear answer).
FADE = {"平板支架": 0.35, "运动手环": 0.7}

clean = []  # the truth
wb = Workbook()
wb.remove(wb.active)
dups = blanks_amount = text_amount = 0
for m in range(1, 13):
    ws = wb.create_sheet(f"{m}月")
    ws.append(["日期", "区域", "产品", "销售员", "数量", "单价", "金额"])
    start = date(2025, m, 1)
    days = ((date(2025, m + 1, 1) if m < 12 else date(2026, 1, 1)) - start).days
    rows = []
    for _ in range(random.randint(70, 110)):
        p = random.choice(list(PRODUCTS))
        if m > 6 and p in FADE and random.random() > FADE[p]:
            continue
        r = {
            "日期": start + timedelta(days=random.randrange(days)),
            "区域": random.choice(REGIONS),
            "产品": p,
            "销售员": random.choice(SELLERS),
            "数量": random.randint(1, 40),
            "单价": PRODUCTS[p],
        }
        r["金额"] = round(r["数量"] * r["单价"], 2)
        rows.append(r)
    rows.sort(key=lambda r: r["日期"])
    clean += [{**r, "月": m} for r in rows]
    for i, r in enumerate(rows):
        region = r["区域"] + (" " if random.random() < 0.08 else "")
        amount = r["金额"]
        roll = random.random()
        if roll < 0.06:
            amount = f"{amount:,.2f}"  # text with separators
            text_amount += 1
        elif roll < 0.09:
            amount = None  # left empty in the export
            blanks_amount += 1
        line = [r["日期"], region, r["产品"], r["销售员"], r["数量"], r["单价"], amount]
        ws.append(line)
        if random.random() < 0.03:  # exported twice
            ws.append(line)
            dups += 1
        if i and i % 40 == 0:
            ws.append([])  # blank row between blocks
    ws.append(["合计", None, None, None, sum(r["数量"] for r in rows), None, round(sum(r["金额"] for r in rows), 2)])
    for c, w in zip("ABCDEFG", [12, 8, 12, 8, 6, 8, 12]):
        ws.column_dimensions[c].width = w
wb.save(out / "销售流水2025.xlsx")

targets = Workbook()
ws = targets.active
ws.title = "年度目标"
ws.append(["区域", "年度目标（元）"])
for reg, t in [("华东", 1_900_000), ("华南", 1_700_000), ("华北", 1_750_000), ("西南", 1_650_000)]:
    ws.append([reg, t])
targets.save(out / "区域目标.xlsx")

# ── Truth ──
def total(rows):
    return round(sum(r["金额"] for r in rows), 2)

by_region = {g: total([r for r in clean if r["区域"] == g]) for g in REGIONS}
by_product = {p: total([r for r in clean if r["产品"] == p]) for p in PRODUCTS}
h1 = {p: total([r for r in clean if r["产品"] == p and r["月"] <= 6]) for p in PRODUCTS}
h2 = {p: total([r for r in clean if r["产品"] == p and r["月"] > 6]) for p in PRODUCTS}
change = {p: round((h2[p] - h1[p]) / h1[p] * 100, 1) for p in PRODUCTS}
truth = {
    "rows": len(clean),
    "total": total(clean),
    "by_region": by_region,
    "by_product": by_product,
    "by_month": {m: total([r for r in clean if r["月"] == m]) for m in range(1, 13)},
    "h2_vs_h1_pct": change,
    "biggest_decline": sorted(change, key=change.get)[:2],
    "biggest_decline_by_amount": sorted(PRODUCTS, key=lambda p: h2[p] - h1[p])[:2],
    "target_completion_pct": {g: round(by_region[g] / t * 100, 1) for g, t in [("华东", 1_900_000), ("华南", 1_700_000), ("华北", 1_750_000), ("西南", 1_650_000)]},
    "no_target": ["西北"],
    "mess": {"duplicate_rows": dups, "amount_as_text": text_amount, "amount_empty": blanks_amount, "total_rows_per_sheet": 12},
}
(Path(__file__).parent / "truth.json").write_text(json.dumps(truth, ensure_ascii=False, indent=2), encoding="utf8")
print(json.dumps({k: truth[k] for k in ["rows", "total", "biggest_decline", "mess"]}, ensure_ascii=False))

# ── Every figure a correct analysis could quote (for the deck check in sales-deck) ──
from itertools import combinations  # noqa: E402

TARGETS = {"华东": 1_900_000, "华南": 1_700_000, "华北": 1_750_000, "西南": 1_650_000}
for r in clean:
    r["季度"] = (r["月"] - 1) // 3 + 1
    r["半年"] = 1 if r["月"] <= 6 else 2
dims = ["月", "季度", "半年", "区域", "产品", "销售员"]
facts = {len(clean), round(sum(r["金额"] for r in clean), 2), sum(r["数量"] for r in clean)}
facts |= {truth["mess"][k] for k in ("duplicate_rows", "amount_as_text", "amount_empty")} | {12}
# Rows at each cleaning stage: all, after blank rows, after total rows (before duplicates).
facts |= {len(clean) + dups, len(clean) + dups + 12, round(sum(r["金额"] for r in clean) + 0, 2)}


def groups(keys):
    out = {}
    for r in clean:
        k = tuple(r[d] for d in keys)
        g = out.setdefault(k, {"amt": 0.0, "n": 0, "qty": 0})
        g["amt"] += r["金额"]
        g["n"] += 1
        g["qty"] += r["数量"]
    return out


total_amt = sum(r["金额"] for r in clean)
for d in dims:
    g = groups([d])
    vals = {k[0]: v["amt"] for k, v in g.items()}
    for v in g.values():
        facts |= {round(v["amt"], 2), v["n"], v["qty"], round(v["amt"] / total_amt * 100, 2), round(v["amt"] / v["n"], 2)}
    for a_, b_ in combinations(vals.values(), 2):
        facts |= {round(abs(a_ - b_), 2), round((a_ / b_ - 1) * 100, 2), round((b_ / a_ - 1) * 100, 2)}
    facts |= {round(sum(vals.values()) / len(vals), 2)}
for d1, d2 in combinations(dims, 2):
    for k, v in groups([d1, d2]).items():
        facts |= {round(v["amt"], 2), v["n"], v["qty"]}
    # Half-year change of each value of the other dimension.
    if "半年" in (d1, d2):
        other = d2 if d1 == "半年" else d1
        g = groups([other, "半年"])
        for val in {k[0] for k in g}:
            h1_, h2_ = g.get((val, 1), {"amt": 0})["amt"], g.get((val, 2), {"amt": 0})["amt"]
            if h1_:
                facts |= {round(h2_ - h1_, 2), round((h2_ / h1_ - 1) * 100, 2)}
        for v in groups([other, "半年"]).values():
            facts |= {round(v["amt"] / total_amt * 100, 2)}
# Shares inside a region / product (product mix per region and so on).
for d1, d2 in [("区域", "产品"), ("产品", "区域"), ("区域", "季度"), ("产品", "季度")]:
    inner, outer = groups([d1, d2]), groups([d1])
    for (a_, _), v in inner.items():
        facts.add(round(v["amt"] / outer[(a_,)]["amt"] * 100, 2))
months = groups(["月"])
for m in range(2, 13):
    a_, b_ = months[(m - 1,)]["amt"], months[(m,)]["amt"]
    facts |= {round(b_ - a_, 2), round((b_ / a_ - 1) * 100, 2)}
reg = groups(["区域"])
t_sum = sum(TARGETS.values())
a_sum = sum(reg[(g,)]["amt"] for g in TARGETS)
facts |= {t_sum, round(a_sum, 2), round(t_sum - a_sum, 2), round(a_sum / t_sum * 100, 2)}
for g, t_ in TARGETS.items():
    a_ = reg[(g,)]["amt"]
    facts |= {t_, round(t_ - a_, 2), round(a_ / t_ * 100, 2), round((t_ - a_) / (t_sum - a_sum) * 100, 2), round(100 - a_ / t_ * 100, 2)}
truth["facts"] = sorted(float(x) for x in facts)
(Path(__file__).parent / "truth.json").write_text(json.dumps(truth, ensure_ascii=False, indent=2), encoding="utf8")
print(f"{len(truth['facts'])} facts")
