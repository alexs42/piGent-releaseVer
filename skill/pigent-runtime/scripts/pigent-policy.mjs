#!/usr/bin/env node
/**
 * pigent-policy.mjs — the permission policy behind every piGent run.
 *
 * A piGent run gives the pi coding agent one of four permission modes. pi's own
 * `--tools` allowlist removes the tools a mode does not include; this module vets
 * the calls that remain. It is a pure decision function so that the pi extension
 * (extensions/pigent-guard.ts), the offline test harness, and the CLI at the bottom
 * of this file all share one implementation.
 *
 *   decide(mode, root, toolName, input) -> { allow, category, reason }
 *
 * Path rules are deterministic: paths are normalized exactly as pi's tools do
 * (Unicode spaces, a leading "@", "~", "file://"), canonicalized through the deepest
 * existing ancestor (following dangling symlinks by hand) so a link cannot lead
 * outside the root, and compared case-insensitively when the root's filesystem is
 * case-insensitive (a Windows mount under WSL is).
 *
 * Shell rules are textual. The command line is split into simple commands (quotes,
 * backslashes, `;` `&&` `||` `|` `&` `(` `)` and newlines honored; heredoc bodies
 * skipped; `$(…)`, backticks and `<(…)` captured). `investigate` refuses every
 * substitution and every executable that is not on a read-only allowlist, and checks
 * the write options of the commands that are; `implement` vets substitution bodies
 * recursively and refuses destructive forms. One rule holds in every mode, `full` included:
 * a command may not read a file that holds credentials or that the policy file lists as
 * unreadable. `full` vets nothing else in a shell command.
 *
 * Protected names are a short built-in list plus those of an optional policy file (see POLICY_FILE).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MODES = ['read', 'investigate', 'implement', 'full'];
export const ALL_TOOLS = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'];
export const TOOLS_BY_MODE = {
  read: ['read', 'grep', 'find', 'ls'],
  investigate: ['read', 'grep', 'find', 'ls', 'bash'],
  implement: ['read', 'grep', 'find', 'ls', 'bash', 'edit', 'write'],
  full: ALL_TOOLS,
};

const RULE = 'This block forbids the action itself, not just this tool; do not attempt it another way.';

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const UNICODE_SPACES = /[  -   　]/g;

/** Normalize a tool path the way pi's utils/paths.js does, then resolve it against cwd. */
export function normalizeLikePi(input, cwd, home = os.homedir()) {
  let p = String(input ?? '');
  p = p.replace(UNICODE_SPACES, ' ');
  if (p.startsWith('@')) p = p.slice(1);
  if (p === '~') p = home;
  else if (p.startsWith('~/')) p = path.join(home, p.slice(2));
  if (/^file:\/\//.test(p)) {
    try { p = fileURLToPath(p); } catch { /* leave as is; it will fail containment */ }
  }
  return path.isAbsolute(p) ? path.resolve(p) : path.resolve(cwd, p);
}

/**
 * Real path of the deepest existing ancestor plus the remaining (not yet existing)
 * segments. A dangling symlink is followed by hand, because realpath fails on it and
 * a write through it lands wherever it points.
 */
export function canonicalize(absPath, depth = 0) {
  if (depth > 40) return absPath;
  let probe = absPath;
  const rest = [];
  for (;;) {
    try {
      const real = fs.realpathSync(probe);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch {
      try {
        const st = fs.lstatSync(probe);
        if (st.isSymbolicLink()) {
          const target = path.resolve(path.dirname(probe), fs.readlinkSync(probe));
          return canonicalize(rest.length ? path.join(target, ...rest.reverse()) : target, depth + 1);
        }
      } catch { /* the probe does not exist at all */ }
      const parent = path.dirname(probe);
      if (parent === probe) return absPath;
      rest.push(path.basename(probe));
      probe = parent;
    }
  }
}

function swapCase(s) {
  return s.replace(/[a-zA-Z]/g, (ch) => (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()));
}

const ciCache = new Map();
/** True when `dir` lives on a case-insensitive filesystem (probed by stat under a case-flipped spelling). */
export function isCaseInsensitiveFs(dir) {
  if (ciCache.has(dir)) return ciCache.get(dir);
  let result = false;
  try {
    const st = fs.statSync(dir, { bigint: true });
    const parts = dir.split(path.sep);
    for (let i = parts.length - 1; i > 0; i--) {
      if (!/[a-zA-Z]/.test(parts[i])) continue;
      const flipped = [...parts];
      flipped[i] = swapCase(parts[i]);
      const alt = flipped.join(path.sep);
      if (alt !== dir) {
        try {
          const st2 = fs.statSync(alt, { bigint: true });
          result = st2.ino === st.ino && st2.dev === st.dev;
        } catch { result = false; }
      }
      break;
    }
  } catch { result = false; }
  ciCache.set(dir, result);
  return result;
}

function fold(p, ci) { return ci ? p.toLowerCase() : p; }

export function isUnderRoot(p, root, caseInsensitive) {
  const a = fold(p, caseInsensitive);
  const r = fold(root, caseInsensitive);
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return a === r || a.startsWith(prefix);
}

// ---------------------------------------------------------------------------
// Protected names
// ---------------------------------------------------------------------------

// Protection every installation has. The optional policy file adds names to it and can never remove one.
const BUILTIN = { protected_files: ['CLAUDE.md'], protected_dirs: ['.git'], unreadable_files: [] };
// Credentials anywhere.
const SECRET_BASENAMES = [/^\.env(\..*)?$/i, /\.pem$/i, /\.key$/i];
// Credentials only in configuration locations (a dot-directory or the home directory itself),
// so an ordinary project fixture named auth.json is not blocked.
const SECRET_IN_CONFIG_DIRS = [/^credentials\.json$/i, /^auth\.json$/i];

/** The policy file: PIGENT_POLICY_FILE, or policy.json in the pigent configuration directory. */
export const POLICY_FILE = process.env.PIGENT_POLICY_FILE
  ? path.resolve(process.env.PIGENT_POLICY_FILE)
  : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'pigent', 'policy.json');

/** A file-name pattern ("*" and "?" are wildcards) as a case-insensitive regular expression. */
function nameRegex(pattern) {
  const body = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${body}$`, 'i');
}

/**
 * Read the policy file. A default location that holds no file means "built-in protection only". Everything
 * else that is wrong (a named file that is missing, invalid JSON, an unknown key, an entry that is not a plain
 * name) is an error, and with an error no run starts and every tool call is refused: a typing mistake in the
 * file must not silently leave something unprotected.
 */
export function loadPolicyFile(file = POLICY_FILE, required = Boolean(process.env.PIGENT_POLICY_FILE)) {
  const names = { protected_files: [...BUILTIN.protected_files], protected_dirs: [...BUILTIN.protected_dirs], unreadable_files: [...BUILTIN.unreadable_files] };
  const done = (error = null, loaded = false) => ({
    file, loaded, error, names,
    protectedFiles: [...names.protected_files, ...names.unreadable_files].map(nameRegex),   // what may not be read may not be written either
    protectedDirs: names.protected_dirs.map(nameRegex),
    unreadable: names.unreadable_files.map(nameRegex),
  });
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    return e.code === 'ENOENT' && !required ? done() : done(`cannot read the policy file ${file}: ${e.message}`);
  }
  let extra;
  try { extra = JSON.parse(text); } catch (e) { return done(`the policy file ${file} is not valid JSON: ${e.message}`); }
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return done(`the policy file ${file} must hold a JSON object`);
  for (const [key, list] of Object.entries(extra)) {
    if (!Object.hasOwn(names, key)) return done(`the policy file ${file} has an unknown key '${key}'; use ${Object.keys(names).join(', ')}`);
    if (!Array.isArray(list) || list.some((n) => typeof n !== 'string' || !n.trim() || n.includes('/'))) return done(`the policy file ${file}: '${key}' must be a list of names without a slash`);
    names[key].push(...list);
  }
  return done(null, true);
}
export const POLICY = loadPolicyFile();
const POLICY_FILE_FORMS = new Set([POLICY_FILE, canonicalize(POLICY_FILE)].map((p) => p.toLowerCase()));
/** The policy file itself may never be written by an agent: a run must not loosen the rules of the next one. */
function isPolicyFile(absPath) { return POLICY_FILE_FORMS.has(absPath.toLowerCase()); }

/** The protected names in words, for the instructions given to the model. */
export function protectedSummary() {
  const { protected_files: files, protected_dirs: dirs, unreadable_files: unreadable } = POLICY.names;
  return [...files, ...unreadable, ...dirs.map((d) => `anything under ${d}/`), '.env files and keys'].join(', ');
}

/** 'protected-file' | 'secret' | 'protected-dir' | null */
export function protectedCategory(absPath, home = os.homedir()) {
  const segs = absPath.split(path.sep).filter(Boolean);
  const base = segs[segs.length - 1] || '';
  if (isPolicyFile(absPath)) return 'protected-file';
  if (POLICY.protectedFiles.some((r) => r.test(base))) return 'protected-file';
  if (SECRET_BASENAMES.some((r) => r.test(base))) return 'secret';
  if (SECRET_IN_CONFIG_DIRS.some((r) => r.test(base))) {
    const dirSegs = segs.slice(0, -1);
    const inDotDir = dirSegs.some((s) => s.startsWith('.') && s !== '.' && s !== '..');
    const inHome = path.dirname(absPath) === path.resolve(home);
    if (inDotDir || inHome) return 'secret';
  }
  if (segs.some((s) => POLICY.protectedDirs.some((r) => r.test(s)))) return 'protected-dir';
  return null;
}

function allow(category = 'ok') { return { allow: true, category, reason: '' }; }
function block(category, reason) { return { allow: false, category, reason: `${reason} ${RULE}` }; }

function resolveBoth(rawPath, root) {
  const lexical = normalizeLikePi(rawPath, root);
  return { lexical, canonical: canonicalize(lexical) };
}

/** Vet an edit/write path. */
export function checkPath(mode, root, rawPath, toolName) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return block('invalid-path', `${toolName} was called without a path.`);
  const rootLex = path.resolve(root);
  const rootCanon = canonicalize(rootLex);
  const { lexical, canonical } = resolveBoth(rawPath, rootLex);
  for (const p of [lexical, canonical]) {
    const cat = protectedCategory(p);
    if (cat === 'protected-file' || cat === 'protected-dir') return block(cat, `piGent policy (mode ${mode}): ${p} is a protected path and is never written by an agent.`);
    if (cat === 'secret') return block(cat, `piGent policy (mode ${mode}): ${p} holds credentials and is never touched by an agent.`);
  }
  if (mode !== 'full') {
    const ci = isCaseInsensitiveFs(rootCanon);
    if (!isUnderRoot(lexical, rootLex, ci) || !isUnderRoot(canonical, rootCanon, ci)) {
      return block('outside-root', `piGent policy (mode ${mode}): ${lexical} is outside the workspace root ${rootLex}; only paths under the root may be written.`);
    }
  }
  return allow();
}

/** Vet a read path: credentials and the files the policy file lists as unreadable are never read. */
export function checkRead(mode, root, rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return allow();
  const { lexical, canonical } = resolveBoth(rawPath, path.resolve(root));
  for (const p of [lexical, canonical]) {
    if (isUnreadable(p)) return block('secret-read', `piGent policy (mode ${mode}): ${p} is not readable by an agent.`);
  }
  return allow();
}

/** Credentials and the files the policy file lists as unreadable are never read, by any tool, in any mode. */
export function isUnreadable(absPath) {
  return protectedCategory(absPath) === 'secret' || POLICY.unreadable.some((r) => r.test(path.basename(absPath)));
}

/**
 * Vet a call of the grep tool: neither the path nor the file filter may name an unreadable file.
 * A search of a whole directory can still match inside such a file; the guard removes those lines
 * from the result before the model sees them.
 */
export function checkSearch(mode, root, input) {
  const byPath = checkRead(mode, root, input.path);
  return byPath.allow ? checkRead(mode, root, input.glob) : byPath;
}

// ---------------------------------------------------------------------------
// Shell parsing
// ---------------------------------------------------------------------------

/**
 * Split a bash command line into simple commands with their redirections.
 * Honors single quotes, double quotes and backslashes; splits at ; && || | & ( ) and
 * newlines; skips heredoc bodies; captures command and process substitution bodies.
 * Returns { commands: [{ argv, redirects: [{op, fd, target}], raw }], substitution, subs }.
 */
export function splitCommands(cmd) {
  const s = String(cmd ?? '');
  const out = [];
  const subs = [];
  let substitution = false;
  let cur = { argv: [], redirects: [], raw: '' };
  let tok = '';
  let tokActive = false;
  let q = null;
  let i = 0;
  let pendingHeredocs = [];
  let rawStart = 0;

  const noteSub = (inner) => { substitution = true; subs.push(inner); };
  // capture "$( … )" or "<( … )" bodies; start points just after the "("
  const captureParen = (start) => {
    let depth = 1; let j = start; let qq = null;
    while (j < s.length) {
      const c = s[j];
      if (qq) { if (c === qq) qq = null; else if (c === '\\' && qq === '"') j++; j++; continue; }
      if (c === "'" || c === '"') { qq = c; j++; continue; }
      if (c === '\\') { j += 2; continue; }
      if (c === '(') depth++;
      else if (c === ')') { depth--; if (depth === 0) return { inner: s.slice(start, j), next: j + 1 }; }
      j++;
    }
    return { inner: s.slice(start), next: s.length };
  };
  const captureBacktick = (start) => {
    let j = start;
    while (j < s.length) {
      if (s[j] === '\\') { j += 2; continue; }
      if (s[j] === '`') return { inner: s.slice(start, j), next: j + 1 };
      j++;
    }
    return { inner: s.slice(start), next: s.length };
  };
  // read one shell word starting at j (skipping leading blanks), respecting quotes and capturing substitutions
  const readWordAt = (j) => {
    while (j < s.length && (s[j] === ' ' || s[j] === '\t')) j++;
    let w = ''; let wq = null; let quoted = false;
    while (j < s.length) {
      const c = s[j];
      if (wq === "'") { if (c === "'") wq = null; else w += c; j++; continue; }
      if (wq === '"') {
        if (c === '"') { wq = null; j++; continue; }
        if (c === '\\' && j + 1 < s.length) { w += s[j + 1]; j += 2; continue; }
        if (c === '$' && s[j + 1] === '(') { const r = captureParen(j + 2); noteSub(r.inner); w += '$(…)'; j = r.next; continue; }
        if (c === '`') { const r = captureBacktick(j + 1); noteSub(r.inner); w += '`…`'; j = r.next; continue; }
        w += c; j++; continue;
      }
      if (c === "'" || c === '"') { wq = c; quoted = true; j++; continue; }
      if (c === '\\' && j + 1 < s.length) { w += s[j + 1]; quoted = true; j += 2; continue; }
      if (c === '$' && s[j + 1] === '(') { const r = captureParen(j + 2); noteSub(r.inner); w += '$(…)'; j = r.next; continue; }
      if (c === '`') { const r = captureBacktick(j + 1); noteSub(r.inner); w += '`…`'; j = r.next; continue; }
      if (/[\s;&|<>()]/.test(c)) break;
      w += c; j++;
    }
    return { word: w, next: j, quoted };
  };

  const pushTok = () => { if (tokActive) { cur.argv.push(tok); tok = ''; tokActive = false; } };
  const pushCmd = () => {
    pushTok();
    cur.raw = s.slice(rawStart, i).trim();
    if (cur.argv.length || cur.redirects.length) out.push(cur);
    cur = { argv: [], redirects: [], raw: '' };
    rawStart = i;
  };
  const skipHeredocs = () => {
    for (const { delim, stripTabs, quoted } of pendingHeredocs) {
      const bodyStart = i;
      for (;;) {
        if (i >= s.length) break;
        let nl = s.indexOf('\n', i);
        if (nl === -1) nl = s.length;
        let line = s.slice(i, nl);
        if (stripTabs) line = line.replace(/^\t+/, '');
        i = Math.min(nl + 1, s.length);
        if (line === delim) break;
      }
      if (!quoted) {
        // an unquoted heredoc body expands $(…) and backticks
        const body = s.slice(bodyStart, i);
        for (const m of body.matchAll(/\$\(((?:[^()]|\([^()]*\))*)\)/g)) noteSub(m[1]);
        for (const m of body.matchAll(/`([^`]*)`/g)) noteSub(m[1]);
      }
    }
    pendingHeredocs = [];
    rawStart = i;
  };

  while (i < s.length) {
    const c = s[i];
    if (q === "'") { if (c === "'") q = null; else tok += c; tokActive = true; i++; continue; }
    if (q === '"') {
      if (c === '"') { q = null; i++; tokActive = true; continue; }
      if (c === '\\' && i + 1 < s.length) { tok += s[i + 1]; i += 2; tokActive = true; continue; }
      if (c === '$' && s[i + 1] === '(') { const r = captureParen(i + 2); noteSub(r.inner); tok += '$(…)'; tokActive = true; i = r.next; continue; }
      if (c === '`') { const r = captureBacktick(i + 1); noteSub(r.inner); tok += '`…`'; tokActive = true; i = r.next; continue; }
      tok += c; tokActive = true; i++; continue;
    }
    if (c === "'" || c === '"') { q = c; tokActive = true; i++; continue; }
    if (c === '\\') {
      if (i + 1 < s.length) { if (s[i + 1] === '\n') { i += 2; continue; } tok += s[i + 1]; tokActive = true; i += 2; continue; }
      i++; continue;
    }
    if (c === '$' && s[i + 1] === '(') { const r = captureParen(i + 2); noteSub(r.inner); tok += '$(…)'; tokActive = true; i = r.next; continue; }
    if (c === '`') { const r = captureBacktick(i + 1); noteSub(r.inner); tok += '`…`'; tokActive = true; i = r.next; continue; }
    if ((c === '<' || c === '>') && s[i + 1] === '(') { const r = captureParen(i + 2); noteSub(r.inner); tok += `${c}(…)`; tokActive = true; i = r.next; continue; }
    if (c === '(' || c === ')') { pushCmd(); i++; rawStart = i; continue; }
    if (c === '\n') { pushCmd(); i++; if (pendingHeredocs.length) skipHeredocs(); continue; }
    if (c === ';') { pushCmd(); i++; rawStart = i; continue; }
    if (c === '&' && s[i + 1] === '&') { pushCmd(); i += 2; rawStart = i; continue; }
    if (c === '|' && s[i + 1] === '|') { pushCmd(); i += 2; rawStart = i; continue; }
    if (c === '|' && s[i + 1] === '&') { pushCmd(); i += 2; rawStart = i; continue; }
    if (c === '|') { pushCmd(); i++; rawStart = i; continue; }
    if (c === '&' && s[i + 1] === '>') {
      let op = '&>'; let j = i + 2;
      if (s[j] === '>') { op = '&>>'; j++; }
      pushTok();
      const r = readWordAt(j);
      cur.redirects.push({ op, fd: null, target: r.word });
      i = r.next; continue;
    }
    if (c === '&') { pushCmd(); i++; rawStart = i; continue; }
    if (c === '<' || c === '>') {
      let fd = null;
      if (tokActive && /^\d+$/.test(tok)) { fd = tok; tok = ''; tokActive = false; } else pushTok();
      let op = c; let j = i + 1;
      if (c === '>' && s[j] === '>') { op = '>>'; j++; }
      else if (c === '>' && s[j] === '|') { op = '>|'; j++; }
      else if (c === '<' && s[j] === '<') { op = '<<'; j++; if (s[j] === '<') { op = '<<<'; j++; } else if (s[j] === '-') { op = '<<-'; j++; } }
      if (s[j] === '&') {
        // "2>&1", ">&2", ">&-" duplicate a descriptor; ">& file" redirects both streams to a file
        let k = j + 1;
        if (/[\d-]/.test(s[k] || '')) {
          let dup = '&';
          while (k < s.length && /[\d-]/.test(s[k])) { dup += s[k]; k++; }
          cur.redirects.push({ op, fd, target: dup });
          i = k; continue;
        }
        const r = readWordAt(k);
        cur.redirects.push({ op: c === '>' ? '&>' : '<', fd, target: r.word });
        i = r.next; continue;
      }
      const r = readWordAt(j);
      if (op === '<<' || op === '<<-') pendingHeredocs.push({ delim: r.word, stripTabs: op === '<<-', quoted: r.quoted });
      cur.redirects.push({ op, fd, target: r.word });
      i = r.next; continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') { pushTok(); i++; continue; }
    tok += c; tokActive = true; i++;
  }
  pushCmd();
  return { commands: out, substitution, subs };
}

function harmlessRedirect(r) {
  if (r.op.startsWith('<')) return true;
  if (r.target === '/dev/null') return true;
  if (r.target.startsWith('&')) return true; // 2>&1, >&2, >&-
  return false;
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const WRAPPERS = new Set(['env', 'nice', 'time', 'timeout', 'command', 'builtin', 'exec', 'nohup', 'xargs']);
const RESERVED = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}', 'coproc']);
const HEADERS = new Set(['for', 'case', 'select', 'function', 'esac', 'in']);

/** Strip leading assignments, shell reserved words and wrapper commands; report what was seen. */
export function stripWrappers(argvIn) {
  let argv = [...argvIn];
  const seen = new Set();
  for (;;) {
    while (argv.length && (ASSIGNMENT.test(argv[0]) || RESERVED.has(argv[0]))) argv.shift();
    if (!argv.length) return { argv, seen };
    if (HEADERS.has(argv[0])) { seen.add('header'); return { argv: [], seen }; } // `for x in a b`, `case $x in`: nothing executes here
    const exe = path.basename(argv[0]);
    if (exe === 'sudo' || exe === 'doas') { seen.add('sudo'); return { argv, seen }; }
    if (!WRAPPERS.has(exe)) return { argv, seen };
    seen.add(exe);
    argv.shift();
    if (exe === 'env') {
      while (argv.length) {
        const a = argv[0];
        if (a === '-S' || a === '--split-string' || a.startsWith('--split-string=') || /^-[a-zA-Z]*S/.test(a)) { seen.add('env-S'); return { argv: [], seen }; }
        if (a === '-i' || a === '-' || a === '--ignore-environment' || a === '-0' || a === '--null' || a === '-v' || a === '--debug') { argv.shift(); continue; }
        if (a === '-u' || a === '--unset' || a === '-C' || a === '--chdir') { argv.splice(0, 2); if (a === '-C' || a === '--chdir') seen.add('cd'); continue; }
        if (a.startsWith('--unset=') || a.startsWith('--chdir=') || /^-C./.test(a) || /^-u./.test(a)) { argv.shift(); if (a.startsWith('--chdir=') || /^-C./.test(a)) seen.add('cd'); continue; }
        if (ASSIGNMENT.test(a)) { argv.shift(); continue; }
        break;
      }
    } else if (exe === 'nice') {
      while (argv.length && argv[0].startsWith('-')) { const a = argv.shift(); if (a === '-n' || a === '--adjustment') argv.shift(); }
    } else if (exe === 'time') {
      while (argv.length && argv[0].startsWith('-')) argv.shift();
    } else if (exe === 'timeout') {
      while (argv.length && argv[0].startsWith('-')) { const a = argv.shift(); if (a === '-k' || a === '-s' || a === '--kill-after' || a === '--signal') argv.shift(); }
      if (argv.length) argv.shift(); // the duration
    } else if (exe === 'command' || exe === 'builtin') {
      if (argv.length && /^-[vV]/.test(argv[0])) return { argv: ['command', ...argv], seen }; // a lookup, not an execution
      while (argv.length && argv[0].startsWith('-')) argv.shift();
    } else if (exe === 'exec') {
      while (argv.length && argv[0].startsWith('-')) { const a = argv.shift(); if (a === '-a') argv.shift(); }
    } else if (exe === 'xargs') {
      while (argv.length && argv[0].startsWith('-')) { const a = argv.shift(); if (/^-(I|n|P|d|L|s|E|a)$/.test(a) || a === '--max-args' || a === '--max-procs' || a === '--delimiter') argv.shift(); }
    }
  }
}

const GIT_GLOBAL_WITH_ARG = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env']);
const GIT_GLOBAL_FLAG = /^(--no-pager|-p|--paginate|-P|--bare|--no-replace-objects|--literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs|--no-optional-locks|--html-path|--man-path|--info-path|--version|--help)$/;

/** Return { sub, args } for a git argv after stripping git's global options. */
export function gitSubcommand(argv) {
  let i = 1;
  while (i < argv.length) {
    const a = argv[i];
    if (GIT_GLOBAL_WITH_ARG.has(a)) { i += 2; continue; }
    if ([...GIT_GLOBAL_WITH_ARG].some((g) => a.startsWith(g + '='))) { i += 1; continue; }
    if (/^-[Cc]./.test(a)) { i += 1; continue; } // -Cdir or -ck=v
    if (GIT_GLOBAL_FLAG.test(a)) { i += 1; continue; }
    break;
  }
  return { sub: argv[i] ?? null, args: argv.slice(i + 1) };
}

const INVESTIGATE_ALLOW = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'sort', 'uniq', 'cut', 'tr', 'grep', 'egrep', 'fgrep', 'rg', 'awk', 'gawk', 'sed',
  'diff', 'cmp', 'comm', 'file', 'stat', 'du', 'df', 'pwd', 'echo', 'printf', 'true', 'false', 'test', '[', 'which',
  'type', 'basename', 'dirname', 'realpath', 'readlink', 'date', 'printenv', 'id', 'whoami', 'hostname', 'uname',
  'jq', 'yq', 'xxd', 'od', 'strings', 'md5sum', 'sha256sum', 'sha1sum', 'tree', 'column', 'nl', 'tac', 'rev', 'seq',
  'sleep', 'cd', 'pushd', 'popd', 'find', 'git', 'command', 'env', 'ps', 'pgrep', 'lsof', 'free', 'nproc', 'uptime',
]);
const GIT_READ_ONLY = new Set(['status', 'log', 'diff', 'show', 'blame', 'ls-files', 'ls-tree', 'rev-parse', 'describe', 'grep', 'shortlog', 'cat-file', 'rev-list', 'name-rev', 'count-objects', 'var', 'check-ignore', 'diff-tree', 'diff-files', 'diff-index', 'for-each-ref', 'show-ref', 'symbolic-ref', 'help', 'version']);
const FIND_MUTATORS = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprintf', '-fls', '-fprint0']);
const SED_INPLACE = (a) => /^-[a-zA-Z]*i/.test(a) || /^--in-place(=|$)/.test(a);
const SED_ADDR = String.raw`(?:\d+|\$|\/(?:[^\/\\]|\\.)*\/)`;
// read-only sed commands: p d = l n N h H g G x, q, and s/// without the w or e flags
const SED_SAFE_PIECE = new RegExp(String.raw`^\s*(?:${SED_ADDR}(?:,${SED_ADDR})?)?\s*!?\s*(?:[pd=lnNhHgGx]|q\d*|s([^\\\s\w])(?:[^\\]|\\.)*?\1(?:[^\\]|\\.)*?\1[gpIimM0-9]*)\s*$`);
const SED_OPTS_WITH_ARG = new Set(['-e', '--expression', '-f', '--file', '-l', '--line-length']);

function sedScripts(argv) {
  const scripts = []; let sawE = false; let firstPositional = null;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-e' || a === '--expression') { sawE = true; scripts.push(argv[i + 1] ?? ''); i++; continue; }
    if (a.startsWith('--expression=')) { sawE = true; scripts.push(a.slice(13)); continue; }
    if (/^-e./.test(a)) { sawE = true; scripts.push(a.slice(2)); continue; }
    if (a === '-f' || a === '--file' || a.startsWith('--file=')) return { scripts, fileScript: true };
    if (SED_OPTS_WITH_ARG.has(a)) { i++; continue; }
    if (a.startsWith('-') && a !== '-') continue;
    if (firstPositional === null) firstPositional = a;
  }
  if (!sawE && firstPositional !== null) scripts.push(firstPositional);
  return { scripts, fileScript: false };
}
function sedReadOnly(argv) {
  if (argv.some(SED_INPLACE)) return 'sed -i edits files in place';
  const { scripts, fileScript } = sedScripts(argv);
  if (fileScript) return 'a sed script file cannot be vetted';
  for (const sc of scripts) {
    for (const piece of sc.split(/[;\n]/)) {
      if (!piece.trim()) continue;
      if (!SED_SAFE_PIECE.test(piece)) return `sed command '${piece.trim().slice(0, 40)}' is not in the read-only subset (p, d, =, s without the w or e flags)`;
    }
  }
  return null;
}

/** Write options of otherwise read-only commands. Returns a reason string or null. */
function investigateWriteOption(exe, argv) {
  const rest = argv.slice(1);
  switch (exe) {
    case 'sort': if (rest.some((a) => a === '-o' || /^--output(=|$)/.test(a) || /^-[a-zA-Z]*o/.test(a))) return 'sort -o writes a file'; break;
    case 'xxd': if (rest.some((a) => a === '-r' || a === '-revert')) return 'xxd -r writes a file'; break;
    case 'yq': if (rest.some((a) => a === '-i' || a === '--inplace' || a === '--in-place')) return 'yq -i edits in place'; break;
    case 'tree': if (rest.some((a) => a === '-o')) return 'tree -o writes a file'; break;
    case 'awk': case 'gawk':
      if (rest.some((a) => !a.startsWith('-') && /[>|]|system\s*\(/.test(a))) return 'the awk program writes a file or runs a command';
      break;
    case 'sed': return sedReadOnly(argv);
    case 'git': if (rest.some((a) => /^--output(=|$)/.test(a))) return 'git --output writes a file'; break;
    case 'date': if (rest.some((a) => a === '-s' || /^--set(=|$)/.test(a))) return 'date -s changes the clock'; break;
    default: break;
  }
  return null;
}

function isVersionQuery(argv) {
  return argv.length === 2 && /^(--version|-v|-V|version)$/.test(argv[1]);
}
function isTestRunner(argv) {
  const exe = path.basename(argv[0] || '');
  const a = argv;
  if (exe === 'pytest' || exe === 'py.test') return true;
  if ((exe === 'python3' || exe === 'python') && a[1] === '-m' && a[2] === 'pytest') return true;
  if (exe === 'npm' && (a[1] === 'test' || a[1] === 't' || (a[1] === 'run' && /^test(:|$)/.test(a[2] || '')))) return true;
  if (exe === 'npx' && (a[1] === 'jest' || a[1] === 'vitest' || a[1] === 'mocha')) return true;
  if (exe === 'node' && a[1] === '--test') return true;
  if (exe === 'cargo' && a[1] === 'test') return true;
  if (exe === 'go' && a[1] === 'test') return true;
  if (exe === 'make' && a[1] === 'test') return true;
  if (['node', 'npm', 'npx', 'python3', 'python', 'pip', 'pip3', 'git', 'cargo', 'go', 'make', 'rustc', 'gcc', 'java'].includes(exe) && isVersionQuery(a)) return true;
  return false;
}

function gitReadOnly(argv) {
  const { sub, args } = gitSubcommand(argv);
  if (!sub) return true; // bare `git` prints help
  const positional = args.filter((x) => !x.startsWith('-'));
  if (GIT_READ_ONLY.has(sub)) return true;
  if (sub === 'reflog') return positional.length === 0 || positional[0] === 'show';
  if (sub === 'worktree') return positional[0] === 'list';
  if (sub === 'branch') return positional.length === 0 && !args.some((x) => /^-(d|D|m|M|c|C|u|f)$|^--(delete|move|copy|set-upstream-to|unset-upstream|edit-description|force)/.test(x));
  if (sub === 'tag') return positional.length === 0 && !args.some((x) => /^-(d|f|a|s|u|m|F)$|^--(delete|force|annotate|sign|message|file)/.test(x));
  if (sub === 'remote') return positional.length === 0 || (positional.length >= 1 && ['show', 'get-url'].includes(positional[0]));
  if (sub === 'stash') return positional[0] === 'list' || positional[0] === 'show';
  if (sub === 'config') return args.some((x) => /^(--get|--get-all|--get-regexp|--list|-l)$/.test(x)) && !args.some((x) => /^(--unset|--unset-all|--add|--replace-all|--edit|-e|--rename-section|--remove-section)$/.test(x)) && positional.length <= 1;
  return false;
}

const DESTRUCTIVE_EXES = new Set(['kill', 'pkill', 'killall', 'dd', 'mkfs', 'shutdown', 'reboot', 'halt', 'poweroff', 'crontab', 'systemctl', 'service', 'chroot', 'mount', 'umount']);
const WRITE_FORMS = new Set(['tee', 'rm', 'mv', 'cp', 'truncate', 'install', 'patch', 'ln', 'chmod', 'chown', 'shred', 'rsync', 'dd', 'sed', 'perl', 'awk', 'gawk', 'sort', 'xxd', 'yq', 'tree']);
const FORK_BOMB = /:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:/;

function rmIsRecursive(argv) {
  return argv.slice(1).some((a) => a === '--recursive' || (/^-[a-zA-Z]+$/.test(a) && /[rR]/.test(a)));
}
function rmTargets(argv) {
  const t = [];
  let dashdash = false;
  for (const a of argv.slice(1)) {
    if (dashdash) { t.push(a); continue; }
    if (a === '--') { dashdash = true; continue; }
    if (a.startsWith('-')) continue;
    t.push(a);
  }
  return t;
}
/** A token and its whitespace- and '='-separated pieces (so "--output=CLAUDE.md" and "w CLAUDE.md" are seen). */
function pieces(tok) {
  const out = [tok];
  for (const p of String(tok).split(/[\s=]+/)) if (p && p !== tok) out.push(p);
  return out;
}


// Reading rules for the shell. They hold in every mode.

const PATTERN_FIRST = new Set(['grep', 'egrep', 'fgrep', 'sed', 'awk', 'gawk', 'jq', 'yq', 'perl']);   // the first operand is a program, not a file
const NAMES_ONLY = new Set(['ls', 'find', 'tree', 'stat', 'file', 'du', 'df', 'echo', 'printf', 'test', '[', 'basename', 'dirname', 'realpath', 'readlink', 'mkdir', 'rmdir', 'touch', 'chmod', 'chown', 'git']);   // a wildcard here shows no file contents (the guard filters git's patches)
const GIT_OBJECT_READERS = new Set(['show', 'cat-file', 'diff', 'difftool', 'log', 'blame', 'annotate', 'archive', 'rev-parse']);

/**
 * The unreadable file that a shell word names, or null. Beyond the word itself and its "key=value" parts,
 * two further places are searched: the path of a Git revision ("HEAD:.env"), which need not exist in the
 * working tree, and names inside program text ("open('.env')"), which count only when the file exists.
 */
function unreadableIn(word, dirs, { git = false, anyDir = false } = {}) {
  const hit = (name, mustExist) => name && !name.startsWith('-') && dirs.some((dir) => {
    const lexical = normalizeLikePi(name, dir);
    return [lexical, canonicalize(lexical)].some((p) => isUnreadable(p) && (!mustExist || anyDir || fs.existsSync(p)));
  });
  return pieces(word).find((p) => hit(p, false))
    || (git && word.split(':').slice(1).find((p) => hit(p, false)))
    || word.split(/[\s=:'"`(),;<>|&@{}[\]]+/).find((p) => hit(p, true))
    || null;
}

/** "{a,b}" written out, as bash does before it looks for files. A range such as {1..9} becomes "*". */
function expandBraces(word) {
  const m = /\{([^{}]*(?:,|\.\.)[^{}]*)\}/.exec(word);
  if (!m) return [word];
  const parts = m[1].includes(',') ? m[1].split(',') : ['*'];
  return parts.flatMap((p) => expandBraces(word.slice(0, m.index) + p + word.slice(m.index + m[0].length)));
}

/** The unreadable file that a word with wildcards would expand to, or null. */
function unreadableMatch(word, dirs) {
  if (!/[*?[{]/.test(word)) return null;
  for (const w of expandBraces(word.replace(/^~(?=\/|$)/, os.homedir()))) {
    let found = path.isAbsolute(w) ? ['/'] : dirs;
    for (const seg of w.split('/').filter((x) => x && x !== '.')) {
      if (!/[*?[]/.test(seg)) { found = found.map((d) => path.join(d, seg)); continue; }
      const re = nameRegex(seg.replace(/\[[^\]]+\]/g, '?'));
      found = found.flatMap((d) => {
        try { return fs.readdirSync(d).filter((n) => re.test(n) && (!n.startsWith('.') || seg.startsWith('.'))).map((n) => path.join(d, n)); } catch { return []; }
      });
    }
    const bad = found.find((p) => isUnreadable(p) || isUnreadable(canonicalize(p)));
    if (bad) return bad;
  }
  return null;
}

/** The words of a command that can name files: for grep, sed and similar commands without the pattern or program. */
function fileOperands(exe, argv) {
  const rest = argv.slice(1);
  if (!PATTERN_FIRST.has(exe) || rest.some((a) => /^-[ef]|^--(regexp|expression|file)(=|$)/.test(a))) return rest;
  const program = rest.findIndex((a) => !a.startsWith('-'));
  return rest.filter((_, i) => i !== program);
}

/** A command that searches the contents of whole directories. */
function isRecursiveSearch(exe, argv) {
  if (['rg', 'rgrep', 'ag', 'ack'].includes(exe)) return !isVersionQuery(argv) && !argv.includes('--files');   // --files lists names only
  if (exe === 'git') return gitSubcommand(argv).sub === 'grep';
  return ['grep', 'egrep', 'fgrep'].includes(exe) && argv.slice(1).some((a) => /^--(rec|deref|directories)|^-[a-zA-Z]*[rR]|^-d/.test(a));
}

/** Refuse a command that would show the contents of an unreadable file; null when it does not. */
function vetReading(mode, dirs, c, argvIn, anyDir) {
  let argv = argvIn;
  if (/^(sudo|doas)$/.test(path.basename(argv[0] || ''))) {   // judge the command behind sudo
    let i = 1;
    while (i < argv.length && argv[i].startsWith('-')) i += /^-[ughpCDRT]$/.test(argv[i]) ? 2 : 1;
    argv = stripWrappers(argv.slice(i)).argv;
  }
  const exe = argv.length ? path.basename(argv[0]) : null;
  const words = [...c.argv, ...c.redirects.map((r) => r.target)].filter((w) => w && !w.startsWith('&'));
  for (const w of words) {
    const name = unreadableIn(w, dirs, { git: exe === 'git', anyDir });
    if (name) return block('secret-access', `piGent policy (mode ${mode}): ${name} holds credentials or is listed as unreadable, and is never touched by an agent.`);
  }
  if (exe === 'git' && GIT_OBJECT_READERS.has(gitSubcommand(argv).sub)) {
    const old = gitSubcommand(argv).args.flatMap((a) => a.split(':').slice(1)).find((p) => p && protectedCategory(path.resolve('/', p)));   // a path inside the repository
    if (old) return block('protected-file', `piGent policy (mode ${mode}): ${old} is a protected file, and its earlier versions are not read from the Git history.`);
  }
  if (isRecursiveSearch(exe, argv)) {
    return { allow: false, category: 'secret-access', reason: `piGent policy (mode ${mode}): a recursive search in the shell can print files that hold credentials. Use the grep tool, which leaves those files out.` };
  }
  if (!NAMES_ONLY.has(exe)) {
    for (const w of exe ? fileOperands(exe, argv) : c.argv) {   // without exe: the words of a loop header, "for f in *.md"
      const file = unreadableMatch(w, dirs);
      if (file) return block('secret-access', `piGent policy (mode ${mode}): the wildcard ${w} includes ${path.basename(file)}, which holds credentials or is listed as unreadable. Name the files you need one by one.`);
    }
  }
  return null;
}

/** Vet a bash command for the given mode. */
export function checkBash(mode, root, command, depth = 0) {
  if (typeof command !== 'string') return block('invalid-command', `piGent policy (mode ${mode}): bash was called without a command.`);
  const full = mode === 'full';   // full mode applies the reading rules only
  if (depth > 4) return block('substitution', `piGent policy (mode ${mode}): command substitution nested too deeply to vet.`);
  const rootLex = path.resolve(root);
  const rootCanon = canonicalize(rootLex);
  const ci = isCaseInsensitiveFs(rootCanon);
  const same = (a, b) => fold(a, ci) === fold(b, ci);
  if (!full && FORK_BOMB.test(command)) return block('destructive', `piGent policy (mode ${mode}): fork bomb refused.`);
  const { commands, substitution, subs } = splitCommands(command);

  if (mode === 'investigate' && substitution) {
    return block('substitution', `piGent policy (mode investigate): command or process substitution cannot be vetted; write the command without $(…), backticks or <(…).`);
  }
  if (mode === 'implement' || full) {
    for (const inner of subs) { const d = checkBash(mode, root, inner, depth + 1); if (!d.allow) return d; }
  }

  const protTok = (tok) => pieces(tok).some((p) => { const cat = protectedCategory(normalizeLikePi(p, rootLex)); return cat === 'protected-file' || cat === 'protected-dir'; });
  let cdSeen = false;
  let dirs = [rootLex];     // every directory the commands may run in, as far as `cd` names it literally
  let anyDir = false;       // a change to a directory that the text does not name
  for (const c of commands) {
    const { argv, seen } = stripWrappers(c.argv);
    const exe = argv.length ? path.basename(argv[0]) : null;
    if (seen.has('cd')) { cdSeen = true; anyDir = true; }
    const refused = vetReading(mode, dirs, c, argv, anyDir);
    if (refused) return refused;
    if (exe === 'cd' || exe === 'pushd' || exe === 'popd') {
      cdSeen = true;
      const to = argv.slice(1).filter((a) => !a.startsWith('-'));
      if (to.length === 1 && !/[$`*?[{]/.test(to[0]) && dirs.length < 32) dirs = [...dirs, ...dirs.map((d) => normalizeLikePi(to[0], d))];
      else anyDir = true;
    }
    if (full) continue;
    if (seen.has('sudo')) return block('sudo', `piGent policy (mode ${mode}): sudo/doas are never allowed.`);
    if (seen.has('env-S')) return block('not-vettable', `piGent policy (mode ${mode}): env -S hides a command line that cannot be vetted.`);

    if (mode === 'investigate' || mode === 'read') {
      const bad = c.redirects.find((r) => !harmlessRedirect(r));
      if (bad) return block('redirect', `piGent policy (mode ${mode}): output redirection to ${bad.target} writes a file; investigation is read-only.`);
      if (seen.has('nohup') || seen.has('xargs') || seen.has('exec')) return block('not-allowlisted', `piGent policy (mode ${mode}): ${[...seen].filter((x) => x !== 'header').join(', ')} is not in the read-only allowlist.`);
      if (!exe) continue; // assignments, reserved words or a loop header only
      if (isTestRunner(argv)) continue;
      if (!INVESTIGATE_ALLOW.has(exe)) return block('not-allowlisted', `piGent policy (mode ${mode}): '${exe}' is not in the read-only allowlist; if the task needs it, the run needs implement mode. Say so in your report.`);
      const w = investigateWriteOption(exe, argv);
      if (w) return block('mutation', `piGent policy (mode ${mode}): ${w}; investigation is read-only.`);
      if (exe === 'find' && argv.some((a) => FIND_MUTATORS.has(a))) return block('mutation', `piGent policy (mode ${mode}): find with ${argv.find((a) => FIND_MUTATORS.has(a))} can modify files; investigation is read-only.`);
      if (exe === 'git' && !gitReadOnly(argv)) return block('mutation', `piGent policy (mode ${mode}): git ${gitSubcommand(argv).sub} changes repository state; investigation is read-only.`);
      continue;
    }

    // implement mode: redirects first, so a bare "> CLAUDE.md" is caught
    const badRedirect = c.redirects.find((r) => !harmlessRedirect(r) && protTok(r.target));
    if (badRedirect) return block('protected-write', `piGent policy (mode implement): writing to ${badRedirect.target} is refused; it is a protected path.`);
    if (!exe) continue;
    if (DESTRUCTIVE_EXES.has(exe) || exe.startsWith('mkfs')) return block('destructive', `piGent policy (mode implement): '${exe}' is not allowed.`);
    if (exe === 'rm' && rmIsRecursive(argv)) {
      const targets = rmTargets(argv);
      if (!targets.length) return block('destructive', `piGent policy (mode implement): recursive rm without an explicit target cannot be vetted.`);
      if (cdSeen) return block('destructive', `piGent policy (mode implement): recursive rm after a directory change cannot be vetted; run rm with a path under the workspace root in its own command.`);
      for (const t of targets) {
        if (/[$*?`{}]/.test(t) || ['/', '~', '.', '..', './', '../', '*', './*'].includes(t)) return block('destructive', `piGent policy (mode implement): recursive rm of '${t}' refused; name a concrete path under the workspace root.`);
        const lex = normalizeLikePi(t, rootLex);
        const canon = canonicalize(lex);
        if (same(lex, rootLex) || same(canon, rootCanon) || !isUnderRoot(lex, rootLex, ci) || !isUnderRoot(canon, rootCanon, ci)) {
          return block('destructive', `piGent policy (mode implement): recursive rm of '${t}' resolves outside the workspace root or to the root itself.`);
        }
      }
    }
    if (exe === 'git') {
      const { sub, args } = gitSubcommand(argv);
      const positional = args.filter((x) => !x.startsWith('-'));
      if (sub === 'push') return block('destructive', `piGent policy (mode implement): git push is outward-facing and is left to the user.`);
      if (sub === 'clean') return block('destructive', `piGent policy (mode implement): git clean is refused.`);
      if (sub === 'reset' && args.includes('--hard')) return block('destructive', `piGent policy (mode implement): git reset --hard is refused.`);
      if (sub === 'checkout' && positional.includes('.')) return block('destructive', `piGent policy (mode implement): git checkout of the whole tree is refused.`);
      if (sub === 'restore' && positional.includes('.')) return block('destructive', `piGent policy (mode implement): git restore of the whole tree is refused.`);
      if (sub === 'branch' && args.some((x) => x === '-D' || (x === '--delete' && args.includes('--force')))) return block('destructive', `piGent policy (mode implement): forced branch deletion is refused.`);
      if (sub === 'remote' && positional.length && !['show', 'get-url'].includes(positional[0])) return block('destructive', `piGent policy (mode implement): changing git remotes is refused.`);
      if (sub === 'apply' && argv.some((a) => protTok(a))) return block('protected-write', `piGent policy (mode implement): git apply touching a protected path is refused.`);
      if (args.some((a) => /^--output(=|$)/.test(a)) && argv.some((a) => protTok(a))) return block('protected-write', `piGent policy (mode implement): git --output to a protected path is refused.`);
    }
    // a protected file named together with a write form
    if (WRITE_FORMS.has(exe)) {
      let writes = true;
      if (exe === 'sed' || exe === 'perl') writes = argv.some(SED_INPLACE) || sedScripts(argv).scripts.some((sc) => /(^|[;\n{])\s*(?:[^;\n{]*?)?\b[wW]\s+\S/.test(sc)) || (exe === 'perl' && argv.some((a) => /^-[a-zA-Z]*i/.test(a)));
      if (exe === 'awk' || exe === 'gawk') writes = argv.some((a) => !a.startsWith('-') && />/.test(a));
      if (exe === 'sort') writes = argv.some((a) => a === '-o' || /^--output(=|$)/.test(a));
      if (exe === 'yq') writes = argv.some((a) => a === '-i' || a === '--inplace' || a === '--in-place');
      if (exe === 'xxd') writes = argv.some((a) => a === '-r' || a === '-revert');
      if (exe === 'tree') writes = argv.some((a) => a === '-o');
      const hit = argv.slice(1).find((a) => protTok(a));
      if (writes && hit) return block('protected-write', `piGent policy (mode implement): ${exe} writing ${hit} is refused; it is a protected path.`);
    }
  }
  return allow();
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * @param {string} mode  read | investigate | implement | full
 * @param {string} root  workspace root (absolute)
 * @param {string} toolName  pi tool name
 * @param {object} input  the tool's input object
 */
export function decide(mode, root, toolName, input = {}) {
  if (!MODES.includes(mode)) return block('bad-mode', `piGent policy: unknown mode '${mode}'.`);
  if (POLICY.error) return block('bad-policy-file', `piGent policy: ${POLICY.error}. No tool call is allowed until the file is corrected.`);
  if (!root || !path.isAbsolute(root)) return block('bad-root', `piGent policy: workspace root must be absolute.`);
  if (!TOOLS_BY_MODE[mode].includes(toolName)) {
    return block('tool-not-allowed', `piGent policy (mode ${mode}): the '${toolName}' tool is not available in this mode.`);
  }
  const inp = input && typeof input === 'object' ? input : {};
  switch (toolName) {
    case 'edit':
    case 'write':
      return checkPath(mode, root, inp.path, toolName);
    case 'bash':
      return checkBash(mode, root, inp.command);
    case 'read':
      return checkRead(mode, root, inp.path);
    case 'grep':
      return checkSearch(mode, root, inp);
    default:
      return allow();
  }
}

// ---------------------------------------------------------------------------
// CLI (used by the tests):  node pigent-policy.mjs decide --mode M --root R --tool T --input '<json>'
//                           node pigent-policy.mjs batch <cases.jsonl>   (one {mode,root,tool,input} per line)
//                           node pigent-policy.mjs split "<command>"
// ---------------------------------------------------------------------------

function cliArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { const k = a.slice(2); const v = argv[i + 1]; if (v !== undefined && !v.startsWith('--')) { out[k] = v; i++; } else out[k] = true; }
    else out._.push(a);
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = cliArgs(process.argv.slice(2));
  const sub = args._[0];
  if (sub === 'decide') {
    let input = {};
    try { input = args.input ? JSON.parse(args.input) : {}; } catch (e) { console.error(`bad --input JSON: ${e.message}`); process.exit(2); }
    const d = decide(args.mode || 'investigate', args.root || process.cwd(), args.tool || 'bash', input);
    process.stdout.write(JSON.stringify(d) + '\n');
    process.exit(d.allow ? 0 : 1);
  } else if (sub === 'batch') {
    const lines = fs.readFileSync(args._[1], 'utf8').split('\n').filter((l) => l.trim());
    for (const l of lines) {
      const c = JSON.parse(l);
      const d = decide(c.mode, c.root, c.tool, c.input);
      process.stdout.write(JSON.stringify({ ...c, ...d }) + '\n');
    }
  } else if (sub === 'split') {
    process.stdout.write(JSON.stringify(splitCommands(args._[1] ?? ''), null, 2) + '\n');
  } else {
    console.error('usage: pigent-policy.mjs decide --mode M --root R --tool T --input JSON | batch cases.jsonl | split "cmd"');
    process.exit(2);
  }
}
