// Formula delimiters for remark-math (docs/14), kept apart from Markdown.tsx so tests can load it.

/**
 * Outside code: \[…\] and \(…\) (what GPT writes) become $$…$$, which remark-math reads; a $ before a number
 * that is not a formula (「$0.05 到 $0.10」) is kept as a dollar sign.
 */
export function mathDelimiters(md: string): string {
  return md
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/)
    .map((part, k) => {
      if (k % 2) return part; // code
      return part
        .replace(/\\\[([\s\S]+?)\\\]/g, (_, f: string) => `\n$$\n${f.trim()}\n$$\n`)
        .replace(/^[ \t]*\$\$([^\n$]+?)\$\$[ \t]*$/gm, (_, f: string) => `$$\n${f.trim()}\n$$`) // alone on its line: a display formula
        .replace(/\\\(([\s\S]+?)\\\)/g, (_, f: string) => `$$${f.trim()}$$`)
        .split("\n")
        .map(escapeMoney)
        .join("\n");
    })
    .join("");
}

/** On one line: a lone $ before a digit is money unless it opens a formula ($2^n$: math signs, then a closing $). */
function escapeMoney(line: string): string {
  let out = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\") {
      out += line.slice(i, i + 2);
      i++;
      continue;
    }
    if (ch !== "$") {
      out += ch;
      continue;
    }
    if (line[i + 1] === "$") {
      // $$…$$: copy through the closing pair untouched
      const end = line.indexOf("$$", i + 2);
      const stop = end < 0 ? line.length : end + 2;
      out += line.slice(i, stop);
      i = stop - 1;
      continue;
    }
    const close = line.indexOf("$", i + 1);
    const inner = close < 0 ? "" : line.slice(i + 1, close);
    if (/^\d/.test(line.slice(i + 1)) && !(close > 0 && /[\\^_{}=]/.test(inner))) {
      out += "\\$";
      continue;
    }
    // a formula: copy it whole so its own $ is not looked at again
    const stop = close < 0 ? i + 1 : close + 1;
    out += line.slice(i, stop);
    i = stop - 1;
  }
  return out;
}
