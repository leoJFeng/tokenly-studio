"""HR roster (xlsx) vs attendance system (csv): who is missing where.

Traps: names written with full-width / half-width spaces in the attendance export; two 王伟 in HR
(销售部 and 技术部) but only the 技术部 one in attendance, so name-only matching hides that the 销售部
王伟 is missing; one person moved department (same person, different 部门); one contractor who is
only in attendance."""
import csv
import random
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from common import task_dir, write_truth  # noqa: E402
from openpyxl import Workbook  # noqa: E402

random.seed(9)
here = task_dir(__file__)
(here / "files").mkdir(exist_ok=True)
surnames = "赵钱孙李周吴郑冯陈褚卫蒋沈韩杨朱秦许何吕施张孔曹严华金魏陶姜谢邹喻柏水窦章苏潘葛范彭郎鲁韦马方俞任袁柳"
given = ["伟", "芳", "娜", "敏", "静", "磊", "洋", "勇", "艳", "杰", "军", "强", "丽", "涛", "明", "超", "霞", "平", "刚", "桂英", "建华", "晓东", "雪梅", "志强", "海燕"]
depts = ["销售部", "技术部", "市场部", "财务部", "人事部", "客服部"]
people, seen = [], set()
while len(people) < 58:
    n = random.choice(surnames) + random.choice(given)
    if n in seen or n == "王伟":
        continue
    seen.add(n)
    people.append({"工号": f"E{1000 + len(people) + 1}", "姓名": n, "部门": random.choice(depts)})
people.append({"工号": "E1059", "姓名": "王伟", "部门": "销售部"})
people.append({"工号": "E1060", "姓名": "王伟", "部门": "技术部"})
random.shuffle(people)

left = [p for p in people if p["姓名"] != "王伟"][:3]          # in HR, no attendance record
wang_sales = next(p for p in people if p["姓名"] == "王伟" and p["部门"] == "销售部")
moved = [p for p in people if p not in left and p["姓名"] != "王伟"][5]
att = []
for p in people:
    if p in left or p is wang_sales:
        continue
    name = p["姓名"]
    r = random.random()
    if len(name) == 2 and r < 0.15:
        name = name[0] + "　" + name[1]  # full-width space, as some systems pad 2-char names
    elif r < 0.25:
        name = name[0] + " " + name[1:]
    dept = "市场部" if p is moved and p["部门"] != "市场部" else ("销售部" if p is moved else p["部门"])
    att.append([name, dept, f"K{random.randint(100000, 999999)}"])
att.append(["欧阳小明", "客服部", "K777001"])  # contractor
random.shuffle(att)

wb = Workbook()
ws = wb.active
ws.title = "在职员工"
ws.append(["工号", "姓名", "部门", "入职日期"])
for p in people:
    ws.append([p["工号"], p["姓名"], p["部门"], f"20{random.randint(15, 25)}-{random.randint(1, 12):02d}-01"])
wb.save(here / "files" / "HR系统_在职名单.xlsx")
with open(here / "files" / "考勤系统_人员.csv", "w", newline="", encoding="utf-8-sig") as f:
    w = csv.writer(f)
    w.writerow(["姓名", "部门", "考勤卡号"])
    w.writerows(att)

write_truth(__file__, {
    "in_hr_not_attendance": sorted([p["工号"] for p in left] + [wang_sales["工号"]]),
    "in_attendance_not_hr": ["欧阳小明"],
    "dept_mismatch": [moved["工号"]],
    "moved_name": moved["姓名"],
})
print("missing", [p["工号"] + p["姓名"] for p in left], "王伟销售", wang_sales["工号"], "moved", moved)
