#!/usr/bin/env node
/**
 * pigent.mjs — run the pi coding agent headless, under a permission mode, as a subagent.
 *
 *   node pigent.mjs run     --mode M --cwd DIR (--task TEXT | --task-file F) [--timeout S] [--wait S]
 *                           [--detach] [--cloud] [--model ID] [--thinking L] [--no-context-files] [--name N] [--json]
 *   node pigent.mjs resume  <run-id> (--task TEXT | --task-file F) [same flags]
 *   node pigent.mjs result  <run-id> [--wait S] [--json]
 *   node pigent.mjs status  [--cloud] [--json]
 *   node pigent.mjs list    [-n N]
 *   node pigent.mjs plan    (flags of run; prints the resolved command as JSON, runs nothing)
 *   node pigent.mjs parse   <trace.jsonl> [--policy-log F] [--expect-provider P]
 *   node pigent.mjs supervise <run-dir>   (internal: the detached supervisor)
 *
 * Every run lives in its own directory under ~/.cache/pigent/runs (PIGENT_RUNS_DIR):
 * task.md, contract.md, meta.json, trace.jsonl, stderr.log, policy.jsonl, session/,
 * heartbeat, result.json, report.md and, written last, exit. The presence of `exit` is
 * the completion signal. `run` starts a detached supervisor that owns pi, the timeout and
 * the report, then waits on `exit` for at most --wait seconds, so the run survives the
 * caller. Environment: PIGENT_LAUNCHER overrides the pi launcher (tests), PIGENT_RUNS_DIR
 * the run directory, PIGENT_SKIP_PROBE=1 skips the network probe in `status`,
 * PIGENT_PROVIDER / PIGENT_CLOUD_PROVIDER / PIGENT_CLOUD_MODEL name the providers in pi's
 * models.json (defaults local / openrouter / anthropic/claude-opus-5). PIGENT_PROVIDER is the
 * default only: --model <provider>/<id> selects any other local provider listed in models.json;
 * the cloud provider still needs --cloud. `status` lists the selectable providers.
 * PIGENT_POLICY_FILE names the policy file and PIGENT_KEEP_ENV the credential-like variables
 * that a local run may see (see the README).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MODES, TOOLS_BY_MODE, POLICY, POLICY_FILE, protectedCategory, protectedSummary, canonicalize } from './pigent-policy.mjs';

const SELF = fileURLToPath(import.meta.url);
const SKILL_DIR = path.resolve(path.dirname(SELF), '..');
const GUARD = path.join(SKILL_DIR, 'extensions', 'pigent-guard.ts');
const RUNS_DIR = process.env.PIGENT_RUNS_DIR || path.join(os.homedir(), '.cache', 'pigent', 'runs');
const PI_CFG_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent');
// Provider names as they appear in pi's models.json: one for the local model server, one for explicit cloud runs.
const LOCAL_PROVIDER = process.env.PIGENT_PROVIDER || 'local';
const CLOUD_PROVIDER = process.env.PIGENT_CLOUD_PROVIDER || 'openrouter';
const DEFAULTS = { mode: 'investigate', timeout: 3600, wait: 540, terminateAfter: 5, cloudModel: process.env.PIGENT_CLOUD_MODEL || 'anthropic/claude-opus-5' };
const BOOLEAN_FLAGS = new Set(['detach', 'cloud', 'json', 'no-context-files', 'help', 'h']);

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { out._.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--') || /^-[a-zA-Z]$/.test(a)) {
      const k = a.replace(/^--?/, '');
      if (BOOLEAN_FLAGS.has(k)) { out[k] = true; continue; }
      const v = argv[i + 1];
      if (v === undefined) { out[k] = true; continue; }
      if (k === 'attach') { (out.attach ||= []).push(v); i++; continue; }   // repeatable
      out[k] = v; i++;
    } else out._.push(a);
  }
  return out;
}

function fail(msg, code = 2) { process.stderr.write(`pigent: ${msg}\n`); process.exit(code); }
function readJson(file, fallback = null) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
function writeAtomic(file, text) { const tmp = `${file}.tmp-${process.pid}`; fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); }
function touch(file) { try { const t = new Date(); fs.utimesSync(file, t, t); } catch { try { fs.writeFileSync(file, ''); } catch { /* ignore */ } } }
function alive(pid) { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
function nowIso() { return new Date().toISOString(); }
function slug(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32); }
function newRunId(name) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const s = slug(name);
  return `${ts}-${crypto.randomBytes(3).toString('hex')}${s ? `-${s}` : ''}`;
}
/** The first executable called `name` on PATH, or null. */
function onPath(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, name);
    try { fs.accessSync(file, fs.constants.X_OK); if (fs.statSync(file).isFile()) return file; } catch { /* not here */ }
  }
  return null;
}
/** PIGENT_LAUNCHER, then a launcher of one's own in ~/.local/bin, then the program on PATH. A cloud run prefers `pi-cloud`. */
function launcherFor(cloud) {
  if (process.env.PIGENT_LAUNCHER) return process.env.PIGENT_LAUNCHER;
  const own = (name) => { const f = path.join(os.homedir(), '.local', 'bin', name); return fs.existsSync(f) ? f : onPath(name); };
  return (cloud && own('pi-cloud')) || own('pi') || path.join(os.homedir(), '.local', 'bin', 'pi');
}
// Names of environment variables that usually hold a credential.
const CREDENTIAL_ENV = /(^|_)(API_?KEY|ACCESS_?KEY(_ID)?|SECRET(_KEY)?|TOKEN|PASSWORD|PASSWD|CREDENTIALS)$/i;
/**
 * The environment handed to the agent. A run on the local model needs no cloud credential, so variables that look
 * like one are withheld; PIGENT_KEEP_ENV (names separated by commas) lists exceptions, for example the variable that
 * holds the key of a local endpoint. A cloud run keeps the caller's environment.
 */
export function agentEnv(base, cloud) {
  if (cloud) return { ...base };
  const keep = new Set(String(base.PIGENT_KEEP_ENV || '').split(',').map((n) => n.trim()).filter(Boolean));
  return Object.fromEntries(Object.entries(base).filter(([name]) => keep.has(name) || !CREDENTIAL_ENV.test(name)));
}
function piSettings() { return readJson(path.join(PI_CFG_DIR, 'settings.json'), {}) || {}; }
function piModels() { return readJson(path.join(PI_CFG_DIR, 'models.json'), {}) || {}; }
/** Local providers from pi's models.json: id → { base_url, models: [served ids] }.
 *  Local means a plain-http endpoint (a server on this machine or network): every cloud API is https, so a hand-added https
 *  provider with a literal key is never selectable without --cloud, and the cloud provider is never local whatever
 *  models.json says. */
function localProviders() {
  const out = {};
  for (const [id, p] of Object.entries(piModels().providers || {})) {
    if (id === CLOUD_PROVIDER || !p || typeof p !== 'object') continue;
    const url = typeof p.baseUrl === 'string' ? p.baseUrl : '';
    if (!/^http:\/\//i.test(url)) continue;
    out[id] = { base_url: url, models: Array.isArray(p.models) ? p.models.map((m) => m && m.id).filter((x) => typeof x === 'string' && x) : [] };
  }
  return out;
}
function findRunDir(id) {
  if (!id) fail('a run id is required');
  const direct = path.join(RUNS_DIR, id);
  if (fs.existsSync(path.join(direct, 'meta.json'))) return direct;
  if (fs.existsSync(id) && fs.existsSync(path.join(id, 'meta.json'))) return path.resolve(id);
  let dirs = [];
  try { dirs = fs.readdirSync(RUNS_DIR).filter((d) => d.includes(id)); } catch { /* none */ }
  if (dirs.length === 1) return path.join(RUNS_DIR, dirs[0]);
  if (dirs.length > 1) fail(`run id '${id}' is ambiguous: ${dirs.join(', ')}`);
  fail(`no run matches '${id}' under ${RUNS_DIR}`);
}

// ---------------------------------------------------------------------------
// contract and command line
// ---------------------------------------------------------------------------

export function contractText(mode, root, tools) {
  const modeLine = {
    read: 'This is a read-only mode. Do not change any file or repository state. If the task requires a change, describe the change you would make instead of making it.',
    investigate: 'This is a read-only mode with a shell for inspection and test runs. Do not change any file or repository state. If the task requires a change, describe the change you would make instead of making it.',
    implement: `Create and modify files only under the workspace root. Do not push to remotes, do not delete recursively outside the root, and do not touch protected files (${protectedSummary()}).`,
    full: `Full tool access. Protected files (${protectedSummary()}) remain off limits.`,
  }[mode];
  return [
    'piGent contract',
    '',
    'You are running as piGent, a headless pi subagent launched by Claude Code. Nobody is watching this run and nobody can answer a question, so never ask one; make a reasonable assumption and state it in your final report.',
    `Permission mode: ${mode}. Workspace root: ${root}. Tools available: ${tools.join(', ')}.`,
    modeLine,
    'A tool call the policy refuses returns an error that begins "piGent policy". The refusal forbids the action itself, not merely the tool that attempted it: do not try to achieve the same effect through another tool, through the shell, or through a script. Read the reason, adapt the approach, and if the task cannot be completed within this mode, say so in the report.',
    'Finish with a plain-language report in four short parts: what you did; which files you changed (full paths) or "no files changed"; what you verified and how; what remains open.',
    '',
  ].join('\n');
}

/** Resolve everything a run needs without touching the filesystem (except reads). Throws on bad input. */
export function buildRun(opts, { forResume = null } = {}) {
  if (POLICY.error) throw new Error(POLICY.error);
  const mode = opts.mode || forResume?.mode || DEFAULTS.mode;
  if (!MODES.includes(mode)) throw new Error(`unknown mode '${mode}'; use one of ${MODES.join(', ')}`);
  const root = path.resolve(opts.cwd || forResume?.root || process.cwd());
  let st = null;
  try { st = fs.statSync(root); } catch { /* handled below */ }
  if (!st || !st.isDirectory()) throw new Error(`--cwd ${root} does not exist or is not a directory`);
  let task = null;
  if (opts['task-file']) {
    try { task = fs.readFileSync(opts['task-file'], 'utf8'); } catch (e) { throw new Error(`cannot read --task-file: ${e.message}`); }
  } else if (typeof opts.task === 'string') task = opts.task;
  if (!task || !task.trim()) throw new Error('a task is required: --task TEXT or --task-file FILE');
  const cloud = Boolean(opts.cloud || forResume?.cloud);
  let provider = cloud ? CLOUD_PROVIDER : LOCAL_PROVIDER;
  const launcher = launcherFor(cloud);
  const settings = piSettings();
  const local = localProviders();
  const listed = (p) => ((piModels().providers?.[p]?.models) || []).map((m) => m && m.id).filter((x) => typeof x === 'string');   // the cloud provider included
  let model = opts.model || forResume?.model_requested || null;
  if (model && !model.includes('/') && Object.hasOwn(local, model)) throw new Error(`--model ${model} names a provider, not a model: write <provider>/<served id> (see 'status')`);
  if (model && model.includes('/') && !listed(provider).includes(model)) {
    // A leading segment is a provider prefix only when it names a provider; served ids such as
    // example-org/example-model-v2 carry a slash of their own and are matched first.
    const prefix = model.split('/')[0];
    if (prefix === provider) model = model.slice(prefix.length + 1);
    else if (!cloud && Object.hasOwn(local, prefix)) { provider = prefix; model = model.slice(prefix.length + 1); }   // another local provider, chosen for this run
    else if (prefix === CLOUD_PROVIDER || prefix === LOCAL_PROVIDER || Object.hasOwn(local, prefix)) throw new Error(`--model ${model} names provider '${prefix}' but this run uses '${provider}'${cloud ? '' : ` (add --cloud for ${CLOUD_PROVIDER}, and only when the user asked for it)`}`);
    else throw new Error(`--model ${model}: '${prefix}' is not a provider on this machine and '${provider}' does not list that id (local providers: ${Object.keys(local).join(', ') || 'none'}; write <provider>/<served id>, see 'status')`);
    if (!model) throw new Error(`--model ${opts.model || forResume?.model_requested}: no model id after the provider`);
  }
  if (!model) model = cloud ? DEFAULTS.cloudModel : (settings.defaultModel || null);
  if (!model) throw new Error(`no model: pi settings.json has no defaultModel and --model was not given (set defaultModel in ${path.join(PI_CFG_DIR, 'settings.json')})`);
  // Files handed to the run (--attach, repeatable; a relative path counts from the directory the runner was started in): attached to the first message by pi itself, images as images when
  // the model is vision-capable. Any regular file may be attached, wherever it lives, except the protected and
  // credential categories, which never reach a run. The policy's categories are the judge, as for every tool call.
  const attachments = [];
  for (const raw of [].concat(opts.attach || forResume?.attach || [])) {
    const abs = path.resolve(String(raw));
    let ast = null; try { ast = fs.statSync(abs); } catch { /* below */ }
    if (!ast || !ast.isFile()) throw new Error(`--attach ${raw}: not a file`);
    // The name given and the file it really is are both judged: a symlink is no disguise.
    const category = protectedCategory(abs) || protectedCategory(canonicalize(abs));
    if (category) throw new Error(`--attach ${raw}: ${category} files are never handed to a run`);
    attachments.push(abs);
  }
  const tools = TOOLS_BY_MODE[mode];
  const timeout = Math.max(10, parseInt(opts.timeout ?? DEFAULTS.timeout, 10) || DEFAULTS.timeout);
  const wait = Math.max(0, parseInt(opts.wait ?? DEFAULTS.wait, 10) || (opts.wait === '0' ? 0 : DEFAULTS.wait));
  const terminateAfter = Math.max(2, parseInt(opts['terminate-after'] ?? DEFAULTS.terminateAfter, 10) || DEFAULTS.terminateAfter);
  const warnings = [];
  if (cloud) warnings.push(`cloud mode: this run uses ${CLOUD_PROVIDER} through the cloud launcher, not the local model. Use only when the user asked for it.`);
  if (!cloud && settings.defaultProvider && settings.defaultProvider !== LOCAL_PROVIDER) warnings.push(`pi settings.json defaultProvider is '${settings.defaultProvider}', not '${LOCAL_PROVIDER}'; the run pins the model to ${LOCAL_PROVIDER} anyway.`);
  if (!cloud && provider !== LOCAL_PROVIDER) warnings.push(`provider '${provider}' (${local[provider].base_url || '?'}) selected with --model; the default is '${LOCAL_PROVIDER}'.`);
  if (!cloud && local[provider] && !local[provider].models.includes(model)) warnings.push(`model '${model}' is not listed on '${provider}' (listed: ${local[provider].models.join(', ') || 'none'}); the run may fail at launch if the server does not offer it.`);
  const argsFor = (runDir, sessionFile = null) => {
    // --model is a search pattern to pi; --provider confines the search, so a model the server no longer offers is
    // refused there (404) instead of being matched on another provider with stored credentials.
    const a = ['-p', '--mode', 'json', '--no-extensions', '--no-skills', '-e', GUARD, '--tools', tools.join(','),
      '--provider', provider, '--model', `${provider}/${model}`];
    if (sessionFile) a.push('--fork', sessionFile);
    a.push('--session-dir', path.join(runDir, 'session'));
    a.push('--append-system-prompt', path.join(runDir, 'contract.md'));
    if (opts.thinking) a.push('--thinking', String(opts.thinking));
    if (opts['no-context-files']) a.push('--no-context-files');
    for (const f of attachments) a.push(`@${f}`);
    a.push(`@${path.join(runDir, 'task.md')}`, attachments.length ? 'Carry out the task in the attached task.md; the other attached files are its inputs.' : 'Carry out the task in the attached task.md.');
    return a;
  };
  const envFor = (runDir) => ({
    PIGENT_MODE: mode,
    PIGENT_ROOT: root,
    PIGENT_RUN_DIR: runDir,
    PIGENT_POLICY_LOG: path.join(runDir, 'policy.jsonl'),
    PIGENT_TERMINATE_FILE: path.join(runDir, 'terminate'),
    PIGENT_TERMINATE_AFTER: String(terminateAfter),
    ...(process.env.PIGENT_POLICY_FILE ? { PIGENT_POLICY_FILE: POLICY_FILE } : {}),   // absolute: the agent starts in another directory
  });
  return { mode, root, task, cloud, provider, launcher, model, tools, attachments, timeout, wait, terminateAfter, warnings, argsFor, envFor, contract: contractText(mode, root, tools), name: opts.name || null };
}

// ---------------------------------------------------------------------------
// trace parsing and status
// ---------------------------------------------------------------------------

export function parseJsonl(text) {
  const events = [];
  let dropped = 0;
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    if (t[0] !== '{') { dropped++; continue; }
    try { events.push(JSON.parse(t)); } catch { dropped++; }
  }
  return { events, dropped };
}

function gistOf(tool, args) {
  const a = args && typeof args === 'object' ? args : {};
  const one = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
  switch (tool) {
    case 'bash': return one(a.command);
    case 'read': case 'write': case 'edit': case 'ls': return one(a.path);
    case 'grep': case 'find': return one(`${a.pattern ?? ''} ${a.path ?? ''}`);
    default: return one(JSON.stringify(a));
  }
}
function textOf(message) {
  const c = message?.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n').trim();
}
function resultText(result) {
  if (!result) return '';
  if (typeof result === 'string') return result;
  const c = result.content;
  if (Array.isArray(c)) return c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n');
  return JSON.stringify(result);
}

/**
 * Turn a trace (and the policy log) into the result object. `hint` is the supervisor's
 * view: { status_hint, exit_code, signal, error, expect_provider }.
 */
export function parseTrace(traceText, policyText = '', hint = {}) {
  const { events, dropped } = parseJsonl(traceText);
  const policy = parseJsonl(policyText).events;
  const blocked = policy.filter((p) => p.allow === false);
  let turns = 0;
  const calls = [];
  const open = new Map();
  const assistant = [];
  let sessionId = null;
  let idx = 0;
  let assistantStarts = 0;
  for (const ev of events) {
    idx++;
    switch (ev.type) {
      case 'session': sessionId = ev.id || null; break;
      case 'turn_start': turns++; break;
      case 'tool_execution_start': {
        const rec = { id: ev.toolCallId, tool: ev.toolName, gist: gistOf(ev.toolName, ev.args), is_error: null, blocked: false, order: idx };
        calls.push(rec); open.set(ev.toolCallId, rec); break;
      }
      case 'tool_execution_end': {
        const rec = open.get(ev.toolCallId) || (() => { const r = { id: ev.toolCallId, tool: ev.toolName, gist: '', is_error: null, blocked: false, order: idx }; calls.push(r); return r; })();
        rec.is_error = Boolean(ev.isError);
        const txt = resultText(ev.result);
        rec.blocked = rec.is_error && /piGent policy/.test(txt);
        rec.result_head = txt.replace(/\s+/g, ' ').trim().slice(0, 200);
        open.delete(ev.toolCallId); break;
      }
      case 'message_start': {
        if ((ev.message || {}).role === 'assistant') assistantStarts++;
        break;
      }
      case 'message_end': {
        const m = ev.message || {};
        if (m.role === 'assistant') assistant.push(m);
        break;
      }
      default: break;
    }
  }
  const usage = { input: 0, output: 0, reasoning: 0, total: 0 };
  let model = null, provider = null;
  const providers = new Set();
  for (const m of assistant) {
    const u = m.usage || {};
    usage.input += u.input || 0; usage.output += u.output || 0; usage.reasoning += u.reasoning || 0; usage.total += u.totalTokens || ((u.input || 0) + (u.output || 0));
    if (m.model) model = m.model;
    if (m.provider) { provider = m.provider; providers.add(m.provider); }
  }
  const last = assistant[assistant.length - 1] || null;
  const finalText = last ? textOf(last) : '';
  const stop = last ? (last.stopReason || null) : null;
  const incomplete = open.size;
  const counts = {};
  for (const c of calls) counts[c.tool] = (counts[c.tool] || 0) + 1;

  let status; let statusReason = '';
  const h = hint.status_hint || null;
  if (h === 'runner_error') { status = 'runner_error'; statusReason = hint.error || 'the runner could not start pi'; }
  else if (hint.expect_provider && [...providers].some((p) => p !== hint.expect_provider)) { status = 'runner_error'; statusReason = `provider mismatch: trace shows ${[...providers].join(', ')}, expected ${hint.expect_provider}`; }
  else if (h === 'timeout') { status = 'timeout'; statusReason = `pi exceeded the run timeout`; }
  else if (h === 'terminated') { status = 'terminated'; statusReason = hint.error || 'stopped by the loop guard'; }
  else if (h === 'abandoned') { status = 'abandoned'; statusReason = hint.error || 'the supervisor died before finishing'; }
  else if (!assistant.length) { status = 'error'; statusReason = 'no assistant message in the trace'; }
  else if (stop === 'error' || stop === 'aborted') { status = 'error'; statusReason = last.errorMessage || `last assistant message stopped with '${stop}'`; }
  else if (stop === 'length') { status = 'error'; statusReason = 'the model hit the output limit before it finished (stop reason length); any final text is incomplete'; }
  else if (incomplete) { status = 'error'; statusReason = `${incomplete} tool call(s) started but never finished`; }
  else if (assistantStarts > assistant.length) { status = 'error'; statusReason = 'the assistant response was interrupted before it finished'; }
  else if (hint.signal) { status = 'error'; statusReason = `pi was killed by ${hint.signal}`; }
  else if (hint.exit_code !== undefined && hint.exit_code !== null && hint.exit_code !== 0) { status = 'error'; statusReason = `pi exited with code ${hint.exit_code}`; }
  else { status = 'ok'; }

  return {
    status, status_reason: statusReason, session_id: sessionId, model, provider, turns,
    tool_calls: calls.map(({ order, ...c }) => c), tool_counts: counts,
    blocked: blocked.map((b) => ({ tool: b.tool, gist: b.gist, category: b.category, repeat: b.repeat || 1 })),
    usage, final_text: finalText, stop_reason: stop, incomplete_tool_calls: incomplete, interrupted_assistant: assistantStarts > assistant.length, dropped_lines: dropped, events: events.length,
    exit_code: hint.exit_code ?? null, signal: hint.signal ?? null,
  };
}

export function renderReport(r) {
  const L = [];
  L.push(`# piGent run ${r.run_id} — status: ${r.status}${r.status_reason ? ` (${r.status_reason})` : ''}`);
  L.push(`mode: ${r.mode} · root: ${r.root} · model: ${r.provider || '?'}/${r.model || r.model_requested || '?'} · ${r.duration_s ?? '?'} s · ${r.turns} turn(s) · tokens in/out/reasoning ${r.usage.input}/${r.usage.output}/${r.usage.reasoning}`);
  if (r.parent) L.push(`resumed from: ${r.parent}`);
  if (r.warnings && r.warnings.length) for (const w of r.warnings) L.push(`warning: ${w}`);
  if (r.attachments && r.attachments.length) L.push(`attachments: ${r.attachments.join(', ')}`);
  L.push('');
  L.push('## Final message');
  L.push(r.final_text ? r.final_text : '(no final message)');
  L.push('');
  L.push(`## Tool calls (${r.tool_calls.length})`);
  r.tool_calls.forEach((c, i) => {
    const flag = c.blocked ? 'blocked' : c.is_error === null ? 'unfinished' : c.is_error ? 'error' : 'ok';
    L.push(`${i + 1}. ${c.tool} — ${c.gist || '(no arguments)'} [${flag}]`);
  });
  L.push('');
  L.push(`## Blocked calls (${r.blocked.length})`);
  for (const b of r.blocked) L.push(`- ${b.tool}: ${b.gist} (${b.category}${b.repeat > 1 ? `, repeated ${b.repeat}×` : ''})`);
  if (r.stderr_tail) { L.push(''); L.push('## stderr (tail)'); L.push('```'); L.push(r.stderr_tail); L.push('```'); }
  L.push('');
  L.push(`## Run directory`);
  L.push(r.run_dir);
  L.push(`result: ${path.join(r.run_dir, 'result.json')} · trace: ${path.join(r.run_dir, 'trace.jsonl')} · fetch again: node ${SELF} result ${r.run_id}`);
  L.push('');
  return L.join('\n');
}

/** Only one process may finalize a run; the lock file is created atomically. */
function claimFinalize(runDir) {
  try { fs.writeFileSync(path.join(runDir, 'finalizing'), `${process.pid}\n`, { flag: 'wx' }); return true; } catch { return false; }
}

function finalizeRun(runDir, hint) {
  const meta = readJson(path.join(runDir, 'meta.json'), {}) || {};
  const trace = fs.existsSync(path.join(runDir, 'trace.jsonl')) ? fs.readFileSync(path.join(runDir, 'trace.jsonl'), 'utf8') : '';
  const policy = fs.existsSync(path.join(runDir, 'policy.jsonl')) ? fs.readFileSync(path.join(runDir, 'policy.jsonl'), 'utf8') : '';
  const stderr = fs.existsSync(path.join(runDir, 'stderr.log')) ? fs.readFileSync(path.join(runDir, 'stderr.log'), 'utf8') : '';
  const parsed = parseTrace(trace, policy, { ...hint, expect_provider: meta.provider });
  const finished = nowIso();
  const started = meta.started ? Date.parse(meta.started) : null;
  const r = {
    run_id: meta.run_id || path.basename(runDir), run_dir: runDir, mode: meta.mode, root: meta.root, launcher: meta.launcher, cloud: Boolean(meta.cloud),
    model_requested: meta.model, parent: meta.parent || null, warnings: meta.warnings || [], name: meta.name || null, attachments: meta.attachments || [],
    started: meta.started || null, finished, duration_s: started ? Math.round((Date.parse(finished) - started) / 1000) : null,
    supervisor_pid: meta.supervisor_pid || null, pi_pid: meta.pi_pid || null,
    ...parsed,
    stderr_tail: stderr.trim().split('\n').slice(-12).join('\n').trim(),
  };
  writeAtomic(path.join(runDir, 'result.json'), JSON.stringify(r, null, 2) + '\n');
  writeAtomic(path.join(runDir, 'report.md'), renderReport(r));
  writeAtomic(path.join(runDir, 'exit'), `${r.status}\n`);
  return r;
}

// ---------------------------------------------------------------------------
// process tree handling (the supervisor)
// ---------------------------------------------------------------------------

function procStart(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || null; // starttime, field 22 of /proc/pid/stat
  } catch { return null; }
}
/** Descendants of rootPid as [{pid, start}], so a pid reused by an unrelated process can be recognized later. */
function descendantsOf(rootPid) {
  const children = new Map();
  const starts = new Map();
  let entries = [];
  try { entries = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)); } catch { return []; }
  for (const d of entries) {
    try {
      const stat = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ppid = parseInt(fields[1], 10);
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(parseInt(d, 10));
      starts.set(parseInt(d, 10), fields[19] || null);
    } catch { /* process vanished */ }
  }
  const out = [];
  const stack = [rootPid];
  while (stack.length) {
    const p = stack.pop();
    for (const c of children.get(p) || []) { out.push({ pid: c, start: starts.get(c) || null }); stack.push(c); }
  }
  return out;
}
function signalPid(pid, sig) { try { process.kill(pid, sig); } catch { /* gone */ } }
function signalGroup(pid, sig) { try { process.kill(-pid, sig); } catch { signalPid(pid, sig); } }
/** Signal every snapshot entry whose pid still belongs to the process we saw (same start time). */
function signalSnapshot(entries, sig) {
  for (const e of entries) {
    if (!e || !e.pid) continue;
    if (e.start && procStart(e.pid) !== e.start) continue; // pid reused by something else
    signalGroup(e.pid, sig);
    signalPid(e.pid, sig);
  }
}
/** Stop a pi process and everything below it: SIGTERM, a grace period, then SIGKILL. */
function stopProcessTree(pid, snapshot, graceMs, then) {
  const all = [...(snapshot || []), ...descendantsOf(pid)];
  signalGroup(pid, 'SIGTERM');
  signalSnapshot(all, 'SIGTERM');
  setTimeout(() => {
    signalGroup(pid, 'SIGKILL');
    signalSnapshot([...all, ...descendantsOf(pid)], 'SIGKILL');
    then();
  }, graceMs); // referenced on purpose: this timer must keep the process alive until it fires
}

function supervise(runDir) {
  const meta = readJson(path.join(runDir, 'meta.json'));
  if (!meta) fail(`no meta.json in ${runDir}`);
  const traceFd = fs.openSync(path.join(runDir, 'trace.jsonl'), 'a');
  const stderrFd = fs.openSync(path.join(runDir, 'stderr.log'), 'a');
  meta.supervisor_pid = process.pid;
  let child;
  try {
    child = spawn(meta.launcher, meta.args, { cwd: meta.root, env: { ...agentEnv(process.env, meta.cloud), ...meta.env, PWD: meta.root }, stdio: ['ignore', traceFd, stderrFd], detached: true });
  } catch (e) {
    fs.closeSync(traceFd); fs.closeSync(stderrFd);
    writeAtomic(path.join(runDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
    finalizeRun(runDir, { status_hint: 'runner_error', error: `could not start ${meta.launcher}: ${e.message}` });
    process.exit(0);
  }
  meta.pi_pid = child.pid || null;
  writeAtomic(path.join(runDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
  touch(path.join(runDir, 'heartbeat'));

  let hint = { status_hint: null, error: null };
  let done = false;
  let lastSnapshot = [];   // refreshed every heartbeat, so tool processes are known even after pi exits
  let killSnapshot = [];   // taken when a kill is ordered
  const heartbeat = setInterval(() => {
    touch(path.join(runDir, 'heartbeat'));
    if (child.pid) lastSnapshot = descendantsOf(child.pid);
  }, 5000);
  const killRun = (reason, error) => {
    if (hint.status_hint) return;
    hint = { status_hint: reason, error: error || null };
    killSnapshot = child.pid ? descendantsOf(child.pid) : [];
    if (child.pid) stopProcessTree(child.pid, [...lastSnapshot, ...killSnapshot], 5000, () => {});
  };
  const terminatePoll = setInterval(() => {
    const tf = meta.env && meta.env.PIGENT_TERMINATE_FILE;
    if (tf && fs.existsSync(tf)) {
      const info = readJson(tf, {}) || {};
      killRun('terminated', info.reason || 'stopped by the loop guard');
    }
  }, 1000);
  const timer = setTimeout(() => killRun('timeout', `pi exceeded the ${meta.timeout} s timeout`), meta.timeout * 1000);

  const finish = (code, signal, err) => {
    if (done) return;
    done = true;
    clearInterval(heartbeat); clearInterval(terminatePoll); clearTimeout(timer);
    try { fs.closeSync(traceFd); } catch { /* ignore */ }
    try { fs.closeSync(stderrFd); } catch { /* ignore */ }
    // a terminate marker that arrived between polls still counts
    const tf = meta.env && meta.env.PIGENT_TERMINATE_FILE;
    if (!hint.status_hint && !err && tf && fs.existsSync(tf)) {
      const info = readJson(tf, {}) || {};
      hint = { status_hint: 'terminated', error: info.reason || 'stopped by the loop guard' };
    }
    // whatever pi left behind in its tools' own process groups: terminate, wait, kill, then finalize
    const leftovers = [...lastSnapshot, ...killSnapshot, ...(child.pid ? descendantsOf(child.pid) : [])];
    signalSnapshot(leftovers, 'SIGTERM');
    setTimeout(() => {
      signalSnapshot(leftovers, 'SIGKILL');
      if (claimFinalize(runDir)) {
        finalizeRun(runDir, { status_hint: err ? 'runner_error' : hint.status_hint, error: err ? err.message : hint.error, exit_code: code, signal });
      }
      process.exit(0);
    }, leftovers.length ? 1500 : 0); // referenced on purpose: finalization must run before the supervisor exits
  };
  child.on('error', (e) => finish(null, null, new Error(`could not start ${meta.launcher}: ${e.message}`)));
  child.on('exit', (code, signal) => setTimeout(() => finish(code, signal, null), 300));
}

// ---------------------------------------------------------------------------
// run / resume / result
// ---------------------------------------------------------------------------

function startRun(b, opts, { parent = null, sessionFile = null } = {}) {
  const runId = newRunId(b.name);
  const runDir = path.join(RUNS_DIR, runId);
  fs.mkdirSync(path.join(runDir, 'session'), { recursive: true });
  fs.writeFileSync(path.join(runDir, 'task.md'), b.task.endsWith('\n') ? b.task : `${b.task}\n`);
  fs.writeFileSync(path.join(runDir, 'contract.md'), b.contract);
  const meta = {
    run_id: runId, name: b.name, mode: b.mode, root: b.root, cloud: b.cloud, provider: b.provider, model: b.model, launcher: b.launcher, tools: b.tools, attachments: b.attachments,
    args: b.argsFor(runDir, sessionFile), env: b.envFor(runDir), timeout: b.timeout, terminate_after: b.terminateAfter, warnings: b.warnings,
    started: nowIso(), parent, session_file: sessionFile, supervisor_pid: null, pi_pid: null, task_bytes: Buffer.byteLength(b.task),
  };
  writeAtomic(path.join(runDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
  const logFd = fs.openSync(path.join(runDir, 'supervisor.log'), 'a');
  const sup = spawn(process.execPath, [SELF, 'supervise', runDir], { detached: true, stdio: ['ignore', logFd, logFd], env: process.env });
  sup.unref();
  fs.closeSync(logFd);
  return { runId, runDir };
}

/**
 * A run is abandoned when its supervisor is gone, or when the heartbeat has been silent for
 * two minutes and pi itself is gone too. A live supervisor with a live pi is never abandoned.
 */
function abandoned(runDir) {
  const meta = readJson(path.join(runDir, 'meta.json'), {}) || {};
  if (fs.existsSync(path.join(runDir, 'exit'))) return null;
  if (!meta.supervisor_pid) {
    const started = meta.started ? Date.parse(meta.started) : Date.now();
    return Date.now() - started > 120000 ? 'the supervisor never started' : null;
  }
  if (!alive(meta.supervisor_pid)) return 'the supervisor process is gone';
  let hbAge = Infinity;
  try { hbAge = Date.now() - fs.statSync(path.join(runDir, 'heartbeat')).mtimeMs; } catch { /* no heartbeat yet */ }
  if (hbAge > 120000 && !(meta.pi_pid && alive(meta.pi_pid))) return `no heartbeat for ${Math.round(hbAge / 1000)} s and pi is gone`;
  return null;
}

/** Stop an abandoned run's pi (if it is still alive) and finalize it, once. */
async function recoverAbandoned(runDir, why) {
  const meta = readJson(path.join(runDir, 'meta.json'), {}) || {};
  if (meta.pi_pid && alive(meta.pi_pid)) {
    await new Promise((resolve) => stopProcessTree(meta.pi_pid, [], 3000, resolve));
  }
  if (claimFinalize(runDir)) finalizeRun(runDir, { status_hint: 'abandoned', error: why });
  else await new Promise((r) => setTimeout(r, 2000)); // someone else is finalizing; let them finish
}

async function waitForExit(runDir, seconds) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    if (fs.existsSync(path.join(runDir, 'exit'))) return 'done';
    const why = abandoned(runDir);
    if (why) { await recoverAbandoned(runDir, why); return 'done'; }
    if (Date.now() >= deadline) return 'running';
    await new Promise((r) => setTimeout(r, 1000));
  }
}

function printResult(runDir, asJson, state) {
  const r = readJson(path.join(runDir, 'result.json'));
  if (state === 'running' || !r) {
    const meta = readJson(path.join(runDir, 'meta.json'), {}) || {};
    const id = meta.run_id || path.basename(runDir);
    if (asJson) process.stdout.write(JSON.stringify({ run_id: id, status: 'running', run_dir: runDir, mode: meta.mode, root: meta.root, started: meta.started }, null, 2) + '\n');
    else process.stdout.write(`# piGent run ${id} — status: running\nmode: ${meta.mode} · root: ${meta.root} · started ${meta.started}\nThe run is still going in its own supervisor. Fetch it later with:\n  node ${SELF} result ${id} --wait 540\nTrace so far: ${path.join(runDir, 'trace.jsonl')}\n`);
    if (!asJson) process.stdout.write(`PIGENT_RUN=${id} STATUS=running\n`);
    return 0;
  }
  process.stdout.write(asJson ? JSON.stringify(r, null, 2) + '\n' : renderReport(r));
  if (!asJson) process.stdout.write(`PIGENT_RUN=${r.run_id} STATUS=${r.status}\n`);
  return r.status === 'ok' ? 0 : 1;
}

async function cmdRun(opts, resumeFrom = null) {
  let b; let sessionFile = null; let parentMeta = null;
  try {
    if (resumeFrom) {
      parentMeta = readJson(path.join(resumeFrom, 'meta.json'));
      if (!parentMeta) throw new Error(`no meta.json in ${resumeFrom}`);
      if (opts.cwd && path.resolve(opts.cwd) !== parentMeta.root) throw new Error(`resume keeps the parent run's root (${parentMeta.root}); start a new run to work in a different directory`);
      b = buildRun({ ...opts, cwd: parentMeta.root, mode: opts.mode || parentMeta.mode, cloud: opts.cloud || parentMeta.cloud, model: opts.model || (parentMeta.model ? `${parentMeta.provider}/${parentMeta.model}` : undefined) });
      // The parent's identity is structured (provider, model); re-parsing its prefixed name must give the same pair.
      if (!opts.model && (b.provider !== parentMeta.provider || b.model !== parentMeta.model)) throw new Error(`resume keeps the parent run's provider and model (${parentMeta.provider}/${parentMeta.model}), which now resolve to ${b.provider}/${b.model}; start a new run, or name the model with --model`);
      const sdir = path.join(resumeFrom, 'session');
      const files = fs.existsSync(sdir) ? fs.readdirSync(sdir).filter((f) => f.endsWith('.jsonl')).sort() : [];
      if (!files.length) throw new Error(`run ${parentMeta.run_id} left no session file to resume`);
      sessionFile = path.join(sdir, files[files.length - 1]);
    } else b = buildRun(opts);
  } catch (e) { fail(e.message); }
  for (const w of b.warnings) process.stderr.write(`pigent: warning: ${w}\n`);
  if (!fs.existsSync(b.launcher)) fail(`launcher not found: ${b.launcher}; install pi (npm install -g @earendil-works/pi-coding-agent) or set PIGENT_LAUNCHER`);
  if (!fs.existsSync(GUARD)) fail(`guard extension missing: ${GUARD}`);
  const { runId, runDir } = startRun(b, opts, { parent: parentMeta ? parentMeta.run_id : null, sessionFile });
  if (opts.detach) {
    if (opts.json) process.stdout.write(JSON.stringify({ run_id: runId, status: 'detached', run_dir: runDir, mode: b.mode, root: b.root, fetch: `node ${SELF} result ${runId} --wait 540` }, null, 2) + '\n');
    else process.stdout.write(`piGent run ${runId} started in its own supervisor (mode ${b.mode}, root ${b.root}).\nFetch the result with: node ${SELF} result ${runId} --wait 540\nPIGENT_RUN=${runId} STATUS=detached\n`);
    return 0;
  }
  const state = await waitForExit(runDir, b.wait);
  return printResult(runDir, Boolean(opts.json), state);
}

async function cmdResult(opts) {
  const runDir = findRunDir(opts._[1]);
  const seconds = opts.wait !== undefined ? Math.max(0, parseInt(opts.wait, 10) || 0) : 0;
  const state = fs.existsSync(path.join(runDir, 'exit')) ? 'done' : await waitForExit(runDir, seconds);
  return printResult(runDir, Boolean(opts.json), state);
}

// ---------------------------------------------------------------------------
// status / list / plan / parse
// ---------------------------------------------------------------------------

function probe(url, ms = 5000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    try {
      const req = http.get(url, { timeout: ms }, (res) => {
        let body = '';
        res.on('data', (d) => { body += d; });
        res.on('end', () => { try { const j = JSON.parse(body); done({ reachable: true, models: (j.data || []).map((m) => m.id) }); } catch { done({ reachable: false, error: 'unparseable response' }); } });
      });
      req.on('timeout', () => { req.destroy(); done({ reachable: false, error: 'timeout' }); });
      req.on('error', (e) => done({ reachable: false, error: e.message }));
    } catch (e) { done({ reachable: false, error: e.message }); }
  });
}

/** `status --cloud`: what a cloud run needs. The credential itself belongs to pi and is only tested by a run. */
function cmdStatusCloud(opts) {
  const launcher = launcherFor(true);
  let version = null;
  if (fs.existsSync(launcher)) {
    try { const r = spawnSync(launcher, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000, encoding: 'utf8' }); version = (r.stdout || '').trim().split('\n')[0] || null; } catch { version = null; }
  }
  const s = {
    launcher: { path: launcher, exists: fs.existsSync(launcher) }, pi_version: version, node: process.version,
    guard: { path: GUARD, exists: fs.existsSync(GUARD) }, policy: { file: POLICY_FILE, file_loaded: POLICY.loaded, error: POLICY.error },
    cloud: { provider: CLOUD_PROVIDER, model: DEFAULTS.cloudModel }, runs_dir: RUNS_DIR,
  };
  s.ready = Boolean(s.launcher.exists && s.guard.exists && !POLICY.error);
  if (opts.json) process.stdout.write(JSON.stringify(s, null, 2) + '\n');
  else {
    process.stdout.write(`piGent status for cloud runs: ${s.ready ? 'ready' : 'NOT ready'}\n`);
    process.stdout.write(`  launcher: ${launcher} (${s.launcher.exists ? 'present' : 'MISSING'}) · pi ${version || '?'} · node ${process.version}\n`);
    process.stdout.write(`  guard: ${s.guard.exists ? 'present' : 'MISSING'} · policy file: ${POLICY.error ? `ERROR: ${POLICY.error}` : POLICY.loaded ? POLICY_FILE : 'none, built-in protection only'}\n`);
    process.stdout.write(`  cloud model: ${CLOUD_PROVIDER}/${DEFAULTS.cloudModel} (the credential is not checked here; a short run with --cloud tests it)\n`);
  }
  return s.ready ? 0 : 1;
}

async function cmdStatus(opts) {
  if (opts.cloud) return cmdStatusCloud(opts);
  const settings = piSettings();
  const models = piModels();
  const local = models.providers && models.providers[LOCAL_PROVIDER] ? models.providers[LOCAL_PROVIDER] : null;
  const launcher = launcherFor(false);
  const cloudLauncher = launcherFor(true);
  let version = null;
  if (fs.existsSync(launcher)) {
    try { const r = spawnSync(launcher, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000, encoding: 'utf8' }); version = (r.stdout || '').trim().split('\n')[0] || null; } catch { version = null; }
  }
  const baseUrl = local ? local.baseUrl : null;
  const net = process.env.PIGENT_SKIP_PROBE === '1' ? { reachable: null, skipped: true } : (baseUrl ? await probe(`${baseUrl.replace(/\/$/, '')}/models`) : { reachable: false, error: `no '${LOCAL_PROVIDER}' provider in pi models.json` });
  const s = {
    launcher: { path: launcher, exists: fs.existsSync(launcher) },
    cloud_launcher: { path: cloudLauncher, exists: fs.existsSync(cloudLauncher) },
    pi_version: version,
    guard: { path: GUARD, exists: fs.existsSync(GUARD) },
    policy: { exists: fs.existsSync(path.join(SKILL_DIR, 'scripts', 'pigent-policy.mjs')), file: POLICY_FILE, file_loaded: POLICY.loaded, error: POLICY.error },
    node: process.version,
    pi_settings: { default_provider: settings.defaultProvider || null, default_model: settings.defaultModel || null },
    local_provider: LOCAL_PROVIDER,
    local_providers: localProviders(),
    local: { provider: LOCAL_PROVIDER, base_url: baseUrl, ...net, configured_models: local ? (local.models || []).map((m) => m.id) : [] },
    runs_dir: RUNS_DIR,
    modes: TOOLS_BY_MODE,
  };
  s.ready = Boolean(s.launcher.exists && s.guard.exists && s.policy.exists && !POLICY.error && s.pi_settings.default_model && (net.reachable !== false));
  if (opts.json) process.stdout.write(JSON.stringify(s, null, 2) + '\n');
  else {
    process.stdout.write(`piGent status: ${s.ready ? 'ready' : 'NOT ready'}\n`);
    process.stdout.write(`  launcher: ${launcher} (${s.launcher.exists ? 'present' : 'MISSING'}) · pi ${version || '?'} · node ${process.version}\n`);
    process.stdout.write(`  guard: ${s.guard.exists ? 'present' : 'MISSING'} · default model: ${s.pi_settings.default_provider || '?'}/${s.pi_settings.default_model || '?'}\n`);
    process.stdout.write(`  local provider '${LOCAL_PROVIDER}' at ${baseUrl || '?'}: ${net.skipped ? 'probe skipped' : net.reachable ? `reachable, serving ${(net.models || []).join(', ')}` : `unreachable (${net.error})`}\n`);
    process.stdout.write(`  selectable with --model <provider>/<id>: ${Object.entries(s.local_providers).map(([id, p]) => `${id} → ${p.models.join(', ') || '(no model)'}`).join(' · ') || `(none: add a provider with an http:// baseUrl to ${path.join(PI_CFG_DIR, 'models.json')})`}\n`);
    process.stdout.write(`  policy file: ${POLICY.error ? `ERROR: ${POLICY.error}` : POLICY.loaded ? POLICY_FILE : 'none, built-in protection only'}\n`);
    process.stdout.write(`  runs: ${RUNS_DIR}\n`);
  }
  return s.ready ? 0 : 1;
}

function cmdList(opts) {
  const n = Math.max(1, parseInt(opts.n ?? opts.limit ?? '15', 10) || 15);
  let dirs = [];
  try { dirs = fs.readdirSync(RUNS_DIR).sort().reverse().slice(0, n); } catch { /* none */ }
  if (!dirs.length) { process.stdout.write(opts.json ? '[]\n' : `no runs under ${RUNS_DIR}\n`); return 0; }
  const rows = dirs.map((d) => {
    const dir = path.join(RUNS_DIR, d);
    const meta = readJson(path.join(dir, 'meta.json'), {}) || {};
    const r = readJson(path.join(dir, 'result.json'), null);
    const status = r ? r.status : (fs.existsSync(path.join(dir, 'exit')) ? fs.readFileSync(path.join(dir, 'exit'), 'utf8').trim() : (abandoned(dir) ? 'abandoned?' : 'running'));
    let task = '';
    try { task = fs.readFileSync(path.join(dir, 'task.md'), 'utf8').split('\n')[0].slice(0, 70); } catch { /* none */ }
    return { id: d, status, mode: meta.mode || '?', duration: r && r.duration_s != null ? `${r.duration_s}s` : '', task };
  });
  if (opts.json) { process.stdout.write(JSON.stringify(rows, null, 2) + '\n'); return 0; }
  for (const r of rows) process.stdout.write(`${r.id}  ${r.status.padEnd(12)} ${r.mode.padEnd(11)} ${r.duration.padEnd(6)} ${r.task}\n`);
  return 0;
}

function cmdPlan(opts) {
  let b;
  try { b = buildRun(opts); } catch (e) { fail(e.message); }
  const runDir = '<run>';
  const out = { mode: b.mode, root: b.root, provider: b.provider, model: b.model, cloud: b.cloud, launcher: b.launcher, guard: GUARD, tools: b.tools, attachments: b.attachments, timeout: b.timeout, wait: b.wait, terminate_after: b.terminateAfter, warnings: b.warnings, runs_dir: RUNS_DIR, run_dir: runDir, args: b.argsFor(runDir), env: b.envFor(runDir), contract: b.contract, task_bytes: Buffer.byteLength(b.task), task_head: b.task.slice(0, 200) };
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  return 0;
}

function cmdParse(opts) {
  const file = opts._[1];
  if (!file) fail('parse needs a trace file');
  const trace = fs.readFileSync(file, 'utf8');
  const policy = opts['policy-log'] ? fs.readFileSync(opts['policy-log'], 'utf8') : '';
  const hint = { expect_provider: opts['expect-provider'] || null, exit_code: opts['exit-code'] !== undefined ? parseInt(opts['exit-code'], 10) : null, status_hint: opts['status-hint'] || null, signal: opts.signal || null };
  process.stdout.write(JSON.stringify(parseTrace(trace, policy, hint), null, 2) + '\n');
  return 0;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

const USAGE = `usage: pigent.mjs <run|resume|result|status|list|plan|parse> [flags]
  run     [--mode read|investigate|implement|full (default investigate)] --cwd DIR (--task TEXT | --task-file F) [--attach FILE]... [--timeout S] [--wait S] [--detach] [--cloud] [--model ID] [--thinking L] [--no-context-files] [--name N] [--json]
  resume  <run-id> (--task TEXT | --task-file F) [flags of run except --cwd; the parent's root is kept]
  result  <run-id> [--wait S] [--json]
  status  [--cloud] [--json]
  list    [-n N] [--json]
  plan    (flags of run)      prints the resolved command, runs nothing
  parse   <trace.jsonl> [--policy-log F] [--expect-provider P] [--exit-code N] [--signal SIG]
`;

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  const opts = parseArgs(process.argv.slice(2));
  const sub = opts._[0];
  (async () => {
    let code = 0;
    switch (sub) {
      case 'run': code = await cmdRun(opts); break;
      case 'resume': code = await cmdRun(opts, findRunDir(opts._[1])); break;
      case 'result': code = await cmdResult(opts); break;
      case 'status': code = await cmdStatus(opts); break;
      case 'list': code = cmdList(opts); break;
      case 'plan': code = cmdPlan(opts); break;
      case 'parse': code = cmdParse(opts); break;
      case 'supervise': supervise(opts._[1]); return; // keeps the event loop alive until pi exits
      default: process.stdout.write(USAGE); code = sub ? 2 : 0;
    }
    process.exit(code);
  })().catch((e) => fail(e.message, 2));
}
