// Renders the Microsoft Store (MSIX / appx) tile images from build/icon.svg into build/appx/, plus the
// 300×300 logo for the Store listing (store/), with Electron's own Chromium at exact pixel sizes.
// Usage: node ../../node_modules/electron/cli.js scripts/render-appx.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow } from "electron";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const svg = fs.readFileSync(path.join(root, "build", "icon.svg"), "utf8");
const appx = path.join(root, "build", "appx");
const store = path.join(root, "store");
fs.mkdirSync(appx, { recursive: true });
fs.mkdirSync(store, { recursive: true });

// [file, width, height, icon size as a share of the shorter side]
const ASSETS = [
  [path.join(appx, "StoreLogo.png"), 50, 50, 1],
  [path.join(appx, "Square44x44Logo.png"), 44, 44, 1],
  [path.join(appx, "Square150x150Logo.png"), 150, 150, 0.66],
  [path.join(appx, "Wide310x150Logo.png"), 310, 150, 0.66],
  [path.join(appx, "LargeTile.png"), 310, 310, 0.6],
  [path.join(appx, "SmallTile.png"), 71, 71, 0.8],
  [path.join(store, "logo-300.png"), 300, 300, 1],
  // Taskbar / Start list / Alt+Tab icons. Without the "unplated" variants Windows draws the 44×44 logo
  // on a plate filled with the user's accent colour (a red frame on a red-accent PC) — 0.5.0 fix.
  ...[16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 256].flatMap((n) => [
    [path.join(appx, `Square44x44Logo.targetsize-${n}.png`), n, n, 1],
    [path.join(appx, `Square44x44Logo.targetsize-${n}_altform-unplated.png`), n, n, 1],
    [path.join(appx, `Square44x44Logo.targetsize-${n}_altform-lightunplated.png`), n, n, 1],
  ]),
];

app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: false });
  await w.loadURL("data:text/html,<html><body></body></html>");
  const src = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
  for (const [file, width, height, share] of ASSETS) {
    const dataUrl = await w.webContents.executeJavaScript(`new Promise((ok, bad) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement("canvas");
        c.width = ${width}; c.height = ${height};
        const s = Math.round(Math.min(${width}, ${height}) * ${share});
        c.getContext("2d").drawImage(img, Math.round((${width} - s) / 2), Math.round((${height} - s) / 2), s, s);
        ok(c.toDataURL("image/png"));
      };
      img.onerror = bad;
      img.src = ${JSON.stringify(src)};
    })`);
    fs.writeFileSync(file, Buffer.from(dataUrl.split(",")[1], "base64"));
    console.log(path.relative(root, file), `${width}x${height}`);
  }
  app.quit();
});
