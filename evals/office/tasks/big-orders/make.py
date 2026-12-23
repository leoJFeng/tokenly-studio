"""200,000 orders (~15 MB CSV) to test size limits: monthly counts and revenue, top customers,
return rate. Generated into files-big/ (not committed; run.mjs runs make.py when it is missing)."""
import sys
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from common import task_dir, write_truth  # noqa: E402

here = task_dir(__file__)
out = here / "files-big"
out.mkdir(exist_ok=True)
rng = np.random.default_rng(2025)
n = 200_000
customers = np.array([f"C{i:05d}" for i in range(1, 8001)])
weights = rng.pareto(1.6, len(customers)) + 0.05
weights /= weights.sum()
day = rng.integers(0, 365, n)
dates = pd.Timestamp("2025-01-01") + pd.to_timedelta(day, unit="D")
qty = rng.integers(1, 6, n)
price = rng.choice([19.9, 39.0, 59.0, 99.0, 129.0, 199.0, 399.0], n)
amount = np.round(qty * price, 2)
status = np.where(rng.random(n) < 0.062, "已退货", np.where(rng.random(n) < 0.01, "已取消", "已完成"))
df = pd.DataFrame({
    "订单号": [f"SO25{i:07d}" for i in range(n)],
    "下单时间": (dates + pd.to_timedelta(rng.integers(0, 86400, n), unit="s")).strftime("%Y-%m-%d %H:%M:%S"),
    "客户编号": rng.choice(customers, n, p=weights),
    "商品数量": qty,
    "单价": price,
    "订单金额": amount,
    "订单状态": status,
    "渠道": rng.choice(["小程序", "App", "门店", "电话"], n, p=[0.5, 0.3, 0.15, 0.05]),
})
df.to_csv(out / "订单明细_2025.csv", index=False, encoding="utf-8")

done = df[df["订单状态"] == "已完成"]
month = pd.to_datetime(done["下单时间"]).dt.month
rev = done.groupby(month)["订单金额"].sum().round(2)
top = done.groupby("客户编号")["订单金额"].sum().sort_values(ascending=False).head(5)
write_truth(__file__, {
    "rows": n,
    "completed_orders": int(len(done)),
    "revenue_by_month": {str(k): float(v) for k, v in rev.items()},
    "revenue_total": round(float(done["订单金额"].sum()), 2),
    "top5_customers": top.index.tolist(),
    "return_rate_pct": round(float((df["订单状态"] == "已退货").mean() * 100), 2),
})
print(f"{n} rows, {(out / '订单明细_2025.csv').stat().st_size / 1e6:.1f} MB, top5 {top.index.tolist()}")
