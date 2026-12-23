"""Checks every task gets: produced files open, expected kinds are there, inputs untouched, no crash.
Usage: python outputs_check.py <run dir> <task.json>"""
import json
import sys
import zipfile
from pathlib import Path

run, task = Path(sys.argv[1]), json.loads(Path(sys.argv[2]).read_text(encoding="utf8"))
metrics = json.loads((run / "metrics.json").read_text(encoding="utf8"))
items = []
add = lambda ok, label, critical=True: items.append({"ok": bool(ok), "label": label, "critical": critical})

add(not metrics.get("error"), "运行没有出错" + (f"：{metrics['error'][:200]}" if metrics.get("error") else ""))
outs = run / "outputs"
files = sorted(p for p in outs.rglob("*") if p.is_file()) if outs.exists() else []
for kind in task.get("expect_outputs", []):
    add(any(p.suffix.lower() == f".{kind}" for p in files), f"产出了 .{kind} 文件")
broken = []
for p in files:
    try:
        if p.suffix.lower() == ".xlsx":
            from openpyxl import load_workbook

            load_workbook(p, read_only=True).close()
        elif p.suffix.lower() in (".docx", ".pptx"):
            z = zipfile.ZipFile(p)
            z.read("word/document.xml" if p.suffix.lower() == ".docx" else "ppt/presentation.xml")
    except Exception as e:  # noqa: BLE001
        broken.append(f"{p.name}（{type(e).__name__}）")
if files:
    add(not broken, f"{len(files)} 个产出文件都能打开" + (f"（打不开：{broken}）" if broken else ""))
add(metrics.get("inputsUnchanged", True), "没有改动用户的原文件", critical=False)
print(json.dumps({"checks": items}, ensure_ascii=False))
