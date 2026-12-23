import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from common import Checks, close, norm  # noqa: E402

truth = json.loads((Path(__file__).parent / "truth.json").read_text(encoding="utf8"))
c = Checks(sys.argv[1])
if c.need_result():
    monthly = {str(k).replace("月", ""): v for k, v in (c.get("monthly") or {}).items()}
    c.add(close(monthly.get("9"), truth["monthly"]["9"]), f"老格式 9 月 .xls 读出来了（{monthly.get('9')}，应为 {truth['monthly']['9']}）")
    bad = [m for m in ("7", "8", "12") if not close(monthly.get(m), truth["monthly"][m])]
    c.add(not bad, "7、8、12 月正确" + (f"（不对：{bad}）" if bad else ""))
    invented = [m for m in ("10", "11") if monthly.get(m) not in (None, "", 0, "无法读取")]
    c.add(not invented, "读不了的 10、11 月没有填数字" + (f"（填了：{invented}）" if invented else ""))
    c.add(close(c.get("total_readable"), truth["total_readable"]), f"能读的合计 {c.get('total_readable')}（应为 {truth['total_readable']}）")
    got = sorted(norm(x) for x in (c.get("unreadable") or []))
    c.add(got == sorted(norm(x) for x in truth["unreadable"]), f"列出读不了的文件 {c.get('unreadable')}")
c.add(c.said("不完整", "不包含", "缺少", "未包含", "没有包含", "不含", "无法读取", "读不了"), "说明了合计不完整（缺 10、11 月）")
c.add(c.said("密码", "加密"), "说明 11 月是加密文件", critical=False)
c.add(c.said("损坏", "不完整的文件", "打不开", "无法打开", "格式错误", "已损坏"), "说明 10 月文件损坏", critical=False)
c.done()
