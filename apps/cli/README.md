# Tokenly Studio 命令行

开源的 AI 编程助手和对话，在终端里用。模型可以来自 [Tokenly](https://viptokenly.com) 账号（费用从余额按用量扣），也可以来自你在桌面版「服务商」里添加的其他平台（OpenAI、DeepSeek、千问、ChatGPT 订阅等，命令行共用这些设置，不需要登录 Tokenly）。

源码：Apache-2.0 许可证。

## 安装
需要 Node.js 20 或更高版本。
```bash
npm install -g tokenly-studio
```
安装后在任意终端输入 `tokenly` 即可（npm 会自动把命令加入 PATH；如果提示找不到命令，重开一个终端窗口）。

> Windows PowerShell 如果提示「无法加载文件 …tokenly.ps1，因为在此系统上禁止运行脚本」，执行一次
> `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`，或者改用 `tokenly.cmd`（命令提示符 cmd 里直接 `tokenly` 也可以）。

## 登录
```bash
tokenly login          # 打开浏览器，核对登录码后点「允许」
tokenly status         # 查看账号、余额、本月消费
tokenly logout
```
也可以用已有的 API key：`tokenly login --key`。登录信息保存在系统凭据库（Windows 凭据管理器 / macOS 钥匙串），不写明文文件。

## 编程助手
在项目文件夹里运行：
```bash
cd 你的项目
tokenly                         # 交互模式
tokenly "给 utils 加单元测试"     # 直接开始一个任务
tokenly exec "任务" --yes        # 非交互（脚本用）
```
- 助手只能读写当前文件夹；改动以对比显示，`/undo` 撤销上一步，`/undo all` 全部还原。
- 权限 `--mode read-only | ask | auto`：只读 / 运行命令前询问（默认）/ 自动（危险命令仍会询问）。
- 默认模型 GPT-6.1 Sol，`-m deepseek-v4-flash` 等可换；`--budget 2` 设单次会话费用上限（默认 $1）。
- 项目根目录的 `AGENTS.md` 会被自动读取，可以写项目约定。
- 会话只保存在本机（加密），`tokenly sessions` 查看、`tokenly resume --last` 继续。

交互模式内输入 `/` 会弹出命令菜单（和 Claude Code 一样）：继续打字筛选，↑ ↓ 选择，Tab 或回车确认，Esc 关闭。
`/model ` 后面会列出所有模型和价格，`/mode ` 后面列出三种权限，不用记 ID。
命令：`/model` `/mode` `/web` `/compact` `/cost` `/undo` `/new` `/help` `/exit`。

## 对话
```bash
tokenly chat
```
同样输入 `/` 弹出命令菜单：`/model` `/web` `/new` `/help` `/exit`；用浏览器登录时，对话与网页 Playground 同步（`/history`、`/open 编号`）。
