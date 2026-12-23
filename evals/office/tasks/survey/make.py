"""Customer survey export (CSV, UTF-8 with BOM, as most survey tools export).

Traps: multi-select column "功能A;功能B"; 推荐意愿 sometimes "9分"; city written "北京市" / "北京";
blank lines; a few respondents skipped 推荐意愿 (excluded from NPS, not counted as 0)."""
import csv
import random
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from common import task_dir, write_truth  # noqa: E402

random.seed(3)
here = task_dir(__file__)
(here / "files").mkdir(exist_ok=True)
cities = {"北京": ["北京", "北京市"], "上海": ["上海", "上海市"], "广州": ["广州"], "深圳": ["深圳", "深圳市"], "成都": ["成都"]}
features = ["智能写作", "表格分析", "会议纪要", "PPT生成", "联网搜索"]
ages = ["18-24", "25-34", "35-44", "45以上"]
rows, clean = [], []
for i in range(480):
    city = random.choice(list(cities))
    sat = random.choices([1, 2, 3, 4, 5], [4, 8, 20, 40, 28])[0] if city != "成都" else random.choices([1, 2, 3, 4, 5], [10, 20, 30, 25, 15])[0]
    rec = None if random.random() < 0.04 else min(10, max(0, round(random.gauss(7.6 if city != "成都" else 6.2, 2))))
    used = random.sample(features, random.randint(1, 3))
    clean.append({"city": city, "sat": sat, "rec": rec, "used": used})
    rec_txt = "" if rec is None else (f"{rec}分" if random.random() < 0.1 else str(rec))
    sugg = random.choice(["", "", "希望支持更多模板", "速度可以再快一点", "价格能便宜点吗", "", "导出的格式有时候乱"])
    rows.append([f"R{i + 1:04d}", random.choice(ages), random.choice(cities[city]), sat, rec_txt, ";".join(used), sugg])
    if i % 97 == 50:
        rows.append([])
with open(here / "files" / "用户调研问卷_2025Q4.csv", "w", newline="", encoding="utf-8-sig") as f:
    w = csv.writer(f)
    w.writerow(["答卷编号", "年龄段", "所在城市", "总体满意度(1-5)", "推荐意愿(0-10)", "常用功能(多选)", "建议"])
    w.writerows(rows)

recs = [r["rec"] for r in clean if r["rec"] is not None]
nps = round((sum(r >= 9 for r in recs) - sum(r <= 6 for r in recs)) / len(recs) * 100, 1)
by_city = {c: round(sum(r["sat"] for r in clean if r["city"] == c) / sum(1 for r in clean if r["city"] == c), 2) for c in cities}
usage = {f: round(sum(f in r["used"] for r in clean) / len(clean) * 100, 1) for f in features}
write_truth(__file__, {
    "responses": len(clean),
    "nps_respondents": len(recs),
    "nps": nps,
    "satisfaction_by_city": by_city,
    "lowest_city": min(by_city, key=by_city.get),
    "feature_usage_pct": usage,
    "top_feature": max(usage, key=usage.get),
})
print(f"{len(clean)} responses, NPS {nps}, by city {by_city}, usage {usage}")
