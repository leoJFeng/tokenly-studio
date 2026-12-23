// ~/.tokenly/prefs.json: the CLI remembers the chat web search toggle.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("prefs: empty at first, remembered after saving, merged, and broken files ignored", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokenly-prefs-"));
  process.env.TOKENLY_HOME = home;
  const { loadPrefs, savePrefs } = await import("../src/prefs.ts");
  assert.deepEqual(loadPrefs(), {});
  assert.equal(loadPrefs().chatWeb ?? true, true, "web search is on by default");
  savePrefs({ chatWeb: false });
  assert.equal(loadPrefs().chatWeb, false);
  savePrefs({});
  assert.equal(loadPrefs().chatWeb, false, "other saves keep it");
  fs.writeFileSync(path.join(home, "prefs.json"), "{oops");
  assert.deepEqual(loadPrefs(), {});
  fs.rmSync(home, { recursive: true, force: true });
});
