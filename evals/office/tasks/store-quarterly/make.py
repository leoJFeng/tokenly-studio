"""Hand-made store report: two-row merged header (销售额 / 客流 × Q1-Q4), a 合计 row, opening dates
stored as Excel serial numbers (General format), a note row on top, and a hidden sheet with last
year's numbers that must not be added in."""
import random
import sys
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from common import task_dir, write_truth  # noqa: E402
from openpyxl import Workbook  # noqa: E402
from openpyxl.styles import Alignment, Font  # noqa: E402

random.seed(5)
here = task_dir(__file__)
(here / "files").mkdir(exist_ok=True)
stores = ["天河店", "越秀店", "海珠店", "番禺店", "白云店", "黄埔店", "南沙店", "花都店", "增城店", "从化店", "佛山店", "东莞店"]
opened = {s: date(random.randint(2012, 2024), random.randint(1, 12), random.randint(1, 28)) for s in stores}
serial = lambda d: (d - date(1899, 12, 30)).days

wb = Workbook()
ws = wb.active
ws.title = "2025年"
ws["A1"] = "2025 年各门店季度经营情况（单位：元 / 人次）    制表：运营部"
ws.merge_cells("A1:J1")
ws.append([])
ws.append(["门店", "开业日期", "销售额", None, None, None, "客流", None, None, None])
ws.append([None, None, "Q1", "Q2", "Q3", "Q4", "Q1", "Q2", "Q3", "Q4"])
for rng in ["A3:A4", "B3:B4", "C3:F3", "G3:J3"]:
    ws.merge_cells(rng)
for cell in ws[3] + ws[4]:
    cell.font = Font(bold=True)
    cell.alignment = Alignment(horizontal="center")
sales, traffic = {}, {}
for s in stores:
    base = random.randint(400_000, 1_200_000)
    sales[s] = [round(base * random.uniform(0.8, 1.25), -2) for _ in range(4)]
    traffic[s] = [int(v / random.uniform(85, 140)) for v in sales[s]]
    ws.append([s, serial(opened[s])] + sales[s] + traffic[s])
ws.append(["合计", None] + [sum(sales[s][q] for s in stores) for q in range(4)] + [sum(traffic[s][q] for s in stores) for q in range(4)])

old = wb.create_sheet("2024年（旧）")
old.append(["门店", "Q1", "Q2", "Q3", "Q4"])
for s in stores:
    old.append([s] + [round(v * 0.9, -2) for v in sales[s]])
old.sheet_state = "hidden"
wb.save(here / "files" / "门店季度报表.xlsx")

annual = {s: sum(sales[s]) for s in stores}
write_truth(__file__, {
    "sales_by_quarter": {f"Q{q + 1}": sum(sales[s][q] for s in stores) for q in range(4)},
    "total_sales": sum(annual.values()),
    "top_store": max(annual, key=annual.get),
    "opened_before_2020": sorted(s for s in stores if opened[s] < date(2020, 1, 1)),
    "avg_ticket_q4": round(sum(sales[s][3] for s in stores) / sum(traffic[s][3] for s in stores), 2),
})
print({s: opened[s].isoformat() for s in stores})
