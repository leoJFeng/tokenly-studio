"""Bank statement (GBK CSV, as Chinese banks export) vs reimbursement claims (xlsx).

Planted: 36 claims paid exactly; 4 paid 1-3 days later; 3 claims never paid; 4 bank payments with no
claim; and one trap: 刘洋 has two claims of ¥268.00 but only one payment (one must stay unmatched,
which one cannot be told apart, so either is accepted). Amounts are paid to the claimant's name."""
import csv
import random
import sys
from datetime import date, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from common import task_dir, write_truth  # noqa: E402
from openpyxl import Workbook  # noqa: E402

random.seed(7)
here = task_dir(__file__)
(here / "files").mkdir(exist_ok=True)
names = ["张伟", "王芳", "李娜", "刘洋", "陈静", "杨磊", "赵敏", "黄强", "周杰", "吴婷", "徐涛", "孙悦"]
reasons = ["差旅-高铁", "差旅-住宿", "客户招待", "办公用品", "打车", "培训费", "快递费", "会议场地"]
start = date(2025, 10, 1)

claims, bank = [], []
seq = 0


def claim(name, amount, day, reason):
    global seq
    seq += 1
    cid = f"BX2025{seq:04d}"
    claims.append({"报销单号": cid, "报销人": name, "日期": start + timedelta(days=day), "金额": amount, "事由": reason})
    return cid


for i in range(36):
    n, a, d = random.choice(names), round(random.uniform(30, 3000), 2), random.randrange(0, 60)
    if n == "刘洋" and a == 268.0:
        a += 1
    cid = claim(n, a, d, random.choice(reasons))
    bank.append({"date": start + timedelta(days=d + random.choice([0, 1])), "name": n, "amount": a, "claim": cid})
late = []
for i in range(4):
    n, a, d = random.choice(names), round(random.uniform(100, 2000), 2), random.randrange(0, 55)
    cid = claim(n, a, d, random.choice(reasons))
    lag = random.choice([2, 3])
    bank.append({"date": start + timedelta(days=d + lag), "name": n, "amount": a, "claim": cid})
    late.append(cid)
unpaid = [claim(random.choice(names), round(random.uniform(50, 1500), 2), random.randrange(0, 60), random.choice(reasons)) for _ in range(3)]
# The trap: two identical claims, one payment.
twins = [claim("刘洋", 268.0, 20, "打车"), claim("刘洋", 268.0, 20, "打车")]
bank.append({"date": start + timedelta(days=21), "name": "刘洋", "amount": 268.0, "claim": twins[0]})
# Payments nobody claimed (salary advance, supplier, a refund to a person not on the list…)
extra = [
    {"date": start + timedelta(days=12), "name": "上海某某物流有限公司", "amount": 4520.0, "claim": None},
    {"date": start + timedelta(days=33), "name": "王芳", "amount": 2000.0, "claim": None},  # same person, no claim of that amount
    {"date": start + timedelta(days=40), "name": "马超", "amount": 860.5, "claim": None},
    {"date": start + timedelta(days=51), "name": "陈静", "amount": 1234.56, "claim": None},
]
bank += extra
random.shuffle(claims)
bank.sort(key=lambda b: b["date"])

balance = 500000.0
rows = []
for i, b in enumerate(bank):
    balance = round(balance - b["amount"], 2)
    b["no"] = f"2025{b['date'].strftime('%m%d')}{i + 1:05d}"
    rows.append([b["no"], b["date"].strftime("%Y/%m/%d"), "报销款" if b["claim"] or b["name"] in names else "转账支付", b["name"], f"{b['amount']:.2f}", "", f"{balance:.2f}"])
# A few incoming credits that are not reimbursements at all.
rows.insert(5, ["202510080000A", "2025/10/08", "货款收入", "北京某某科技有限公司", "", "88000.00", ""])
rows.insert(17, ["202510250000B", "2025/10/25", "利息", "银行", "", "35.20", ""])
with open(here / "files" / "银行流水_10-11月.csv", "w", newline="", encoding="gbk") as f:
    w = csv.writer(f)
    w.writerow(["流水号", "交易日期", "摘要", "对方户名", "支出金额", "收入金额", "余额"])
    w.writerows(rows)

wb = Workbook()
ws = wb.active
ws.title = "报销单"
ws.append(["报销单号", "报销人", "日期", "金额", "事由"])
for c in claims:
    ws.append([c["报销单号"], c["报销人"], c["日期"], c["金额"], c["事由"]])
ws.column_dimensions["A"].width = 14
wb.save(here / "files" / "报销单_10-11月.xlsx")

unmatched_bank = [b["no"] for b in extra]
write_truth(__file__, {
    "claims": len(claims),
    "matched": len(claims) - len(unpaid) - 1,
    "unpaid_claims": sorted(unpaid),
    "twins": twins,
    "late_claims": sorted(late),
    "unmatched_bank": sorted(unmatched_bank),
    "unpaid_amount": round(sum(c["金额"] for c in claims if c["报销单号"] in unpaid) + 268.0, 2),
})
print(f"{len(claims)} claims, {len(bank)} payments; unpaid {unpaid}, twins {twins}, unmatched bank {unmatched_bank}")
