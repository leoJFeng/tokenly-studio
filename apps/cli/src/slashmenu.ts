/**
 * Slash-command menu for the interactive prompt (docs/03, 2026-11-26): typing "/" lists the commands
 * under the prompt with what they do, narrowed as you type; ↑ ↓ choose, Tab or Enter take the choice,
 * Esc closes it. After "/model " (or another command with choices) the choices are listed the same way.
 *
 * Hooks into the readline interface's key handling (`_ttyWrite`, as `_writeToOutput` is used for the
 * secret prompt), so history, editing and Ctrl+C stay readline's own.
 */
import type readline from "node:readline";
import pc from "picocolors";

export type SlashChoice = { value: string; desc?: string };
export type SlashCommand = {
  name: string;
  desc: string;
  /** "required": Enter on the bare command completes "/name " and waits for the argument. */
  arg?: "required" | "optional";
  /** Shown after "/name ", e.g. the models. */
  choices?: () => SlashChoice[];
};

type Key = { name?: string; ctrl?: boolean; meta?: boolean; shift?: boolean; sequence?: string };
type Rl = readline.Interface & {
  line: string;
  cursor: number;
  _ttyWrite: (s: string | undefined, key: Key) => void;
  _refreshLine: () => void;
  getCursorPos: () => { rows: number; cols: number };
  output: NodeJS.WritableStream;
};
type Item = { label: string; desc: string; fill: string; submit: boolean };

const MAX_ROWS = 8;

/** What the menu offers for the current line (empty: no menu). */
export function slashItems(line: string, commands: SlashCommand[]): Item[] {
  if (!line.startsWith("/")) return [];
  const sub = /^\/(\S+) (\S*)$/.exec(line);
  if (sub) {
    const c = commands.find((x) => x.name === sub[1]);
    if (!c?.choices) return [];
    const q = sub[2].toLowerCase();
    return c.choices()
      .filter((x) => x.value.toLowerCase().includes(q))
      .sort((a, b) => Number(!a.value.toLowerCase().startsWith(q)) - Number(!b.value.toLowerCase().startsWith(q)))
      .map((x) => ({ label: x.value, desc: x.desc ?? "", fill: `/${c.name} ${x.value}`, submit: true }));
  }
  if (/\s/.test(line)) return [];
  const q = line.slice(1).toLowerCase();
  return commands
    .filter((c) => c.name.includes(q))
    .sort((a, b) => Number(!a.name.startsWith(q)) - Number(!b.name.startsWith(q)))
    .map((c) => ({
      label: `/${c.name}${c.arg === "required" ? " <…>" : c.arg === "optional" ? " [ … ]" : ""}`,
      desc: c.desc,
      fill: c.arg === "required" || (c.choices && c.arg !== "optional") ? `/${c.name} ` : `/${c.name}`,
      submit: !(c.arg === "required" || (c.choices && c.arg !== "optional")),
    }));
}

/** Adds the menu to a terminal readline interface. Returns a function that removes it. */
export function attachSlashMenu(rlIn: readline.Interface, commands: () => SlashCommand[]): () => void {
  const rl = rlIn as Rl;
  if (typeof rl._ttyWrite !== "function") return () => {};
  const orig = rl._ttyWrite;
  const w = (s: string) => rl.output.write(s);
  let sel = 0;
  let shown = 0; // menu rows on screen under the prompt
  let closedFor: string | null = null; // Esc: stay closed until the line changes

  const back = (rows: number) => {
    // From the line under the menu's top back to the cursor's place on the prompt line.
    const { cols } = rl.getCursorPos();
    w(`\x1b[${rows}A\r${cols ? `\x1b[${cols}C` : ""}`);
  };
  const clear = () => {
    if (!shown) return;
    w("\n\r\x1b[J");
    back(1);
    shown = 0;
  };
  const items = () => (closedFor === rl.line ? [] : slashItems(rl.line, commands()));
  const render = () => {
    clear();
    const list = items();
    if (!list.length) return;
    sel = Math.min(sel, list.length - 1);
    const start = Math.max(0, Math.min(sel - MAX_ROWS + 1, list.length - MAX_ROWS));
    const view = list.slice(start, start + MAX_ROWS);
    const width = Math.min(28, Math.max(...view.map((x) => x.label.length)) + 2);
    const cols = (rl.output as NodeJS.WriteStream).columns || 100;
    const rows = view.map((x, i) => {
      const on = start + i === sel;
      const text = `${on ? "›" : " "} ${x.label.padEnd(width)}${x.desc}`.slice(0, cols - 2);
      return on ? pc.cyan(text) : pc.dim(text);
    });
    if (list.length > view.length) rows.push(pc.dim(`  …共 ${list.length} 项，↑ ↓ 选择`));
    w(`\n\r\x1b[J${rows.join("\n\r")}`);
    shown = rows.length;
    back(shown);
  };
  const setLine = (s: string) => {
    rl.line = s;
    rl.cursor = s.length;
    rl._refreshLine();
  };

  rl._ttyWrite = function (s: string | undefined, key: Key = {}) {
    const list = items();
    if (list.length) {
      if (key.name === "up" || key.name === "down") {
        sel = (sel + (key.name === "up" ? list.length - 1 : 1)) % list.length;
        render();
        return;
      }
      if (key.name === "escape") {
        closedFor = rl.line;
        clear();
        return;
      }
      if (key.name === "tab" || (key.name === "return" && !key.meta && !key.shift)) {
        const pick = list[sel] ?? list[0];
        const exact = key.name === "return" && list.some((x) => x.fill === rl.line && x.submit);
        clear();
        sel = 0;
        if (exact || (key.name === "return" && rl.line === pick.fill)) return orig.call(rl, s, key);
        setLine(pick.fill);
        if (key.name === "return" && pick.submit) return orig.call(rl, s, key);
        render();
        return;
      }
    }
    if (key.name === "return") {
      clear();
      sel = 0;
      return orig.call(rl, s, key);
    }
    const before = rl.line;
    orig.call(rl, s, key);
    if (rl.line !== before) {
      sel = 0;
      closedFor = null;
    }
    render();
  };
  return () => {
    clear();
    rl._ttyWrite = orig;
  };
}
