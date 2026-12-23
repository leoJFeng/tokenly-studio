# 参与开发 / Contributing

感谢参与！Issue 和 Pull Request 用中文或英文都可以。 / Thanks for helping! Issues and pull requests are welcome in Chinese or English.

## 开始 / Getting started

```bash
npm install
npm test           # 不联网、不花钱 / no network, no spend
npm run typecheck
cd apps/desktop && npm run start
```

开发时设 `TOKENLY_HOME` 到一个单独的文件夹，避免动到你平时用的设置和 key。 / Point `TOKENLY_HOME` at a separate folder while developing.

## 提交前 / Before you open a pull request

- `npm test` 和 `npm run typecheck` 通过；桌面版改动再跑 `npx tsc -p apps/desktop --noEmit`。 / Tests and type checks pass.
- 新功能或修复带测试。测试用假服务器（见 `packages/core/test/fake-server.ts`），不要调用真实的付费接口。 / New behaviour comes with tests against fakes, never real paid APIs.
- 一个 PR 做一件事；说明为什么改、怎么验证的。 / One change per pull request, saying why and how it was checked.
- 不要提交 key、令牌或个人数据。 / Never commit keys, tokens or personal data.

## 新增服务商或搜索服务 / Adding a provider or search service

- 服务商预设在 `packages/core/src/providers.ts`（`PRESETS`），搜索服务在 `packages/core/src/search.ts`（`SEARCH_SERVICES`）。 / Presets live in `providers.ts`, search services in `search.ts`.
- 写明官方文档地址，并在测试里覆盖请求格式和返回解析。 / Link the official API docs and cover the request and reply in tests.

## 许可 / License

提交即表示你同意你的贡献按 [Apache-2.0](LICENSE) 授权。 / By contributing you agree your contribution is licensed under Apache-2.0.
