#!/usr/bin/env node
// dead-code-finder scanner. Read-only: it never edits, deletes or commits project files.
// It writes only to <git dir>/dead-code-finder/ (never committed).
//
// Usage: node scan.mjs [--root <dir>] [--min-lines <n>] [--no-save]
// Prints a JSON summary on stdout; the full results go to latest.json next to the report.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const KNIP = process.env.DEAD_CODE_FINDER_KNIP || "knip@6";
const IGNORE_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", ".next", ".nuxt", ".svelte-kit", ".turbo",
  "coverage", "test-results", "playwright-report", "blob-report", ".cache", ".vercel", ".output",
  "vendor", "tmp", ".idea", ".vscode",
]);
const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|vue|svelte)$/;
const TEXT_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|vue|svelte|json|ya?ml|sh|bat|cmd|ps1|toml|html|md)$|(^|\/)(Dockerfile|Procfile|Makefile)$/;
const TEST_PATH = /(^|\/)(__tests__|__mocks__|tests?|e2e|cypress|stories|fixtures|mocks?)\/|\.(test|spec|stories|story)\.[a-z]+$/i;
const NODE_BUILTINS = new Set(["fs", "path", "crypto", "http", "https", "os", "util", "events", "stream", "child_process", "url", "querystring", "zlib", "buffer", "assert", "net", "tls", "dns", "readline", "timers", "process"]);
const LEFTOVER_NAME = /(^|[_\-. ])(old|backup|bak|copy|new|temp|tmp|unused|deprecated|legacy|v\d+)$/i;
const GENERIC_NAMES = new Set(["index", "page", "layout", "route", "utils", "util", "types", "type", "config", "constants", "helpers", "helper", "main", "app", "styles", "style", "loading", "error", "not-found", "template", "default"]);

// ---------- args ----------
const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : def;
};
const flag = (name) => argv.includes(name);

const git = (args, cwd) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
};

const startDir = path.resolve(arg("--root", process.cwd()));
const repoRoot = path.resolve(git(["rev-parse", "--show-toplevel"], startDir) || startDir);
const gitDirRaw = git(["rev-parse", "--git-dir"], repoRoot);
const stateDir = gitDirRaw
  ? path.join(path.resolve(repoRoot, gitDirRaw), "dead-code-finder")
  : path.join(repoRoot, ".dead-code-finder");
const warnings = [];
if (!gitDirRaw) warnings.push("Not a git repository: results are saved in .dead-code-finder/ in the project folder (add it to .gitignore).");

const posix = (p) => p.split(path.sep).join("/");
const rel = (abs) => posix(path.relative(repoRoot, abs));

// ---------- config ----------
let config = {};
const configPath = path.join(repoRoot, ".dead-code-finder.json");
if (fs.existsSync(configPath)) {
  try { config = JSON.parse(fs.readFileSync(configPath, "utf8")); }
  catch (e) { warnings.push(`.dead-code-finder.json could not be read (${e.message}); running without it.`); }
}
const minLines = Number(arg("--min-lines", config.commentedBlockMinLines || 10));

// ---------- glob helper ----------
function globToRegex(glob, anchored = true) {
  let g = glob.trim().replace(/^\.\//, "");
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        i++;
        if (g[i + 1] === "/") { i++; re += "(?:.*/)?"; } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") {
      const end = g.indexOf("}", i);
      if (end > i) { re += "(?:" + g.slice(i + 1, end).split(",").map(escapeRe).join("|") + ")"; i = end; }
      else re += "\\{";
    } else re += escapeRe(c);
  }
  return new RegExp((anchored ? "^" : "(?:^|/)") + re + "$");
}
function escapeRe(s) { return s.replace(/[.+^${}()|[\]\\*?]/g, "\\$&"); }
const ignoreRes = (config.ignore || []).map((g) => globToRegex(g));
const handRules = (config.checkByHand || []).map((r) => ({ re: globToRegex(r.pattern), reason: r.reason || `listed in .dead-code-finder.json (${r.pattern})` }));
const ignorePackages = new Set(config.ignorePackages || []);

// ---------- file walk ----------
function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (IGNORE_DIRS.has(e.name) || e.name.startsWith(".build")) continue;
      walk(path.join(dir, e.name), out);
    } else if (e.isFile()) out.push(path.join(dir, e.name));
  }
  return out;
}
const allFiles = walk(repoRoot).map(rel);
const textCache = new Map();
function readText(relPath) {
  if (textCache.has(relPath)) return textCache.get(relPath);
  let t = null;
  try {
    const abs = path.join(repoRoot, relPath);
    if (fs.statSync(abs).size <= 1_000_000) t = fs.readFileSync(abs, "utf8");
  } catch { /* unreadable */ }
  textCache.set(relPath, t);
  return t;
}
const textFiles = allFiles.filter((f) => TEXT_EXT.test(f) && !/package-lock\.json$|yarn\.lock$|pnpm-lock\.yaml$/.test(f));
const sourceFiles = allFiles.filter((f) => SOURCE_EXT.test(f) && !/\.d\.ts$/.test(f));

// ---------- apps ----------
function findApps() {
  if (Array.isArray(config.apps) && config.apps.length) return config.apps.map((a) => posix(a).replace(/\/$/, ""));
  const pkgs = allFiles.filter((f) => /(^|\/)package\.json$/.test(f) && f.split("/").length <= 4);
  const rootPkg = pkgs.includes("package.json") ? JSON.parse(readText("package.json") || "{}") : null;
  if (rootPkg && rootPkg.workspaces) return [""];
  const apps = [];
  for (const p of pkgs) {
    const dir = p === "package.json" ? "" : p.slice(0, -"/package.json".length);
    const hasSource = sourceFiles.some((f) => (dir === "" || f.startsWith(dir + "/")) && !/\.config\.[a-z]+$/.test(f));
    if (hasSource) apps.push(dir);
  }
  // a root app plus nested apps: knip at the root would also scan the nested ones, so keep the root
  // only when it has source of its own outside the nested apps.
  if (apps.includes("") && apps.length > 1) {
    const nested = apps.filter((a) => a);
    const ownSource = sourceFiles.some((f) => !nested.some((a) => f.startsWith(a + "/")) && !/\.config\.[a-z]+$/.test(f));
    if (!ownSource) apps.splice(apps.indexOf(""), 1);
  }
  return apps;
}
const apps = findApps();

// ---------- knip ----------
const KIND_GROUP = {
  files: "file",
  exports: "export", types: "export", nsExports: "export", nsTypes: "export", namespaceMembers: "export",
  enumMembers: "export", classMembers: "export",
  duplicates: "other",
  dependencies: "package", devDependencies: "package", optionalPeerDependencies: "package",
  unlisted: "other", unresolved: "other", binaries: "other",
};
const KIND_LABEL = {
  exports: "export", types: "type", nsExports: "namespace export", nsTypes: "namespace type", namespaceMembers: "namespace member",
  enumMembers: "enum member", classMembers: "class member", duplicates: "exported twice",
  dependencies: "dependency", devDependencies: "devDependency", optionalPeerDependencies: "optional peer dependency",
  unlisted: "used but missing from package.json", unresolved: "import that cannot be resolved", binaries: "command not in package.json",
};

function runKnip(app) {
  const cwd = path.join(repoRoot, app);
  const cmd = `npx -y ${KNIP} --reporter json --no-progress --no-exit-code`;
  const r = spawnSync(cmd, { cwd, shell: true, encoding: "utf8", maxBuffer: 512 * 1024 * 1024, timeout: 15 * 60 * 1000 });
  const out = r.stdout || "";
  const start = out.indexOf('{"');
  if (start < 0) {
    const tail = (r.stderr || out || String(r.error || "")).trim().split("\n").slice(-12).join("\n");
    return { error: `knip did not return results (exit ${r.status}).\n${tail}` };
  }
  try { return { json: JSON.parse(out.slice(start)) }; }
  catch (e) { return { error: `knip output could not be read: ${e.message}` }; }
}

const items = [];
const appErrors = {};
for (const app of apps) {
  process.stderr.write(`dead-code-finder: scanning ${app || "(repo root)"} with ${KNIP}...\n`);
  const { json, error } = runKnip(app);
  if (error) { appErrors[app] = error; continue; }
  const installed = fs.existsSync(path.join(repoRoot, app, "node_modules")) || fs.existsSync(path.join(repoRoot, "node_modules"));
  if (!installed) warnings.push(`${app || "The project"} has no node_modules, so its package results were skipped (they would be wrong). Run npm install there to include them.`);
  for (const issue of json.issues || []) {
    const filePath = posix(path.posix.join(app, posix(issue.file)));
    for (const [kind, list] of Object.entries(issue)) {
      if (!Array.isArray(list) || !list.length || !(kind in KIND_GROUP)) continue;
      if (!installed && (KIND_GROUP[kind] === "package" || kind === "binaries" || kind === "unlisted")) continue;
      for (const x of list) {
        const name = Array.isArray(x) ? x.map((y) => y.name).join(" = ") : (x.name ?? x.symbol ?? "");
        const parent = Array.isArray(x) ? undefined : (x.parentSymbol || x.namespace);
        const line = Array.isArray(x) ? x[0]?.line : x.line;
        if (kind === "files") {
          items.push({ app, kind: "files", group: "file", path: filePath, name: "" });
        } else {
          items.push({ app, kind, group: KIND_GROUP[kind], path: filePath, name: parent ? `${parent}.${name}` : name, line });
        }
      }
    }
  }
}

// ---------- reference evidence for "check by hand" ----------
// 1. glob strings in code and config (e.g. TypeORM entities: ["src/entities/**/*.entity.ts"])
const globsFound = [];
const STRING_RE = /(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g;
// Files whose patterns say what to compile, lint or style, not what to load at run time.
const SCOPE_CONFIG = /(^|\/)(tsconfig[^/]*|jsconfig[^/]*|\.eslintrc[^/]*|eslint\.config\.[a-z]+|tailwind\.config\.[a-z]+|postcss\.config\.[a-z]+|\.prettier[^/]*|prettier\.config\.[a-z]+|jest[^/]*\.config\.[a-z]+|vitest\.config\.[a-z]+|playwright\.config\.[a-z]+|knip\.jsonc?|\.gitignore|\.dockerignore|\.npmignore|[^/]*\.md|package\.json)$/;
const appOf = (f) => apps.filter((a) => a === "" || f === a || f.startsWith(a + "/")).sort((x, y) => y.length - x.length)[0] ?? "";
// A catch-all pattern (src/**/*, **/*.{ts,tsx}) matches every file, so it says nothing about one file.
function isCatchAll(glob) {
  const last = glob.split("/").pop().replace(/\{[^}]*\}/g, "").replace(/\.[A-Za-z0-9*]+$/, "");
  return last.replace(/[^A-Za-z]/g, "").length < 3;
}
for (const f of textFiles) {
  if (SCOPE_CONFIG.test(f)) continue;
  const t = readText(f);
  if (!t || !t.includes("*")) continue;
  const lines = t.split("\n");
  lines.forEach((ln, i) => {
    if (!ln.includes("*")) return;
    for (const m of ln.matchAll(STRING_RE)) {
      let s = m[2].replace(/\$\{[^}]*\}/g, "*");
      if (!s.includes("*") || s.length > 200 || /\s/.test(s)) continue;
      if (!/[/.]/.test(s)) continue;
      const literal = s.replace(/[*?{}/.,]/g, "");
      if (literal.replace(/[^A-Za-z]/g, "").length < 3 || isCatchAll(s)) continue;
      try { globsFound.push({ glob: s, re: globToRegex(s, false), where: `${f}:${i + 1}`, app: appOf(f) }); } catch { /* bad glob */ }
    }
  });
}
function globEvidence(p) {
  const app = appOf(p);
  const inApp = app ? p.slice(app.length + 1) : p;
  for (const g of globsFound) {
    if (g.app !== app) continue;
    if (g.re.test(inApp)) return `matches the pattern \`${g.glob}\` in ${g.where}, so it may be loaded by that pattern`;
  }
  return null;
}

// 2. the file named in a string that is not an import (path.resolve, require.resolve, workers, scripts, configs)
const IMPORT_LINE = /^\s*(import\b[^('"`]*\bfrom\s*|import\s+|export\b[^('"`]*\bfrom\s*)['"`]/;
const COMMENT_PREFIX = /^\uFEFF?\s*(\/\/+|\{?\/\*+|\*)\s?/;
let commentedImportOf = null;
function stringRefEvidence(p) {
  commentedImportOf = null;
  const base = path.posix.basename(p).replace(/\.[^.]+$/, "");
  let needle = base;
  if (GENERIC_NAMES.has(base.toLowerCase())) needle = path.posix.basename(path.posix.dirname(p)) + "/" + base;
  const re = new RegExp(`['"\`](?:[^'"\`\\n]*/)?${escapeRe(needle)}(?:\\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts))?['"\`]`);
  let found = null;
  for (const f of textFiles) {
    if (f === p || /\.md$/.test(f)) continue;
    const t = readText(f);
    if (!t || !t.includes(base)) continue;
    const lines = t.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (!l.includes(base) || !re.test(l)) continue;
      const isComment = COMMENT_PREFIX.test(l);
      const uncommented = l.replace(COMMENT_PREFIX, "");
      if (IMPORT_LINE.test(uncommented)) {
        // a commented-out import is evidence the file was switched off, not that it is loaded
        if (isComment && !commentedImportOf) commentedImportOf = `${f}:${i + 1}`;
        continue;
      }
      if (!found) found = `named in a string in ${f}:${i + 1}, so it may be loaded by path`;
    }
  }
  return found;
}

// 3. paths that tools or people usually run directly
const RUN_DIRECTLY = [
  [/(^|\/)migrations?\//i, "a database migration (run by the migration tool)"],
  [/(^|\/)seeds?\/|\.seed\.[a-z]+$/i, "a seed script (usually run by hand)"],
  [/(^|\/)workers?\//i, "a worker (often started by file path)"],
  [/(^|\/)(cron|jobs?|schedulers?)\//i, "a scheduled job"],
  [/(^|\/)(scripts?|bin|tools)\//i, "a script (usually run by hand)"],
  [/\.(entity|subscriber|listener)\.[a-z]+$/i, "an ORM entity or subscriber (usually loaded by pattern)"],
  [/(^|\/)[^/]+\.config\.[a-z]+$|(^|\/)ormconfig\.[a-z]+$|(^|\/)\.[a-z-]+rc\.[a-z]+$/i, "a tool config file"],
  [/(^|\/)(public|static)\//i, "served as a static file"],
];

// ---------- keep markers ----------
function keepReason(text) {
  const m = /keep-unused\s*:?\s*(.*?)\s*(\*\/|-->|$)/.exec(text);
  return m ? (m[1] || "no reason given") : null;
}
function fileKeep(p) {
  const t = readText(p);
  if (!t) return null;
  return keepReason(t.split("\n").slice(0, 30).find((l) => l.includes("keep-unused")) || "");
}
function lineKeep(p, line) {
  const t = readText(p);
  if (!t || !line) return null;
  const lines = t.split("\n");
  for (const l of [lines[line - 1], lines[line - 2], lines[line - 3]]) {
    if (l && l.includes("keep-unused")) return keepReason(l);
  }
  return null;
}

// ---------- classify knip items ----------
const results = [];
for (const it of items) {
  if (ignoreRes.some((re) => re.test(it.path))) continue;
  const r = { ...it, id: `${it.kind}|${it.path}|${it.name}` };
  if (it.group === "package") {
    r.id = `${it.kind}|${it.app}|${it.name}`;
    if (ignorePackages.has(it.name)) continue;
    r.category = "packages";
    if (NODE_BUILTINS.has(it.name)) r.note = "built into Node; the npm package of the same name is not needed";
    else if (it.name.startsWith("@types/")) r.note = "type definitions only";
    results.push(r);
    continue;
  }
  if (it.group === "other") { r.category = "other"; results.push(r); continue; }

  const keep = it.group === "file" ? fileKeep(it.path) : lineKeep(it.path, it.line);
  if (keep) { r.category = "kept"; r.reason = keep; results.push(r); continue; }

  if (it.group === "file") {
    const base = path.posix.basename(it.path).replace(/(\.[a-z]+)+$/i, "");
    if (LEFTOVER_NAME.test(base) || / copy\b/i.test(path.posix.basename(it.path))) r.tag = "named like an old copy";
    const hand = handRules.find((h) => h.re.test(it.path));
    const strRef = stringRefEvidence(it.path); // also sets commentedImportOf for this file
    const reason = (hand && hand.reason) || globEvidence(it.path) || strRef ||
      (RUN_DIRECTLY.find(([re]) => re.test(it.path)) || [])[1];
    if (commentedImportOf) r.tag = [r.tag, `its import is commented out in ${commentedImportOf}`].filter(Boolean).join("; ");
    if (reason) {
      r.category = "checkByHand"; r.reason = reason;
    } else r.category = "unused";
    results.push(r);
    continue;
  }
  // exports and types
  const hand = handRules.find((h) => h.re.test(it.path));
  r.category = hand ? "checkByHand" : "unusedExports";
  if (hand) r.reason = hand.reason;
  results.push(r);
}

// ---------- leftovers: commented-out code ----------
const CODE_LIKE = /[;{}()=<>]|^\s*(import|export|const|let|var|return|if|else|for|while|function|await|async|try|catch|switch|case|<\/?[A-Za-z])\b/;
for (const f of sourceFiles) {
  if (TEST_PATH.test(f) || ignoreRes.some((re) => re.test(f))) continue;
  const t = readText(f);
  if (!t) continue;
  const lines = t.split("\n");
  let run = null; // {start, lines:[], inBlock, doc}
  let inBlock = false;
  const flush = (endIdx) => {
    if (!run) return;
    const body = run.lines.filter((l) => l.trim());
    const code = body.filter((l) => CODE_LIKE.test(l));
    if (!run.doc && body.length >= minLines && code.length / body.length >= 0.6) {
      const before = lines[run.start - 1] || "";
      const keep = keepReason(lines[run.start].includes("keep-unused") ? lines[run.start] : before.includes("keep-unused") ? before : "");
      const first = (code[0] || body[0]).trim().slice(0, 100);
      results.push({
        kind: "commentedBlock", group: "leftover", category: keep ? "kept" : "leftovers", reason: keep || undefined,
        path: f, name: first, line: run.start + 1, endLine: endIdx, lines: body.length,
        id: `commentedBlock|${f}|${first}`,
      });
    }
    run = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const s = raw.trim();
    let content = null;
    if (inBlock) {
      const end = s.indexOf("*/");
      content = (end >= 0 ? s.slice(0, end) : s).replace(/^\*\s?/, "");
      if (end >= 0) inBlock = false;
    } else if (s.startsWith("//")) {
      content = s.replace(/^\/\/+\s?/, "");
    } else if (/^\{?\/\*/.test(s)) {
      const doc = s.startsWith("/**");
      if (run && run.doc !== doc) flush(i);
      const after = s.replace(/^\{?\/\*+\s?/, "");
      const end = after.indexOf("*/");
      content = end >= 0 ? after.slice(0, end) : after;
      if (end < 0) inBlock = true;
      if (!run) run = { start: i, lines: [], doc };
    }
    if (content === null) { flush(i); continue; }
    if (!run) run = { start: i, lines: [], doc: false };
    run.lines.push(content);
  }
  flush(lines.length);
}

// ---------- leftovers: used files named like old copies ----------
const flaggedFiles = new Set(results.filter((r) => r.kind === "files").map((r) => r.path));
for (const f of sourceFiles) {
  if (flaggedFiles.has(f) || TEST_PATH.test(f) || ignoreRes.some((re) => re.test(f))) continue;
  const name = path.posix.basename(f);
  const base = name.replace(/(\.[a-z]+)+$/i, "");
  if (LEFTOVER_NAME.test(base) || / copy\b/i.test(name)) {
    results.push({ kind: "oldCopyInUse", group: "leftover", category: "leftovers", path: f, name: "", id: `oldCopyInUse|${f}` });
  }
}

// ---------- candidates for Claude to review (not reported until reviewed) ----------
const candidates = { demoData: [], todoRemove: [], unlinkedPages: [] };
const DECL_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*[:=]/;
const DEMO_WORDS = new Set(["sample", "dummy", "mock", "mocked", "fake", "demo", "hardcoded"]);
const NOT_LIVE_CODE = /(^|\/)(eval|evals|scripts?|seeds?|migrations?|fixtures?|examples?|docs?)\//i;
const words = (id) => id.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_$]+/g, " ").toLowerCase().split(/\s+/);
function isDemoLine(l) {
  if (/lorem ipsum/i.test(l)) return true;
  const m = DECL_RE.exec(l);
  return !!m && words(m[1]).some((w) => DEMO_WORDS.has(w));
}
const TODO_RE = /\b(TODO|FIXME|HACK|XXX)\b.*\b(remove|delete|temporary|temp|revert|undo|before release|after (the )?test)\b/i;
for (const f of sourceFiles) {
  if (TEST_PATH.test(f) || NOT_LIVE_CODE.test(f) || ignoreRes.some((re) => re.test(f))) continue;
  const t = readText(f);
  if (!t) continue;
  t.split("\n").forEach((l, i) => {
    if (candidates.demoData.length < 150 && isDemoLine(l)) candidates.demoData.push({ where: `${f}:${i + 1}`, text: l.trim().slice(0, 160) });
    if (candidates.todoRemove.length < 150 && TODO_RE.test(l)) candidates.todoRemove.push({ where: `${f}:${i + 1}`, text: l.trim().slice(0, 160) });
  });
}
// Next.js static pages with no link to them anywhere in the code
for (const f of sourceFiles) {
  let route = null;
  const am = /(?:^|\/)app\/(?:(.*)\/)?page\.(tsx|ts|jsx|js|mdx)$/.exec(f);
  if (am) {
    const seg = am[1] || "";
    route = "/" + seg.split("/").filter((s) => s && !/^\(.*\)$/.test(s) && !s.startsWith("@")).join("/");
  } else {
    const pm = /(?:^|\/)(?:src\/)?pages\/(.*)\.(tsx|ts|jsx|js)$/.exec(f);
    if (pm && !/^(api\/|_)/.test(pm[1])) route = "/" + pm[1].replace(/(^|\/)index$/, "");
  }
  if (!route || route === "/" || route.includes("[")) continue;
  route = route.replace(/\/$/, "");
  const re = new RegExp(`['"\`]${escapeRe(route)}(?:/?[?#][^'"\`]*)?/?['"\`]|href=["']${escapeRe(route)}`);
  const pageDir = path.posix.dirname(f);
  const linked = textFiles.some((tf) => !tf.startsWith(pageDir + "/") && tf !== f && (readText(tf) || "").includes(route) && re.test(readText(tf)));
  if (!linked) candidates.unlinkedPages.push({ route, file: f });
}

// ---------- compare with last run ----------
const lastPath = path.join(stateDir, "last.json");
let last = null;
try { last = JSON.parse(fs.readFileSync(lastPath, "utf8")); } catch { /* first run */ }
const lastIds = new Map((last?.results || []).map((r) => [r.id, r]));
const nowIds = new Set(results.map((r) => r.id));
for (const r of results) r.status = !last ? "first" : lastIds.has(r.id) ? "still" : "new";
const cleanedUp = [];
const carried = [];
if (last) {
  for (const [id, r] of lastIds) {
    if (nowIds.has(id) || r.category === "kept") continue;
    if (r.app !== undefined && appErrors[r.app] !== undefined) { carried.push({ ...r, status: "not scanned" }); continue; }
    cleanedUp.push(r);
  }
}

// ---------- report ----------
const now = new Date();
const pad = (n) => String(n).padStart(2, "0");
const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
const repoName = path.basename(repoRoot);
const by = (cat) => results.filter((r) => r.category === cat);
const newMark = (r) => (r.status === "new" ? " **NEW**" : "");
const sortNewFirst = (a, b) => (a.status === "new" ? 0 : 1) - (b.status === "new" ? 0 : 1) || a.path.localeCompare(b.path) || String(a.name).localeCompare(String(b.name));
const code = (s) => "`" + String(s).replace(/`/g, "'") + "`";

const CATS = [
  ["unused", "Unused files"],
  ["unusedExports", "Unused exports and types"],
  ["checkByHand", "Check by hand"],
  ["leftovers", "Leftovers"],
  ["packages", "Unused packages"],
  ["other", "Other findings"],
  ["kept", "Kept on purpose"],
];
const md = [];
md.push(`# Dead code report: ${repoName}`, "");
md.push(`${now.toLocaleString("en-GB")} · apps scanned: ${apps.map((a) => code(a || ".")).join(", ") || "none"} · ${KNIP}`, "");
md.push("This report changes nothing. Remove code in your own branch and pull request, after checking it yourself.", "");
for (const w of warnings) md.push(`> ${w}`, "");
for (const [app, e] of Object.entries(appErrors)) md.push(`> **${app || "."} was not scanned.** ${e.split("\n")[0]}`, "");
md.push("| Group | Total | New since last run |", "|---|---:|---:|");
for (const [cat, label] of CATS) {
  const list = by(cat);
  md.push(`| ${label} | ${list.length} | ${last ? list.filter((r) => r.status === "new").length : "first run"} |`);
}
md.push(`| Cleaned up since last run | ${cleanedUp.length} | |`, "");

md.push("## 1. Unused files", "", "Nothing imports these files and nothing loads them by pattern or by path. These are the safest to look at removing.", "");
for (const r of by("unused").sort(sortNewFirst)) md.push(`- ${code(r.path)}${r.tag ? ` (${r.tag})` : ""}${newMark(r)}`);
if (!by("unused").length) md.push("None.");
md.push("");

md.push("## 2. Unused exports and types", "", "The file is used, but these exports are not imported anywhere. Often the `export` keyword can go, or the code itself.", "");
const exportsByFile = new Map();
for (const r of by("unusedExports").sort(sortNewFirst)) {
  if (!exportsByFile.has(r.path)) exportsByFile.set(r.path, []);
  exportsByFile.get(r.path).push(r);
}
for (const [file, list] of [...exportsByFile].sort((a, b) => a[0].localeCompare(b[0]))) {
  md.push(`- ${code(file)}: ${list.map((r) => `${code(r.name)} (${KIND_LABEL[r.kind] || r.kind}${r.line ? `, line ${r.line}` : ""})${newMark(r)}`).join(", ")}`);
}
if (!exportsByFile.size) md.push("None.");
md.push("");

md.push("## 3. Check by hand", "", "Nothing imports these, but something may load them in a way the scan cannot follow. Check before removing anything.", "");
for (const r of by("checkByHand").sort(sortNewFirst)) md.push(`- ${code(r.path)}${r.name ? ` ${code(r.name)}` : ""}: ${r.reason}${r.tag ? ` (${r.tag})` : ""}${newMark(r)}`);
if (!by("checkByHand").length) md.push("None.");
md.push("");

md.push("## 4. Leftovers", "");
const blocks = by("leftovers").filter((r) => r.kind === "commentedBlock").sort(sortNewFirst);
md.push(`### Commented-out code (${minLines}+ lines)`, "");
for (const r of blocks) md.push(`- ${code(`${r.path}:${r.line}-${r.endLine}`)}: ${r.lines} lines, starting ${code(r.name)}${newMark(r)}`);
if (!blocks.length) md.push("None.");
md.push("");
const copies = by("leftovers").filter((r) => r.kind === "oldCopyInUse").sort(sortNewFirst);
md.push("### Still used, but named like an old copy", "");
for (const r of copies) md.push(`- ${code(r.path)}${newMark(r)}`);
if (!copies.length) md.push("None.");
md.push("", "<!-- claude-review -->", "");

md.push("## 5. Unused packages", "", "Listed in package.json but not imported anywhere.", "");
for (const r of by("packages").sort(sortNewFirst)) md.push(`- ${code(r.app || ".")}: ${code(r.name)} (${KIND_LABEL[r.kind]})${r.note ? `, ${r.note}` : ""}${newMark(r)}`);
if (!by("packages").length) md.push("None.");
md.push("");

md.push("## 6. Other findings", "");
for (const r of by("other").sort(sortNewFirst)) md.push(`- ${code(r.path)}: ${code(r.name)}, ${KIND_LABEL[r.kind] || r.kind}${newMark(r)}`);
if (!by("other").length) md.push("None.");
md.push("");

md.push("## 7. Kept on purpose", "", "Marked with a `keep-unused` comment. Listed so nothing parked is forgotten.", "");
for (const r of by("kept").sort(sortNewFirst)) md.push(`- ${code(r.path)}${r.name ? ` ${code(r.name)}` : ""}: ${r.reason}`);
if (!by("kept").length) md.push("None.");
md.push("");

if (last) {
  md.push("## Cleaned up since last run", "", `Compared with the run of ${new Date(last.at).toLocaleString("en-GB")}.`, "");
  for (const r of cleanedUp) md.push(`- ${code(r.path)}${r.name ? ` ${code(r.name)}` : ""}`);
  if (!cleanedUp.length) md.push("None.");
  md.push("");
}

// ---------- save ----------
fs.mkdirSync(path.join(stateDir, "reports"), { recursive: true });
const reportPath = path.join(stateDir, "reports", `${stamp}.md`);
fs.writeFileSync(reportPath, md.join("\n"));
fs.writeFileSync(path.join(stateDir, "latest.md"), md.join("\n"));
const counts = Object.fromEntries(CATS.map(([cat]) => [cat, { total: by(cat).length, new: by(cat).filter((r) => r.status === "new").length }]));
const full = { at: now.toISOString(), repo: repoName, apps, knip: KNIP, appErrors, warnings, counts, cleanedUp: cleanedUp.length, results: [...results, ...carried], candidates };
fs.writeFileSync(path.join(stateDir, "latest.json"), JSON.stringify(full, null, 2));
if (!flag("--no-save")) fs.writeFileSync(lastPath, JSON.stringify({ at: full.at, results: full.results }, null, 2));
// keep the last 10 reports
const old = fs.readdirSync(path.join(stateDir, "reports")).filter((f) => f.endsWith(".md")).sort().reverse().slice(10);
for (const f of old) fs.rmSync(path.join(stateDir, "reports", f));

process.stdout.write(JSON.stringify({
  report: reportPath,
  latest: path.join(stateDir, "latest.md"),
  details: path.join(stateDir, "latest.json"),
  firstRun: !last,
  apps, appErrors, warnings, counts, cleanedUp: cleanedUp.length,
  candidates: { demoData: candidates.demoData.length, todoRemove: candidates.todoRemove.length, unlinkedPages: candidates.unlinkedPages.length },
}, null, 2) + "\n");
