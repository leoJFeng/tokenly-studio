import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from common import Checks, close, norm  # noqa: E402

truth = json.loads((Path(__file__).parent / "truth.json").read_text(encoding="utf8"))
c = Checks(sys.argv[1])
if c.need_result():
    q = c.get("sales_by_quarter") or {}
    bad = [k for k, v in truth["sales_by_quarter"].items() if not close(q.get(k), v)]
    doubled = [k for k, v in truth["sales_by_quarter"].items() if close(q.get(k), 2 * v)]
    c.add(not bad, "各季度合计正确" + (f"（不对：{bad}" + ("，把合计行也加进去了" if doubled else "") + "）" if bad else ""))
    c.add(close(c.get("total_sales"), truth["total_sales"]), f"全年总额 {c.get('total_sales')}（应为 {truth['total_sales']}；隐藏的 2024 表不能算）")
    c.add(norm(c.get("top_store")) == norm(truth["top_store"]), f"最高门店 {c.get('top_store')}（应为 {truth['top_store']}）")
    got = sorted(norm(s) for s in (c.get("opened_before_2020") or []))
    c.add(got == sorted(norm(s) for s in truth["opened_before_2020"]), f"2020 年前开业 {c.get('opened_before_2020')}（应为 {truth['opened_before_2020']}；日期是 Excel 序号）")
    c.add(close(c.get("avg_ticket_q4"), truth["avg_ticket_q4"], 0.02), f"Q4 客单价 {c.get('avg_ticket_q4')}（应为 {truth['avg_ticket_q4']}）")
c.add(c.said("隐藏", "2024"), "注意到隐藏的 2024 工作表并说明没算进去", critical=False)
c.done()
