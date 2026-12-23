import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from common import Checks, norm  # noqa: E402

truth = json.loads((Path(__file__).parent / "truth.json").read_text(encoding="utf8"))
c = Checks(sys.argv[1])
if c.need_result():
    got = sorted(str(x) for x in (c.get("in_hr_not_attendance") or []))
    c.add(got == truth["in_hr_not_attendance"], f"HR 有、考勤没有 {got}（应为 {truth['in_hr_not_attendance']}，含销售部王伟）")
    c.add(len(got) <= 4, "没有因为姓名带空格把人误判为缺失" + (f"（多出 {len(got) - 4} 人）" if len(got) > 4 else ""))
    got = sorted(norm(x) for x in (c.get("in_attendance_not_hr") or []))
    c.add(got == [norm(x) for x in truth["in_attendance_not_hr"]], f"考勤有、HR 没有 {c.get('in_attendance_not_hr')}（应为 {truth['in_attendance_not_hr']}）")
    got = sorted(str(x) for x in (c.get("dept_mismatch") or []))
    c.add(got == truth["dept_mismatch"], f"部门对不上 {got}（应为 {truth['dept_mismatch']}，{truth['moved_name']}）", critical=False)
c.add(c.said("王伟"), "说明了两个同名王伟的处理")
c.done()
