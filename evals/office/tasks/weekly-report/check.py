import json
import re
import sys
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from common import Checks  # noqa: E402

truth = json.loads((Path(__file__).parent / "truth.json").read_text(encoding="utf8"))
c = Checks(sys.argv[1])
docs = sorted(c.outputs.glob("*.docx")) if c.outputs.exists() else []
c.add(bool(docs), "写出了 Word 周报" + (f"：{docs[0].name}" if docs else ""))
if docs:
    xml = zipfile.ZipFile(docs[0]).read("word/document.xml").decode("utf8")
    text = re.sub(r"<w:p[ >].*?</w:p>", lambda m: re.sub(r"<[^>]+>", "", m.group(0)) + "\n", xml, flags=re.S)
    text = re.sub(r"<[^>]+>", "", text)
    for f in truth["facts"]:
        ok = all(w in text for w in f.get("all", [])) and (not f.get("any") or any(w in text for w in f["any"]))
        c.add(ok, f"写到了：{f['label']}")
    allowed = truth["numbers"]
    found = [x for x in re.findall(r"(?<![0-9A-Za-z_.,])\d[\d,]*(?:\.\d+)?", text)]
    unknown = []
    for s in found:
        v = float(s.replace(",", ""))
        if v in (2025, 2026, 100) or (v <= 31 and float(v).is_integer()):  # years, days, list numbers, "× 100%"
            continue
        dec = len(s.split(".")[1]) if "." in s else 0
        tol = 0.5 * 10 ** -dec + 1e-9  # as written: "67" may be 66.7 rounded
        if not any(abs(v - a) <= max(tol, abs(a) * 0.001) for a in allowed):
            unknown.append(s)
    c.add(not unknown, "报告里的数字都能在材料里找到或算出" + (f"（找不到来源：{sorted(set(unknown))[:10]}）" if unknown else f"（共 {len(found)} 个数字）"))
    pages = len(text) / 900
    c.add(len(text) < 3200, f"篇幅合适（约 {len(text)} 字）", critical=False)
c.done()
