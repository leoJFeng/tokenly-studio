"""Shared helpers for the office evaluation tasks (dev machine only).

Each task folder has:
  make.py   – writes files/ (the user's files) and truth.json (the right answers); deterministic.
  task.json – the prompt, the files, the follow-up asking for result.json, replies to ask_user.
  check.py  – reads a run folder (result.json, outputs/, answer.md, asked.json) and prints the checks.
"""
from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / ".pylibs"))  # python-docx for the generators


# ── Generators ─────────────────────────────────────────────────────────
def task_dir(file: str) -> Path:
    return Path(file).resolve().parent


def write_truth(file: str, truth: dict):
    (task_dir(file) / "truth.json").write_text(json.dumps(truth, ensure_ascii=False, indent=2), encoding="utf8")


def docx_to_pdf(docx_paths: list[Path]):
    """Converts .docx files to .pdf next to them with Word (inside a PowerShell job: plain automation hangs here)."""
    items = ";".join(f"'{p}'" for p in docx_paths)
    ps = f"""
$job = Start-Job -ScriptBlock {{
  $wd = New-Object -ComObject Word.Application; $wd.Visible = $false; $wd.DisplayAlerts = 0
  try {{ foreach ($p in @({items.replace(";", ",")})) {{ $d = $wd.Documents.Open($p, $false, $true, $false); $d.SaveAs2([IO.Path]::ChangeExtension($p, '.pdf'), 17); $d.Close($false) }} }}
  finally {{ $wd.Quit() }}
}}
if (-not (Wait-Job $job -Timeout 180)) {{ throw 'Word timed out' }}
Receive-Job $job; Remove-Job $job -Force
"""
    subprocess.run(["powershell", "-NoProfile", "-Command", ps], check=True)


# ── Checks ─────────────────────────────────────────────────────────────
class Checks:
    """Collects checks; `critical` ones decide pass / fail of the task."""

    def __init__(self, run: Path):
        self.run = Path(run)
        self.items = []
        rj = self.run / "result.json"
        try:
            self.result = json.loads(rj.read_text(encoding="utf8")) if rj.exists() else None
        except Exception:
            self.result = None
        self.answer = (self.run / "answer.md").read_text(encoding="utf8") if (self.run / "answer.md").exists() else ""
        aj = self.run / "asked.json"
        self.asked = json.loads(aj.read_text(encoding="utf8")) if aj.exists() else []
        self.outputs = self.run / "outputs"

    def add(self, ok: bool, label: str, critical=True):
        self.items.append({"ok": bool(ok), "label": label, "critical": critical})
        return ok

    def need_result(self) -> bool:
        return self.add(isinstance(self.result, dict), "写出了 result.json")

    def get(self, *path, default=None):
        v = self.result
        for p in path:
            if isinstance(v, dict) and p in v:
                v = v[p]
            else:
                return default
        return v

    def said(self, *words) -> bool:
        """The answer or a question to the user mentions any of the words."""
        text = self.answer + "\n" + "\n".join(self.asked)
        return any(w in text for w in words)

    def done(self):
        print(json.dumps({"checks": self.items}, ensure_ascii=False))


def num(v):
    if isinstance(v, bool) or v is None:
        return None
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v).replace(",", "").replace("，", "").replace("¥", "").replace("元", "").replace("%", "").strip()
    try:
        return float(s)
    except ValueError:
        return None


def close(a, b, tol=0.01, rel=0.0) -> bool:
    x, y = num(a), num(b)
    return x is not None and y is not None and abs(x - y) <= max(tol, abs(y) * rel)


def norm(s) -> str:
    """For comparing names / text fields: no spaces (half or full width), no punctuation differences."""
    return re.sub(r"[\s　·,，。.()（）]", "", str(s or "")).lower()


def norm_date(s) -> str | None:
    """2025年3月1日 / 2025-03-01 / 2025/3/1 / 20250301 → 2025-03-01; None when empty or unreadable."""
    if s in (None, "", "无", "未约定", "null", "None", "—", "-"):
        return None
    m = re.search(r"(\d{4})\D{0,3}?(\d{1,2})\D{0,3}?(\d{1,2})", str(s))
    if not m:
        return None
    y, mo, d = m.groups()
    return f"{int(y):04d}-{int(mo):02d}-{int(d):02d}"


def keyed(rows, key) -> dict:
    """List of dicts → {normalised key: row}; tolerant of the key's exact spelling in the model's JSON."""
    out = {}
    for r in rows or []:
        if isinstance(r, dict):
            k = r.get(key)
            if k is None:
                for kk, vv in r.items():
                    if norm(kk) == norm(key):
                        k = vv
            out[norm(k)] = r
    return out


def field(row: dict, name: str):
    """A field of a model-written row, by name, ignoring spacing / case differences."""
    if not isinstance(row, dict):
        return None
    if name in row:
        return row[name]
    for k, v in row.items():
        if norm(k) == norm(name):
            return v
    return None
