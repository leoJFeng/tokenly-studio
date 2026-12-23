// Builds the Microsoft Store package (MSIX / .appx) of Tokenly Studio. The Store signs it on upload,
// so it is left unsigned here. The three identity values come from Partner Center
// (应用 → 产品管理 → 产品标识 / Product identity) after reserving the app name:
//   STORE_IDENTITY_NAME   Package/Identity/Name           e.g. 12345Tokenly.TokenlyStudio
//   STORE_PUBLISHER       Package/Identity/Publisher      e.g. CN=XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX
//   STORE_PUBLISHER_NAME  Package/Properties/PublisherDisplayName
// Without them it builds a package with test values (fine for checking the build, not for upload).
// Usage: npm run build && node scripts/dist-store.mjs
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Arch, build, Platform } from "electron-builder";

// The office mode's Python helpers must be the current ones in the packed pyodide-dist.
execFileSync(process.execPath, [fileURLToPath(new URL("../../../packages/office/scripts/sync-python.mjs", import.meta.url))], { stdio: "inherit" });

const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const real = !!(process.env.STORE_IDENTITY_NAME && process.env.STORE_PUBLISHER && process.env.STORE_PUBLISHER_NAME);
if (!real) console.warn("STORE_* not set: building with TEST identity values (not for upload)");

await build({
  targets: Platform.WINDOWS.createTarget(["appx"], Arch.x64),
  config: {
    ...pkg.build,
    appx: {
      identityName: process.env.STORE_IDENTITY_NAME || "TokenlyTest.TokenlyStudio",
      publisher: process.env.STORE_PUBLISHER || "CN=TokenlyTest",
      publisherDisplayName: process.env.STORE_PUBLISHER_NAME || "Tokenly (test)",
      displayName: "Tokenly Studio",
      applicationId: "TokenlyStudio",
      backgroundColor: "transparent",
      languages: ["zh-CN", "en-US"],
      showNameOnTiles: false,
      // Electron 45 needs Windows 10 1809 or later.
      minVersion: "10.0.17763.0",
      maxVersionTested: "10.0.26100.0",
      artifactName: `TokenlyStudio-${pkg.version}${real ? "" : "-TEST"}.appx`,
      // Kept as a file so the manifest can be checked in review; no restricted capability beyond runFullTrust (docs/23).
      customManifestPath: "build/appxmanifest.xml",
    },
  },
});
