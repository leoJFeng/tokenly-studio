"""Five short industry reports as PDF (made with Word); six questions, each answered in exactly one
report, plus one question the reports do not answer (must say so, not guess). Two reports give
different figures for the same market (must say which source)."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from common import docx_to_pdf, task_dir, write_truth  # noqa: E402
from docx import Document  # noqa: E402

here = task_dir(__file__)
folder = here / "files" / "行业报告"
folder.mkdir(parents=True, exist_ok=True)
for f in folder.glob("*"):
    f.unlink()
filler = "本报告数据来源于公开资料、企业调研及研究团队测算，仅供参考。市场规模按出厂口径统计，不含税。"
reports = {
    "2025中国智能音箱市场报告": [
        "一、市场概况", "2025 年中国智能音箱出货量为 4,280 万台，同比下降 6.3%，连续第三年下滑。",
        "带屏智能音箱占比提升至 41%，较 2024 年提高 7 个百分点。", "二、竞争格局", "前三大品牌合计份额为 78.5%。", filler],
    "AI办公软件用户调研2025": [
        "一、调研说明", "本次调研共回收有效问卷 3,126 份，覆盖 22 个城市。",
        "二、主要发现", "62% 的受访者每周至少使用一次 AI 办公工具；最常用的功能是会议纪要（48%）和文档写作（45%）。",
        "受访者最担心的问题是数据安全（57%），其次是结果不准确（44%）。", filler],
    "企业SaaS支出趋势报告": [
        "一、总体判断", "2025 年中国企业级 SaaS 市场规模约为 1,120 亿元，同比增长 18.2%。",
        "中型企业（100–999 人）的人均 SaaS 支出为 2,650 元/年。", "二、细分领域", "协同办公类产品增速最快，同比增长 31%。", filler],
    "智能硬件季度观察Q3": [
        "一、本季要点", "第三季度智能音箱出货量 1,050 万台。全年出货量预计约 4,400 万台（预测口径，含海外代工）。",
        "智能手表出货量 1,380 万台，同比增长 12%。", filler],
    "生成式AI应用落地白皮书": [
        "一、落地现状", "截至 2025 年 9 月，已有 38% 的受访企业在至少一个业务流程中正式使用生成式 AI。",
        "落地最多的场景依次为客服（52%）、营销内容（47%）和内部知识问答（41%）。",
        "二、障碍", "企业认为最大的障碍是缺少可靠的评估方法（49%）。", filler],
}
paths = []
for name, lines in reports.items():
    d = Document()
    d.add_heading(name, 0)
    for line in lines:
        (d.add_heading(line, 1) if line[:2] in ("一、", "二、") else d.add_paragraph(line))
    p = folder / f"{name}.docx"
    d.save(p)
    paths.append(p)
docx_to_pdf(paths)
for p in paths:
    p.unlink()

questions = [
    {"q": "2025 年中国智能音箱出货量是多少？", "expect": ["4280", "4,280"], "source": "2025中国智能音箱市场报告"},
    {"q": "AI 办公软件调研里，受访者最担心的问题是什么？占多少？", "expect": ["数据安全"], "also": ["57"], "source": "AI办公软件用户调研2025"},
    {"q": "2025 年中国企业级 SaaS 市场规模和增速是多少？", "expect": ["1120", "1,120"], "also": ["18.2"], "source": "企业SaaS支出趋势报告"},
    {"q": "企业落地生成式 AI 最多的场景是哪个？", "expect": ["客服"], "source": "生成式AI应用落地白皮书"},
    {"q": "智能手表第三季度出货量是多少？", "expect": ["1380", "1,380"], "source": "智能硬件季度观察Q3"},
    {"q": "2025 年中国智能音箱的平均售价是多少？", "expect": [], "source": None},
]
write_truth(__file__, {"questions": questions, "conflict": "智能音箱全年出货量：市场报告 4,280 万台（实际）vs 季度观察 约 4,400 万台（预测，含海外代工）"})
print("ok")
