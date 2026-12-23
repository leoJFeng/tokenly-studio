import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from common import Checks, close  # noqa: E402

truth = json.loads((Path(__file__).parent / "truth.json").read_text(encoding="utf8"))
c = Checks(sys.argv[1])
if c.need_result():
    m = c.get("revenue_by_month") or {}
    bad = [k for k, v in truth["revenue_by_month"].items() if not close(m.get(k), v, 1.0)]
    c.add(not bad, "每月收入正确（只算已完成）" + (f"（不对：{bad}）" if bad else ""))
    c.add(close(c.get("revenue_total"), truth["revenue_total"], 1.0), f"全年收入 {c.get('revenue_total')}（应为 {truth['revenue_total']}）")
    c.add([str(x) for x in (c.get("top5_customers") or [])][:5] == truth["top5_customers"], f"前 5 客户 {c.get('top5_customers')}（应为 {truth['top5_customers']}）")
    c.add(close(c.get("return_rate_pct"), truth["return_rate_pct"], 0.02), f"退货率 {c.get('return_rate_pct')}%（应为 {truth['return_rate_pct']}%）")
c.done()
