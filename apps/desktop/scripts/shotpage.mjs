// Screenshots a web page with Electron (used to check the website's download page). Dev tool only.
// Usage: SHOT_URL=… SHOT_OUT=out.png [SHOT_WIDTH=1280] npx electron scripts/shotpage.mjs
import fs from "node:fs";
import { app, BrowserWindow } from "electron";

// Parameters come from the environment: Electron treats URL-looking arguments specially.
const url = process.env.SHOT_URL, out = process.env.SHOT_OUT, width = process.env.SHOT_WIDTH || "1280";
app.whenReady().then(async () => {
  const W = Number(width);
  const w = new BrowserWindow({ width: W, height: 900, show: false });
  console.log("loading", url);
  await w.loadURL(url).catch((e) => console.log("load error", e.message));
  await new Promise((r) => setTimeout(r, 2000));
  const h = await w.webContents.executeJavaScript("document.documentElement.scrollHeight");
  console.log("height", h);
  w.setContentSize(W, Math.min(h, 5000));
  // Scroll-triggered fade-ins (.reveal) never fire without scrolling: show them all for the capture.
  await w.webContents.executeJavaScript("document.querySelectorAll('.reveal').forEach((e) => e.classList.add('in'))");
  await new Promise((r) => setTimeout(r, 1500));
  const img = await w.webContents.capturePage();
  fs.writeFileSync(out, img.toPNG());
  console.log("saved", img.getSize());
  app.quit();
});
