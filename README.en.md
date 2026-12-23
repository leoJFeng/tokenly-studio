# Tokenly Studio

An open-source AI assistant for coding and office work: a Windows desktop app and the `tokenly` command line. You choose whose models it uses.

[中文](README.md)

## What it does

- **Code**: reads code, edits files and runs commands in a local folder you pick; every step is shown and can be undone. Four permission levels: read-only / ask / auto / full.
- **Office**: analyses Excel, CSV, Word and PDF files, cleans up data, and produces spreadsheets, Word reports and slide decks. Python runs in a local sandbox (Pyodide); source files stay read-only and results are saved separately.
- **Chat**: plain chat, with optional web search and cited sources.
- **Create**: pictures and videos; edit a picture by describing the change; or run your own ComfyUI workflows.
- **Several windows** at once, each with its own model and folder (Ctrl+Shift+N).

## Where the models come from

Pick one on first start and add more under *Providers* at any time; several can be used side by side:

| Option | Notes |
|---|---|
| **Tokenly** | One account for GPT, Claude, Gemini, Qwen and other major models, with built-in web search, billed by usage; chats sync with the web. |
| **Sign in with ChatGPT** | Uses your ChatGPT plan (Go / Plus / Pro / Business) instead of an API key. |
| **Your own API key** | OpenAI, Anthropic, Google Gemini, DeepSeek, Alibaba Model Studio, Kimi, Zhipu, SiliconFlow, Volcano Ark, OpenRouter, any OpenAI- or Anthropic-compatible endpoint, or local Ollama. |

**Web search**: models with their own search (OpenAI, ChatGPT plans, Anthropic, Qwen) use it; for the others, set up search services in order under *Providers → Web search*: Tokenly, Tavily, Brave, Exa, Serper, Jina, Perplexity, Firecrawl, Kagi, SerpApi, Google Programmable Search, SearXNG (self-hosted), Bocha, Zhipu.

**Privacy**: keys are stored encrypted in the operating system's credential store only. Requests go straight from your computer to the provider you chose; Studio has no server of its own. See [PRIVACY.md](PRIVACY.md).

> Claude and Google AI Pro / Ultra subscriptions cannot be used this way: Anthropic and Google do not allow third-party apps to use subscription allowances. Use their API keys instead.

## Install

- Windows: download the installer from [Releases](../../releases), or get "Tokenly Studio" from the Microsoft Store.
- CLI: `npm install -g tokenly-studio`, then run `tokenly`. The CLI shares sign-ins, providers and settings with the desktop app (`~/.tokenly`).

## Build from source

Node.js 22.18 or later.

```bash
npm install
npm test                 # all tests; no network, no spend
npm run typecheck

# Python runtime for the office mode (once; about 100 MB from the Pyodide CDN and PyPI)
npm run build:python -w @tokenly-studio/office

# Desktop
cd apps/desktop
npm run start            # run in development
npm run dist             # Windows installer in apps/desktop/release

# CLI
npm run build -w tokenly-studio
node apps/cli/bin/tokenly.js
```

Set `TOKENLY_HOME` to a separate folder while developing to keep your everyday settings apart.

## Layout

```
apps/desktop      desktop app (Electron + React)
apps/cli          the tokenly command line
packages/core     agent, model APIs, providers, web search, sessions
packages/office   office mode: Python sandbox, file overview, number checks, PPT / Word rendering
evals/            coding and office evaluation tasks
```

## Contributing

Issues and pull requests are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately as described in [SECURITY.md](SECURITY.md).

## License

[Apache-2.0](LICENSE); third-party components in [NOTICE](NOTICE). The "Tokenly" name and icon are not covered by the license: forks should use their own.
