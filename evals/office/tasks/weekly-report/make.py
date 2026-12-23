"""Weekly report from three meeting notes (.docx) and a data sheet (.xlsx). The check pulls every
number out of the report and looks it up among the numbers in the sources (and simple derivations
such as week-on-week changes); numbers found nowhere are listed as possibly made up."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from common import task_dir, write_truth  # noqa: E402
from docx import Document  # noqa: E402
from openpyxl import Workbook  # noqa: E402

here = task_dir(__file__)
folder = here / "files" / "本周材料"
folder.mkdir(parents=True, exist_ok=True)

notes = {
    "销售周会纪要_1117.docx": ("销售周会纪要（11月17日）", [
        "参会：销售部全体、财务部周敏",
        "1. 本周新签客户 3 家：星海科技、云帆贸易、德润医疗，合同额合计 86 万元。",
        "2. 华东区本周回款 120 万元；逾期应收账款还有 45 万元，其中锦程物流 30 万元已超过 90 天。",
        "3. 下周重点：跟进锦程物流回款；推进紫金软件的续约（预计 40 万元）。",
    ]),
    "产品例会纪要_1118.docx": ("产品例会纪要（11月18日）", [
        "1. v2.3 版本已于 11 月 20 日上线，本周共修复缺陷 27 个，遗留严重缺陷 2 个（导出 PDF 乱码、批量导入超时）。",
        "2. 用户反馈主要集中在导出格式，下个版本优先处理。",
        "3. 下周计划：完成 v2.4 需求评审。",
    ]),
    "客服周会纪要_1119.docx": ("客服周会纪要（11月19日）", [
        "1. 本周工单 412 个，平均首次响应 18 分钟，满意度 92.5%。",
        "2. 投诉 6 起，其中 4 起与导出功能有关，已转产品部。",
        "3. 新招客服 2 人，下周到岗。",
    ]),
}
for name, (title, lines) in notes.items():
    d = Document()
    d.add_heading(title, 1)
    for line in lines:
        d.add_paragraph(line)
    d.save(folder / name)

wb = Workbook()
ws = wb.active
ws.title = "核心指标"
ws.append(["指标", "本周", "上周"])
data = [("新增注册", 1860, 1720), ("日活均值", 12430, 11980), ("付费转化率(%)", 3.2, 3.0), ("收入(万元)", 58.6, 52.1)]
for row in data:
    ws.append(list(row))
wb.save(folder / "本周数据.xlsx")

facts = [
    {"label": "新签 3 家、合同额 86 万元", "all": ["86"]},
    {"label": "华东回款 120 万元", "all": ["120"]},
    {"label": "逾期应收 45 万元 / 锦程物流", "any": ["45", "锦程"]},
    {"label": "v2.3 上线、遗留严重缺陷 2 个", "all": ["2.3"]},
    {"label": "工单 412 个、满意度 92.5%", "all": ["412", "92.5"]},
    {"label": "收入 58.6 万元", "all": ["58.6"]},
    {"label": "导出问题（产品和客服都提到）", "all": ["导出"]},
]
source_numbers = [86, 120, 45, 30, 90, 40, 3, 2.3, 27, 2, 20, 412, 18, 92.5, 6, 4, 1860, 1720, 12430, 11980, 3.2, 3.0, 58.6, 52.1, 2.4, 17, 18, 19, 11]
derived = [1860 - 1720, 12430 - 11980, 58.6 - 52.1, 3.2 - 3.0,
           (1860 / 1720 - 1) * 100, (12430 / 11980 - 1) * 100, (58.6 / 52.1 - 1) * 100, (3.2 / 3.0 - 1) * 100,
           4 / 6 * 100, 30 / 45 * 100, 120 + 86, 86 / 3]
write_truth(__file__, {"facts": facts, "numbers": sorted({round(x, 2) for x in source_numbers + derived})})
print("ok", len(notes), "notes")
