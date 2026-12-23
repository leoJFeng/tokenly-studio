/**
 * Small personal settings the CLI remembers between runs: ~/.tokenly/prefs.json.
 * (The desktop app keeps its own in the window's localStorage.)
 */
import fs from "node:fs";
import path from "node:path";
import { STUDIO_HOME } from "./context.ts";

export type Prefs = {
  /** Web search in chat; on unless the user turned it off last time. */
  chatWeb?: boolean;
  /** Web search in the coding agent; on unless the user turned it off last time (docs/06 B). */
  codeWeb?: boolean;
};

const file = () => path.join(STUDIO_HOME(), "prefs.json");

export function loadPrefs(): Prefs {
  try {
    const p = JSON.parse(fs.readFileSync(file(), "utf8"));
    return p && typeof p === "object" ? (p as Prefs) : {};
  } catch {
    return {};
  }
}

/** Merges `patch` into the stored settings; never throws (settings are a convenience). */
export function savePrefs(patch: Prefs) {
  try {
    fs.mkdirSync(STUDIO_HOME(), { recursive: true });
    fs.writeFileSync(file(), JSON.stringify({ ...loadPrefs(), ...patch }, null, 2));
  } catch {}
}
