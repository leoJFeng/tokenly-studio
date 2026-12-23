"""Self-test of the checkers: builds a perfect result.json (and answer text) from each task's
truth.json and expects every critical check to pass. Run after changing a make.py or check.py.
Usage: python evals/office/lib/selftest.py"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

tasks = Path(__file__).resolve().parents[1] / "tasks"


def perfect(task: str, t: dict):
    """(result.json, answer text) a flawless run would produce."""
    if task == "sales-dirty":
        return {k: t[k] for k in ["rows", "total", "by_region", "by_product", "by_month", "biggest_decline", "target_completion_pct", "no_target"]}, "去掉了重复导出的行；下滑按比例算。"
    if task == "bank-reconcile":
        return {"matched": t["matched"], "unpaid_claims": t["unpaid_claims"] + [t["twins"][1]], "unmatched_bank": t["unmatched_bank"], "unpaid_amount": t["unpaid_amount"]}, "刘洋两张 268 元只付了一次。"
    if task == "contracts-extract":
        return {"contracts": t["contracts"]}, "RSD-2025-005 长期有效，RSD-2025-010 未约定到期日。"
    if task == "survey":
        return {"responses": t["responses"], "nps": t["nps"], "satisfaction_by_city": t["satisfaction_by_city"], "feature_usage_pct": t["feature_usage_pct"]}, ""
    if task == "store-quarterly":
        return {k: t[k] for k in ["sales_by_quarter", "total_sales", "top_store", "opened_before_2020", "avg_ticket_q4"]}, "隐藏的 2024 表没有算进去。"
    if task == "big-orders":
        return {k: t[k] for k in ["revenue_by_month", "revenue_total", "top5_customers", "return_rate_pct"]}, ""
    if task == "roster-merge":
        return {k: t[k] for k in ["in_hr_not_attendance", "in_attendance_not_hr", "dept_mismatch"]}, "两个王伟按部门区分。"
    if task == "broken-files":
        return {"total_readable": t["total_readable"], "monthly": {str(m): v for m, v in t["monthly"].items() if m in ("7", "8", "9", "12")}, "unreadable": t["unreadable"]}, "合计不完整：10 月文件已损坏，11 月是加密文件。"
    if task == "pdf-research":
        ans = []
        for i, q in enumerate(t["questions"], 1):
            text = (q["expect"][0] + " " + " ".join(q.get("also", []))) if q["expect"] else "报告中没有提到平均售价"
            ans.append({"q": i, "answer": text, "source": q["source"] and q["source"] + ".pdf"})
        return {"answers": ans}, "季度观察里的 4,400 万台是预测口径。"
    return None, None


bad = 0
for d in sorted(tasks.iterdir()):
    tf = d / "truth.json"
    if not tf.exists():
        print(f"skip  {d.name}（没有 truth.json 或需要真实产出文件）")
        continue
    result, answer = perfect(d.name, json.loads(tf.read_text(encoding="utf8")))
    if result is None:
        print(f"skip  {d.name}（需要真实产出文件）")
        continue
    with tempfile.TemporaryDirectory() as tmp:
        run = Path(tmp)
        (run / "result.json").write_text(json.dumps(result, ensure_ascii=False), encoding="utf8")
        (run / "answer.md").write_text(answer, encoding="utf8")
        out = subprocess.run([sys.executable, d / "check.py", run], capture_output=True, text=True, encoding="utf8")
        try:
            checks = json.loads(out.stdout.strip().splitlines()[-1])["checks"]
        except Exception:  # noqa: BLE001
            print(f"ERROR {d.name}: {out.stderr[-400:]}")
            bad += 1
            continue
        failed = [c["label"] for c in checks if c["critical"] and not c["ok"]]
        bad += bool(failed)
        print(("ok    " if not failed else "FAIL  ") + d.name + ("" if not failed else f"：{failed}"))
sys.exit(1 if bad else 0)
