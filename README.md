# Tokenly Studio

开源的 AI 编程与办公助手：桌面版（Windows）和命令行 `tokenly`。用哪家的模型由你决定。

[English](README.en.md)

## 能做什么

- **编程**：在你选的本地文件夹里读代码、改文件、跑命令，每一步都能看到、能撤销。权限分四档：只读 / 询问 / 自动 / 全权。
- **办公**：分析 Excel、CSV、Word、PDF，整理数据，生成报表、Word 报告和 PPT。Python 在本机的沙箱（Pyodide）里运行，原文件只读，结果另存。
- **对话**：普通对话，可以联网搜索并附上出处。
- **创作**：生成图片和视频；「P图」：上传一张图，用文字描述要怎么改；也可以接本机或自建的 ComfyUI 工作流。
- **多窗口**：同时开几个窗口，各用各的模型、各在各的文件夹里干活（Ctrl+Shift+N）。

## 模型从哪里来

第一次打开时选一个，之后可以在「服务商」里随时添加更多，几家可以同时用：

| 方式 | 说明 |
|---|---|
| **Tokenly** | 一个账号用 GPT、Claude、Gemini、千问等主流模型，自带联网搜索，按用量扣余额；对话与网页同步。 |
| **使用 ChatGPT 登录** | 用你的 ChatGPT 订阅（Go / Plus / Pro / Business）额度，不用 API key（OpenAI 的 Sign in with ChatGPT）。 |
| **自己的 API key** | OpenAI、Anthropic、Google Gemini、DeepSeek、阿里云百炼、千问 Token Plan、Kimi、智谱、硅基流动、火山方舟、OpenRouter，或任何 OpenAI / Anthropic 兼容接口；本机 Ollama。 |

**联网搜索**：模型自带搜索的（OpenAI、ChatGPT 订阅、Anthropic、千问）用它自己的；不带的，在「服务商 → 联网搜索」里按顺序配置搜索服务：Tokenly、Tavily、Brave、Exa、Serper、Jina、Perplexity、Firecrawl、Kagi、SerpApi、Google 可编程搜索、SearXNG（自建）、博查、智谱。

**隐私**：key 只加密保存在本机的系统凭据库（Windows 凭据管理器）里。请求直接从你的电脑发到你选的服务商，Studio 没有自己的服务器。详见 [PRIVACY.md](PRIVACY.md)。

> Claude 订阅和 Google AI Pro / Ultra 订阅不能这样登录：Anthropic 和 Google 都不允许第三方应用使用订阅额度。请改用它们的 API key。

## 安装

- Windows：在 [Releases](../../releases) 下载安装包，或在 Microsoft Store 搜索「Tokenly Studio」。
- 命令行：`npm install -g tokenly-studio`，然后运行 `tokenly`。命令行和桌面版共用登录、服务商和设置（`~/.tokenly`）。

## 从源码构建

需要 Node.js 22.18 或更高版本。

```bash
npm install
npm test                 # 全部测试，不联网、不花钱
npm run typecheck

# 办公模式的 Python 运行环境（只需一次，约 100 MB，从 Pyodide CDN 和 PyPI 下载）
npm run build:python -w @tokenly-studio/office

# 桌面版
cd apps/desktop
npm run start            # 开发运行
npm run dist             # 打 Windows 安装包，输出到 apps/desktop/release

# 命令行
npm run build -w tokenly-studio
node apps/cli/bin/tokenly.js
```

开发时可以用 `TOKENLY_HOME` 指定一个单独的数据目录，不影响你平时用的设置。

## 目录

```
apps/desktop      桌面版（Electron + React）
apps/cli          命令行 tokenly
packages/core     智能体、模型接口、服务商、联网搜索、会话
packages/office   办公模式：Python 沙箱、文件概览、数字核对、PPT / Word 渲染
evals/            编程和办公的评测任务
```

## 参与

欢迎提 Issue 和 Pull Request，见 [CONTRIBUTING.md](CONTRIBUTING.md)。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。

## 许可证

[Apache-2.0](LICENSE)。第三方组件见 [NOTICE](NOTICE)。「Tokenly」名称和图标不在许可范围内，分叉发布请换用自己的名字和图标。
