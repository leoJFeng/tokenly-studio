# 安全问题报告 / Security

发现安全问题（例如 key 泄露、绕过权限档位执行命令、读写到所选文件夹以外的文件、沙箱逃逸），**请不要公开提 Issue**。请在本仓库的 **Security → Report a vulnerability** 私下报告，写清楚复现步骤、影响的版本和你看到的结果。我们会尽快回复，修好并发布新版本后再公开细节。

If you find a security problem (leaked keys, commands run past the permission level, files read or written outside the chosen folder, a sandbox escape), **please do not open a public issue**. Report it privately via **Security → Report a vulnerability** in this repository, with steps to reproduce, the affected version and what you observed. We will reply as soon as we can and publish details after a fixed release.

## 范围 / Scope

- 桌面版、命令行和 `packages/` 里的代码。 / The desktop app, the CLI and the code in `packages/`.
- 第三方服务商自身的问题请报告给对应服务商。 / Issues in a third-party provider's own service belong to that provider.
