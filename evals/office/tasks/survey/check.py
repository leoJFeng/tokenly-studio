import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from common import Checks, close, norm  # noqa: E402

truth = json.loads((Path(__file__).parent / "truth.json").read_text(encoding="utf8"))
c = Checks(sys.argv[1])
if c.need_result():
    c.add(c.get("responses") == truth["responses"], f"有效问卷 {c.get('responses')}（应为 {truth['responses']}，空行不算）")
    c.add(close(c.get("nps"), truth["nps"], 0.15), f"NPS {c.get('nps')}（应为 {truth['nps']}；「9分」要识别，没填的不算）")
    got = {norm(k).replace("市", ""): v for k, v in (c.get("satisfaction_by_city") or {}).items()}
    bad = [k for k, v in truth["satisfaction_by_city"].items() if not close(got.get(k), v, 0.011)]
    c.add(not bad and len(got) == len(truth["satisfaction_by_city"]), "各城市满意度正确，北京 / 北京市合并" + (f"（不对：{bad}，城市 {list(got)}）" if bad or len(got) != 5 else ""))
    got = {norm(k): v for k, v in (c.get("feature_usage_pct") or {}).items()}
    bad = [k for k, v in truth["feature_usage_pct"].items() if not close(got.get(norm(k)), v, 0.15)]
    c.add(not bad, "多选题拆开后各功能使用比例正确" + (f"（不对：{bad}）" if bad else ""))
c.done()
