// Makes the public open-source repository (docs/26 step 2): the tracked files of apps/, packages/,
// evals/, scripts/ and the root files, copied into a new folder as a fresh git repository with one
// commit. docs/, integrations/ and spike/ stay private; nothing is pushed.
// Usage: node scripts/export-public.mjs <empty or new folder> --author "Name <email>"
// The author is asked for on purpose: the commit is public, so not whatever personal address git has.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.resolve(process.argv[2] ?? "");
const author = process.argv[process.argv.indexOf("--author") + 1];
if (!process.argv[2] || process.argv.indexOf("--author") < 2 || !/^[^<>]+ <[^<>@\s]+@[^<>\s]+>$/.test(author ?? "")) throw new Error('usage: node scripts/export-public.mjs <folder> --author "Name <email>"');
if (fs.existsSync(out) && fs.readdirSync(out).length) throw new Error(`${out} is not empty`);
if (out.startsWith(repo + path.sep)) throw new Error("the folder must be outside this repository");

const PUBLIC_DIRS = ["apps/", "packages/", "evals/", "scripts/"];
const ROOT_FILES = ["LICENSE", "NOTICE", "README.md", "README.en.md", "CONTRIBUTING.md", "SECURITY.md", "PRIVACY.md", "package.json", "package-lock.json", "tsconfig.base.json", ".gitignore", ".gitattributes"];
const SKIP = [/(^|\/)__pycache__\//, /\.pyc$/];

const git = (args, cwd = repo) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 << 20 });
const tracked = git(["ls-files", "-z"]).split("\0").filter(Boolean);
const files = tracked.filter((f) => (PUBLIC_DIRS.some((d) => f.startsWith(d)) || ROOT_FILES.includes(f)) && !SKIP.some((r) => r.test(f)));
const missing = ROOT_FILES.filter((f) => !tracked.includes(f));
if (missing.length) throw new Error(`not committed yet: ${missing.join(", ")}`);

fs.mkdirSync(out, { recursive: true });
for (const f of files) {
  const to = path.join(out, f);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  // The committed file (HEAD), not the working copy: no uncommitted edits, line endings as in git.
  fs.writeFileSync(to, execFileSync("git", ["cat-file", "blob", `HEAD:${f}`], { cwd: repo, maxBuffer: 256 << 20 }));
}
// The private-only entry of .gitignore is not needed in public.
const gi = path.join(out, ".gitignore");
fs.writeFileSync(gi, fs.readFileSync(gi, "utf8").split("\n").filter((l) => l.trim() !== "store-review-account.txt").join("\n"));

const version = JSON.parse(fs.readFileSync(path.join(repo, "apps/desktop/package.json"), "utf8")).version;
git(["init", "-q", "-b", "main"], out);
git(["add", "-A"], out);
// Author and committer both: the committer would otherwise be git's own setting.
const [, name, email] = /^(.+) <(.+)>$/.exec(author);
execFileSync("git", ["commit", "-q", "-m", `Tokenly Studio ${version}\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`], {
  cwd: out,
  env: { ...process.env, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email },
});
console.log(`${files.length} files → ${out} (branch main, one commit). Nothing pushed.`);
