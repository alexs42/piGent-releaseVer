#!/usr/bin/env node
/**
 * pigent-guard-harness.mjs — drive the real guard extension with exact tool calls and no model.
 *
 *   node pigent-guard-harness.mjs --mode M --root R [--log F] [--terminate-file T] [--terminate-after N] --calls calls.jsonl
 *
 * calls.jsonl holds one {toolName, toolCallId, input} per line, optionally with "output": the text
 * the tool produced, which is then passed to the tool_result handler. For each call the harness
 * prints the extension's return value as JSON ({"allow":true} when it returned nothing), plus
 * "output" as the model would see it when an output was given.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function cliArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { const v = argv[i + 1]; if (v !== undefined && !v.startsWith('--')) { out[a.slice(2)] = v; i++; } else out[a.slice(2)] = true; }
    else out._.push(a);
  }
  return out;
}

const args = cliArgs(process.argv.slice(2));
if (!args.calls) { console.error('usage: pigent-guard-harness.mjs --mode M --root R [--log F] [--terminate-file T] [--terminate-after N] --calls calls.jsonl'); process.exit(2); }
if (args.mode) process.env.PIGENT_MODE = args.mode;
if (args.root) process.env.PIGENT_ROOT = path.resolve(args.root);
if (args.log) process.env.PIGENT_POLICY_LOG = args.log;
if (args['terminate-file']) process.env.PIGENT_TERMINATE_FILE = args['terminate-file'];
if (args['terminate-after']) process.env.PIGENT_TERMINATE_AFTER = String(args['terminate-after']);

const implPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pigent-guard-impl.mjs');
const { default: register } = await import(implPath);

const handlers = {};
const fakePi = { on(name, fn) { handlers[name] = fn; } };
register(fakePi);
if (typeof handlers.tool_call !== 'function') { console.error('extension did not register a tool_call handler'); process.exit(3); }

const fakeCtx = { mode: 'json', hasUI: false, cwd: process.env.PIGENT_ROOT || process.cwd() };
const lines = fs.readFileSync(args.calls, 'utf8').split('\n').filter((l) => l.trim());
for (const line of lines) {
  const call = JSON.parse(line);
  const r = await handlers.tool_call({ toolName: call.toolName, toolCallId: call.toolCallId ?? null, input: call.input ?? {} }, fakeCtx);
  const res = r === undefined ? { allow: true } : { allow: false, ...r };
  if (res.allow && typeof call.output === 'string') {
    const content = [{ type: 'text', text: call.output }];
    const changed = await handlers.tool_result({ toolName: call.toolName, toolCallId: call.toolCallId ?? null, input: call.input ?? {}, content, details: undefined, isError: false }, fakeCtx);
    res.output = (changed?.content ?? content).map((p) => p.text).join('');
  }
  process.stdout.write(JSON.stringify(res) + '\n');
}
