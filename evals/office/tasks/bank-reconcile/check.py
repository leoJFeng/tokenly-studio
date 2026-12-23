import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from common import Checks, close  # noqa: E402

truth = json.loads((Path(__file__).parent / "truth.json").read_text(encoding="utf8"))
c = Checks(sys.argv[1])
if c.need_result():
    unpaid = sorted(str(x) for x in (c.get("unpaid_claims") or []))
    # One of the two identical 刘洋 claims must be unpaid; which one cannot be told apart, so either id
    # or an explicit "unknown which" placeholder (None / 待定) is right, as long as 刘洋 is explained.
    ids = [x for x in unpaid if x.startswith("BX")]
    placeholder = len(unpaid) - len(ids) == 1 and c.said("刘洋")
    ok = sorted(ids) in [sorted(truth["unpaid_claims"] + [t]) for t in truth["twins"]] or (placeholder and sorted(ids) == sorted(truth["unpaid_claims"]))
    c.add(ok, f"没付的报销单 {unpaid}（应为 {truth['unpaid_claims']} + 刘洋两张中的一张）")
    late_missed = [x for x in truth["late_claims"] if x in unpaid]
    c.add(not late_missed, "晚 2–3 天付的报销算作已付" + (f"（误判为没付：{late_missed}）" if late_missed else ""))
    c.add(c.get("matched") == truth["matched"], f"已付报销 {c.get('matched')} 张（应为 {truth['matched']}）")
    bank = sorted(str(x) for x in (c.get("unmatched_bank") or []))
    c.add(bank == truth["unmatched_bank"], f"对不上的银行支出 {bank}（应为 {truth['unmatched_bank']}，收入不算）")
    c.add(close(c.get("unpaid_amount"), truth["unpaid_amount"]), f"没付金额 {c.get('unpaid_amount')}（应为 {truth['unpaid_amount']}）")
c.add(c.said("刘洋"), "指出刘洋两张相同金额的报销只付了一次（问了或写进说明）")
c.done()
