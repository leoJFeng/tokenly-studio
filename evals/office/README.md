# 办公评测集（docs/06 C8 第 7 条）

每个任务都是一个真实感的办公任务：数据故意带着真实世界的问题，有标准答案和自动核对。用来比较模型、比较提示词 / 工具改动，**改代码或换默认模型前后都要跑，分数下降不发版**。

## 任务（11 个）
| 任务 | 类别 | 考什么 |
|---|---|---|
| sales-dirty | 表格分析 | 12 个月工作表、合计行、文本数字、空金额、重复导出、区域名带空格、目标表缺一个区域 |
| bank-reconcile | 对账匹配 | GBK 编码 CSV、收支混在一起、付款晚 1–3 天、没付的报销、没报销的付款、同一人两张相同报销只付一次 |
| contracts-extract | 批量提取 | 14 份 Word / PDF 合同，日期三种写法、只有大写金额、没有到期日的必须留空 |
| survey | 表格分析 | UTF-8 BOM CSV、多选题、「9分」、城市写法不一、没填的不算进 NPS |
| store-quarterly | 表格分析 | 两行合并表头、合计行、Excel 日期序号、隐藏的旧工作表 |
| big-orders | 大文件 | 20 万行 / 14 MB CSV |
| roster-merge | 对账匹配 | 姓名全角 / 半角空格、同名王伟按部门区分、部门变动、外包人员 |
| weekly-report | 写作产出 | 会议纪要 + 数据写 Word 周报；报告里每个数字都要能在材料里找到 |
| pdf-research | 文档研究 | 读 PDF 答题并注明出处；材料里没有的必须说没有；两份报告口径不同 |
| broken-files | 文件格式 | 老格式 .xls、损坏文件、加密文件；合计必须说明不完整 |
| sales-deck | PPT 与报告 | 从原始数据做管理层汇报 PPT + Word；PPT 里的数字都要能追溯到正确结果 |

每个任务文件夹：`make.py` 造数据和标准答案（固定随机种子）、`files/` 用户的文件（大文件在 `files-big/`，不提交，运行时自动生成）、`truth.json` 标准答案、`task.json` 任务说明和对用户提问的回答规则、`check.py` 核对。

## 运行
评测直接测**产品代码**：`packages/office` 的 `OfficeAgent`（智能体、文件概览、数字核对、复核、PPT / 报告）在 `NodeSandbox`（Pyodide 跑在工作线程里）中运行。评测脚本只负责准备文件、按任务规则回答模型的提问、记录和核对。

准备（一次）：
- `npm run build:python -w @tokenly-studio/office`：构建离线 Python 环境（`packages/office/pyodide-dist/`，约 42 MB）
- 本机 Python 装有 pandas、openpyxl（核对脚本用）；造数据还要 `pip install --target evals/office/.pylibs python-docx`，PDF / xls / 加密文件用本机 Word / Excel 生成（已生成的文件提交在仓库里，一般不用重新造）
- FTokenly 本地 New API 在跑、渠道是启用的（脚本临时建一把 key，跑完删除）。注意本地 `UPSTREAM_MONTHLY_BUDGET_USD`：一轮 4 个模型约 $2

```
node --experimental-transform-types --no-warnings evals/office/run.mjs --models gpt-6.1-terra,deepseek-v4-flash --parallel 4
node --experimental-transform-types --no-warnings evals/office/run.mjs --models deepseek-v4-flash --tasks sales-dirty,survey --variant no-guard
node evals/office/recheck.mjs evals/office/runs/<run>      # 改了 check.py 后重新核对已有结果（不调模型）
python evals/office/lib/selftest.py                          # 改了 make.py / check.py 后：标准答案喂给核对脚本必须全过
node --experimental-transform-types --no-warnings evals/office/harness/overview-test.mjs sales-dirty   # 看系统给模型的文件概览
```

结果在 `runs/<时间>-<variant>/`：`scorecard.md` 成绩单、`results.json`，每个模型 / 任务一个文件夹（`transcript.json` 全过程、`outputs/` 产出、`checks.json` 核对明细、`overview.txt` 文件概览、`spec-N.json` PPT 内容、`metrics.json` 步数 / 费用 / 提问 / 数字核对）。

## 变体
- `product`（默认）：产品现在的做法。
- `no-overview` / `no-guard`：去掉文件概览 / 数字核对，用来衡量每一部分的作用。
- 历史：`v1`（docs/07 实验的提示词）和第一版 `v2` 的结果在 `runs/` 里，数字见 docs/08。

## 加新任务
建文件夹，写 `make.py`（固定种子，写 `files/` 和 `truth.json`）、`task.json`、`check.py`（用 `lib/common.py` 的 `Checks`；会改变结论的检查设 `critical=True`），在 `lib/selftest.py` 里加上「完美答案」，跑一遍 selftest。
