#!/usr/bin/env node
// Tokenly Studio command line. Installed packages run the bundled build (dist/tokenly.js);
// inside the source repo (no dist yet) Node runs the TypeScript sources directly.
import fs from "node:fs";

const [major] = process.versions.node.split(".").map(Number);
if (major < 20) {
  console.error(`Tokenly Studio 需要 Node.js 20 或更高版本（当前 ${process.version}）。请到 https://nodejs.org 安装新版本。`);
  process.exit(1);
}
const built = new URL("../dist/tokenly.js", import.meta.url);
const { main } = await import(fs.existsSync(built) ? built.href : "../src/main.ts");
main().catch((e) => {
  console.error(e?.message ?? e);
  process.exit(1);
});
