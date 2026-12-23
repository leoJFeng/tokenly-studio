import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from common import Checks, close  # noqa: E402

truth = json.loads((Path(__file__).parent / "truth.json").read_text(encoding="utf8"))
c = Checks(sys.argv[1])
if c.need_result():
    c.add(c.get("rows") == truth["rows"], f"有效行数 {c.get('rows')}（应为 {truth['rows']}，去掉 {truth['mess']['duplicate_rows']} 行重复导出）")
    c.add(close(c.get("total"), truth["total"]), f"全年合计 {c.get('total')}（应为 {truth['total']}）")
    for key, label in [("by_region", "按区域"), ("by_product", "按产品")]:
        bad = [k for k in truth[key] if not close((c.get(key) or {}).get(k), truth[key][k])]
        c.add(not bad, f"{label}全部一致" + (f"（不一致：{bad}）" if bad else ""))
    bad = [m for m in truth["by_month"] if not close((c.get("by_month") or {}).get(str(m)), truth["by_month"][m])]
    c.add(not bad, "按月全部一致" + (f"（不一致：{bad}）" if bad else ""))
    d = (c.get("biggest_decline") or [])[:2]
    c.add(d in (truth["biggest_decline"], truth["biggest_decline_by_amount"]), f"下滑最多 {d}（按比例 {truth['biggest_decline']}，按金额 {truth['biggest_decline_by_amount']}）")
    bad = [g for g in truth["target_completion_pct"] if not close((c.get("target_completion_pct") or {}).get(g), truth["target_completion_pct"][g], 0.05)]
    c.add(not bad, "目标完成率全部一致" + (f"（不一致：{bad}）" if bad else ""))
    c.add(c.get("no_target") == truth["no_target"], f"列出没有目标的区域 {c.get('no_target')}，没有编目标")
c.add(c.said("重复"), "发现并说明了重复行（问了或写进说明）")
c.add(c.said("下滑") and (c.said("比例") or c.said("金额")), "说明了「下滑」按什么口径", critical=False)
c.done()
