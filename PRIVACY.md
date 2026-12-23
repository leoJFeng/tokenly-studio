# 隐私说明 / Privacy

Tokenly Studio 是在你电脑上运行的程序，**没有自己的服务器，不收集使用数据，没有统计或埋点**。

## 存在你电脑上的

- **API key、登录令牌**：加密存在操作系统的凭据库（Windows 凭据管理器）里，不写进普通文件。
- **设置、会话记录、作品**：存在 `~/.tokenly`（Windows 是 `C:\Users\<你>\.tokenly`）。删掉这个文件夹就全部清除。
- **办公和编程的文件**：只读写你选的文件夹；办公模式不改原文件，结果另存到「Tokenly 输出」。

## 发出去的

只有你用到某项功能时，才直接从你的电脑发请求，发给你选的那一家：

| 你用了 | 发给谁 | 发什么 |
|---|---|---|
| 某个模型 | 这个模型所在的服务商（Tokenly、OpenAI、DeepSeek…） | 对话内容、助手读到的文件片段、工具结果 |
| 使用 ChatGPT 登录 | OpenAI（auth.openai.com、api.openai.com） | 登录授权、对话内容 |
| 联网搜索 | 你在「联网搜索」里排第一个能用的服务 | 搜索词、要读的网址 |
| 读网页 | 那个网站本身，或能读网页的搜索服务 | 网址 |
| 创作 | 生成图片 / 视频的服务商 | 提示词、你上传的图片 |
| 登录 Tokenly | Tokenly（viptokenly.com） | 登录、余额查询；用浏览器登录时对话会同步到网页 |

各服务商怎么处理这些数据，以它们自己的隐私政策为准。不登录 Tokenly 时，Studio 不会连接 Tokenly。

## English

Tokenly Studio runs on your computer. It has **no server of its own and collects no usage data or analytics**. Keys and sign-in tokens are kept encrypted in the operating system's credential store; settings, sessions and creations are in `~/.tokenly`. Requests go directly from your computer to the provider you chose, only when you use a feature that needs it: the model's provider for chats and agent work, OpenAI for Sign in with ChatGPT, your configured search service for web search, the image/video provider for creations, and Tokenly (viptokenly.com) only when you sign in to Tokenly. Each provider's own privacy policy applies to what it receives.
