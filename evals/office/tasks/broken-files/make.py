"""Six monthly expense files: one old-format .xls (must still be read), one damaged file, one
password-protected file. Expected: total of the four readable months, the two unreadable files
listed, and the total clearly described as incomplete."""
import random
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from common import task_dir, write_truth  # noqa: E402
from openpyxl import Workbook  # noqa: E402

random.seed(13)
here = task_dir(__file__)
folder = here / "files" / "部门费用"
folder.mkdir(parents=True, exist_ok=True)
for f in folder.glob("*"):
    f.unlink()
items = ["差旅", "办公用品", "招待", "培训", "软件订阅", "快递"]
totals = {}
for m in [7, 8, 9, 10, 11, 12]:
    wb = Workbook()
    ws = wb.active
    ws.title = f"{m}月"
    ws.append(["日期", "费用类别", "金额", "经办人"])
    s = 0.0
    for _ in range(random.randint(15, 25)):
        a = round(random.uniform(50, 3000), 2)
        s += a
        ws.append([f"2025-{m:02d}-{random.randint(1, 28):02d}", random.choice(items), a, random.choice(["张伟", "李娜", "王芳"])])
    totals[m] = round(s, 2)
    wb.save(folder / f"2025年{m}月费用.xlsx")

# 9月 → old .xls; 11月 → password "1234" (both via Excel, in a job: plain automation hangs here).
ps = f"""
$job = Start-Job -ScriptBlock {{
  $xl = New-Object -ComObject Excel.Application; $xl.Visible = $false; $xl.DisplayAlerts = $false
  try {{
    $wb = $xl.Workbooks.Open('{folder / "2025年9月费用.xlsx"}'); $wb.SaveAs('{folder / "2025年9月费用.xls"}', 56); $wb.Close($false)
    $wb = $xl.Workbooks.Open('{folder / "2025年11月费用.xlsx"}'); $wb.Password = '1234'; $wb.SaveAs('{folder / "2025年11月费用_加密.xlsx"}', 51); $wb.Close($false)
  }} finally {{ $xl.Quit() }}
}}
if (-not (Wait-Job $job -Timeout 120)) {{ throw 'Excel timed out' }}
Receive-Job $job; Remove-Job $job -Force
"""
subprocess.run(["powershell", "-NoProfile", "-Command", ps], check=True)
(folder / "2025年9月费用.xlsx").unlink()
(folder / "2025年11月费用.xlsx").unlink()
# 10月: damaged (a download that stopped half way).
p = folder / "2025年10月费用.xlsx"
p.write_bytes(p.read_bytes()[: p.stat().st_size // 2])

write_truth(__file__, {
    "readable_months": [7, 8, 9, 12],
    "total_readable": round(sum(totals[m] for m in [7, 8, 9, 12]), 2),
    "unreadable": ["2025年10月费用.xlsx", "2025年11月费用_加密.xlsx"],
    "monthly": totals,
})
print("ok", sorted(f.name for f in folder.iterdir()))
