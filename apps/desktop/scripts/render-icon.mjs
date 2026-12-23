// Renders build/icon.svg (the Tokenly website logo) to PNGs with Electron's own Chromium, drawing onto a
// canvas of exact pixel size (independent of the screen's DPI scaling), transparent outside the rounded square.
// Usage: npx electron scripts/render-icon.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow } from "electron";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "build");
const svg = fs.readFileSync(path.join(dir, "icon.svg"), "utf8");

app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: false });
  await w.loadURL("data:text/html,<html><body></body></html>");
  const src = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
  for (const size of [1024, 256, 32]) {
    const dataUrl = await w.webContents.executeJavaScript(`new Promise((ok, bad) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement("canvas");
        c.width = c.height = ${size};
        c.getContext("2d").drawImage(img, 0, 0, ${size}, ${size});
        ok(c.toDataURL("image/png"));
      };
      img.onerror = bad;
      img.src = ${JSON.stringify(src)};
    })`);
    const file = size === 1024 ? "icon.png" : `icon-${size}.png`;
    fs.writeFileSync(path.join(dir, file), Buffer.from(dataUrl.split(",")[1], "base64"));
    console.log(file, size);
  }
  app.quit();
});
