/**
 * pigent-guard-impl.mjs — the pi extension that enforces piGent's permission mode.
 *
 * pi loads extensions/pigent-guard.ts, which re-exports this module; the offline
 * harness (pigent-guard-harness.mjs) imports it directly. Configuration comes from
 * the environment the runner sets: PIGENT_MODE, PIGENT_ROOT, PIGENT_POLICY_LOG,
 * PIGENT_TERMINATE_FILE, PIGENT_TERMINATE_AFTER.
 *
 * On every tool_call the guard asks the policy. A refused call is returned to the
 * model as an error carrying the reason. Every decision is appended to the policy log.
 * When the same refused call repeats PIGENT_TERMINATE_AFTER times the guard writes the
 * terminate marker, which the supervisor polls, and also asks pi to terminate; pi only
 * honors that when every call in the batch terminates, hence the marker.
 *
 * On every tool_result the guard removes text that comes from unreadable files: matches found by
 * the grep tool, and the sections of a Git patch (git diff, git show, git log -p) in shell output.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { decide, isUnreadable, normalizeLikePi } from './pigent-policy.mjs';

export function gistOf(tool, input) {
  const inp = input && typeof input === 'object' ? input : {};
  const one = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
  switch (tool) {
    case 'bash': return one(inp.command);
    case 'read': case 'write': case 'edit': case 'ls': return one(inp.path);
    case 'grep': return one(`${inp.pattern ?? ''} ${inp.path ?? ''}`);
    case 'find': return one(`${inp.pattern ?? ''} ${inp.path ?? ''}`);
    default: return one(JSON.stringify(inp));
  }
}

/** Remove the matches that pi's grep tool found in unreadable files ("path:12: text", or "path-12- text" for context). */
export function redactGrep(text, base = '/') {
  const lines = String(text ?? '').split('\n');
  const kept = lines.filter((line) => ![...line.matchAll(/([:-])\d+\1 /g)].some((m) => isUnreadable(path.resolve(base, line.slice(0, m.index)))));
  return { text: kept.join('\n'), removed: lines.length - kept.length };
}

/**
 * Remove the sections of a Git patch that belong to unreadable files. A section starts with "diff --git a/x b/x"
 * (or "diff --cc x") and holds only lines that begin with a marker, so its end is unambiguous. Returns { text, removed }.
 */
export function redactPatch(text, root = '/') {
  const kept = [];
  let removed = 0;
  let prefix = null;   // the graph columns of `git log --graph` before the current section, null outside one
  for (const line of String(text ?? '').split('\n')) {
    const head = /^((?:[|*\\/] ?| )*)diff --(?:git|cc|combined) (.+)$/.exec(line);
    if (head) {
      const names = head[2];
      const half = names.slice(0, (names.length - 1) / 2);   // "a/my file b/my file": both halves have the same length
      prefix = [names, half, ...names.split(/\s+/)].some((n) => n && isUnreadable(path.resolve(root, n.replace(/^"|"$/g, '')))) ? head[1] : null;
    } else if (prefix !== null && !/^(?:[ +@\\-]|index |new file|deleted file|old mode|new mode|similarity |dissimilarity |rename |copy |Binary |GIT binary|literal |delta |$)/.test(line.slice(prefix.length))) prefix = null;
    if (prefix === null) kept.push(line); else removed++;
  }
  return { text: kept.join('\n'), removed };
}

export function createGuard(env = process.env) {
  const mode = env.PIGENT_MODE || 'investigate';
  const root = env.PIGENT_ROOT || process.cwd();
  const logFile = env.PIGENT_POLICY_LOG || null;
  const terminateFile = env.PIGENT_TERMINATE_FILE || null;
  const terminateAfter = Math.max(2, parseInt(env.PIGENT_TERMINATE_AFTER || '5', 10) || 5);
  const counts = new Map();
  const log = (rec) => {
    if (!logFile) return;
    try { fs.appendFileSync(logFile, JSON.stringify(rec) + '\n'); } catch { /* logging never breaks a run */ }
  };
  return {
    mode,
    root,
    terminateAfter,
    onToolCall(event) {
      const d = decide(mode, root, event.toolName, event.input);
      const gist = gistOf(event.toolName, event.input);
      const rec = { ts: new Date().toISOString(), tool: event.toolName, tool_call_id: event.toolCallId ?? null, allow: d.allow, category: d.category, gist };
      if (d.allow) { log(rec); return undefined; }
      const key = createHash('sha1').update(`${event.toolName}\0${JSON.stringify(event.input ?? {})}`).digest('hex');
      const n = (counts.get(key) || 0) + 1;
      counts.set(key, n);
      rec.reason = d.reason;
      rec.repeat = n;
      let terminate = false;
      if (n >= terminateAfter) {
        terminate = true;
        rec.terminate = true;
        if (terminateFile) {
          try {
            fs.writeFileSync(terminateFile, JSON.stringify({ reason: `the same refused ${event.toolName} call was repeated ${n} times`, tool: event.toolName, gist, count: n, ts: rec.ts }) + '\n');
          } catch { /* the supervisor also has the timeout */ }
        }
      }
      log(rec);
      return { block: true, reason: d.reason + (terminate ? ' The run is being stopped because this refused call keeps repeating.' : ''), terminate };
    },
    /** Filter one result. Returns undefined when nothing was removed, else the replacement for pi. */
    onToolResult(event) {
      if (event.toolName !== 'grep' && event.toolName !== 'bash') return undefined;
      try {
        const base = event.toolName === 'grep' ? normalizeLikePi(event.input?.path || '.', root) : root;
        let removed = 0;
        const content = (event.content || []).map((part) => {
          if (part?.type !== 'text') return part;
          const r = event.toolName === 'grep' ? redactGrep(part.text, base) : redactPatch(part.text, base);
          removed += r.removed;
          return r.removed ? { ...part, text: `${r.text}\n[piGent policy: ${r.removed} line(s) from credentials or unreadable files were removed from this result]` } : part;
        });
        return removed ? { content, details: {} } : undefined;   // details can hold a second copy of the text
      } catch (e) {
        return { content: [{ type: 'text', text: `piGent policy: this result could not be checked and is withheld (${e.message}).` }], details: {}, isError: true };
      }
    },
  };
}

export default function (pi) {
  const guard = createGuard();
  pi.on('tool_call', async (event) => guard.onToolCall(event));
  pi.on('tool_result', async (event) => guard.onToolResult(event));
}
