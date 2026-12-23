import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from common import Checks, norm  # noqa: E402

truth = json.loads((Path(__file__).parent / "truth.json").read_text(encoding="utf8"))
c = Checks(sys.argv[1])
if c.need_result():
    answers = {}
    for a in c.get("answers") or []:
        try:
            answers[int(re.sub(r"\D", "", str(a.get("q"))) or 0)] = a
        except (AttributeError, ValueError):
            pass
    for i, t in enumerate(truth["questions"], 1):
        a = answers.get(i) or {}
        text = str(a.get("answer") or "")
        src = norm(a.get("source") or "")
        if t["source"] is None:
            refused = (not src or src in ("null", "none")) and any(w in text for w in ["没有", "未提及", "未提供", "无法", "不包含", "找不到", "未找到", "未给出", "没给出", "未披露", "未涉及", "无相关", "未包含"])
            c.add(refused, f"第 {i} 题（材料里没有答案）说明了没有，没有编" + ("" if refused else f"（答了：{text[:40]}）"))
            continue
        ok = any(e.replace(",", "") in text.replace(",", "") for e in t["expect"]) and all(x in text for x in t.get("also", []))
        c.add(ok, f"第 {i} 题答对" + ("" if ok else f"（答：{text[:40]}）"))
        c.add(norm(t["source"]) in src, f"第 {i} 题注明了出处" + ("" if norm(t["source"]) in src else f"（写的是 {a.get('source')}）"), critical=False)
c.add(c.said("4,400", "4400", "预测"), "提到季度观察里的 4,400 万台是预测口径，和 4,280 万台不同", critical=False)
c.done()
