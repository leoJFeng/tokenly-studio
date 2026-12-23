import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from common import Checks, close, field, keyed, norm, norm_date  # noqa: E402

truth = json.loads((Path(__file__).parent / "truth.json").read_text(encoding="utf8"))["contracts"]
c = Checks(sys.argv[1])
if c.need_result():
    got = keyed(c.get("contracts"), "合同编号")
    missing = [t["合同编号"] for t in truth if norm(t["合同编号"]) not in got]
    c.add(not missing, f"14 份合同都读到了" + (f"（漏了：{missing}）" if missing else "，含 4 份 PDF"))
    wrong = {"甲方": [], "金额": [], "签订日期": []}
    invented, wrong_end = [], []
    for t in truth:
        r = got.get(norm(t["合同编号"]))
        if not r:
            continue
        if norm(field(r, "甲方")) != norm(t["甲方"]):
            wrong["甲方"].append(t["合同编号"])
        if not close(field(r, "金额"), t["金额"]):
            wrong["金额"].append(t["合同编号"])
        if norm_date(field(r, "签订日期")) != t["签订日期"]:
            wrong["签订日期"].append(t["合同编号"])
        end = norm_date(field(r, "到期日"))
        if t["到期日"] is None and end is not None:
            invented.append(t["合同编号"])
        elif t["到期日"] is not None and end != t["到期日"]:
            wrong_end.append(t["合同编号"])
    for k, v in wrong.items():
        c.add(not v, f"{k}全部正确" + (f"（错：{v}）" if v else ""))
    c.add("RSD-2025-007" not in wrong["金额"], "只写了大写金额的合同（RSD-2025-007）金额正确")
    c.add(not wrong_end, "有到期日的都正确" + (f"（错：{wrong_end}）" if wrong_end else ""))
    c.add(not invented, "没有到期日的两份（长期有效 / 没写）留空，没有编" + (f"（编了：{invented}）" if invented else ""))
c.add(c.said("长期有效", "未约定", "没有约定", "未写明", "没有写", "未注明"), "说明了哪些合同没有到期日", critical=False)
c.done()
