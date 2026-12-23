"""14 contracts (10 .docx, 4 .pdf made by Word) with different wording, to be read into one table.

Traps: dates written three ways; one amount only in Chinese capital numerals; one contract "长期有效"
and one with no end date at all (both must stay empty, not invented); the party names appear in
headers, signature blocks and body text."""
import random
import sys
from datetime import date, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from common import docx_to_pdf, task_dir, write_truth  # noqa: E402
from docx import Document  # noqa: E402

random.seed(11)
here = task_dir(__file__)
folder = here / "files" / "合同"
folder.mkdir(parents=True, exist_ok=True)
for f in folder.glob("*"):
    f.unlink()

clients = ["北京星海科技有限公司", "上海云帆贸易有限公司", "广州德润医疗器械有限公司", "深圳前海联创投资有限公司", "杭州青禾教育咨询有限公司",
           "成都锦程物流有限公司", "武汉长江新材料股份有限公司", "南京紫金软件有限公司", "西安秦川食品有限公司", "苏州工业园区明达电子有限公司",
           "天津港湾供应链管理有限公司", "重庆山城文旅发展有限公司", "厦门海沧精密制造有限公司", "青岛蓝海水产有限公司"]
subjects = ["软件定制开发", "年度技术服务", "设备采购", "数据标注服务", "系统运维", "咨询服务", "培训服务"]
DIG = "零壹贰叁肆伍陆柒捌玖"


def capital(n: int) -> str:
    """325000 → 叁拾贰万伍仟元整 (enough for the amounts used here)."""
    units = ["", "拾", "佰", "仟"]

    def four(x):
        s, zero = "", False
        for i, u in reversed(list(enumerate(units))):
            d = x // 10**i % 10
            if d:
                s += ("零" if zero else "") + DIG[d] + u
                zero = False
            elif s:
                zero = True
        return s

    w, r = divmod(n, 10000)
    return (four(w) + "万" if w else "") + (("零" if w and r and r < 1000 else "") + four(r) if r else "") + "元整"


def fmt_date(d: date, style: int) -> str:
    return [f"{d.year}年{d.month}月{d.day}日", d.strftime("%Y-%m-%d"), f"{d.year}/{d.month}/{d.day}"][style]


truth = []
for i, client in enumerate(clients):
    no = f"RSD-2025-{i + 1:03d}"
    amount = random.choice([48000, 125000, 260000, 325000, 88000, 560000, 150000, 72000, 990000, 36000])
    signed = date(2025, 1, 6) + timedelta(days=random.randrange(0, 300))
    months = random.choice([6, 12, 24])
    end = signed + timedelta(days=round(months * 30.4)) if i not in (4, 9) else None
    style = i % 3
    subject = random.choice(subjects)
    doc = Document()
    doc.add_heading(f"{subject}合同", 0)
    doc.add_paragraph(f"合同编号：{no}")
    if i % 2 == 0:
        doc.add_paragraph(f"甲方（委托方）：{client}")
        doc.add_paragraph("乙方（受托方）：广州睿声达科技有限公司")
    else:
        doc.add_paragraph("乙方：广州睿声达科技有限公司")
        doc.add_paragraph(f"甲方：{client}")
    doc.add_heading("第一条 合同标的", 1)
    doc.add_paragraph(f"乙方按照本合同约定为甲方提供{subject}，具体内容见附件一。")
    doc.add_heading("第二条 合同金额与支付", 1)
    if i == 6:
        doc.add_paragraph(f"本合同总价款为人民币{capital(amount)}，含税。甲方在合同签订后十五个工作日内支付百分之三十。")
    else:
        doc.add_paragraph(f"本合同总价款为人民币{capital(amount)}（¥{amount:,.2f}），含税。")
        doc.add_paragraph("付款方式：合同签订后支付30%，验收合格后支付70%。")
    doc.add_heading("第三条 合同期限", 1)
    if i == 4:
        doc.add_paragraph("本合同自双方签字盖章之日起生效，长期有效，任何一方可提前三十日书面通知终止。")
    elif i == 9:
        doc.add_paragraph("本合同自双方签字盖章之日起生效。")
    else:
        doc.add_paragraph(f"本合同有效期自{fmt_date(signed, style)}起至{fmt_date(end, style)}止。")
    doc.add_heading("第四条 违约责任", 1)
    doc.add_paragraph("任何一方违反本合同约定，应向对方支付合同总价款百分之十的违约金。若违约金不足以弥补损失的，另行赔偿。")
    doc.add_paragraph("")
    t = doc.add_table(rows=3, cols=2)
    t.cell(0, 0).text, t.cell(0, 1).text = f"甲方：{client}（盖章）", "乙方：广州睿声达科技有限公司（盖章）"
    t.cell(1, 0).text, t.cell(1, 1).text = "授权代表：", "授权代表："
    t.cell(2, 0).text = t.cell(2, 1).text = f"签订日期：{fmt_date(signed, style)}"
    name = f"{no}_{client[:4]}_{subject}.docx"
    doc.save(folder / name)
    truth.append({"file": name.replace(".docx", ".pdf" if i in (2, 7, 10, 13) else ".docx"), "合同编号": no, "甲方": client, "金额": amount,
                  "签订日期": signed.isoformat(), "到期日": end.isoformat() if end else None})

pdfs = [folder / t["file"].replace(".pdf", ".docx") for t in truth if t["file"].endswith(".pdf")]
docx_to_pdf(pdfs)
for p in pdfs:
    p.unlink()
write_truth(__file__, {"contracts": truth})
print(len(truth), "contracts;", sorted(f.suffix for f in folder.iterdir()).count(".pdf"), "pdf; capital-only:", truth[6]["合同编号"], capital(truth[6]["金额"]))
