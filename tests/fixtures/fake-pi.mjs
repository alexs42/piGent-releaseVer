#!/usr/bin/env node
// fake-pi.mjs — a stand-in for the pi launcher used by the piGent supervisor tests.
// Behaviour comes from FAKE_PI_BEHAVIOR:
//   replay     write FAKE_PI_TRACE to stdout line by line, exit FAKE_PI_EXIT (default 0)
//   truncated  like replay but the last line is cut in half
//   hang       emit a header, spawn a detached `sleep 300` (pid to FAKE_PI_CHILD_PID_FILE), then never exit
//   hang-stubborn  like hang, but the grandchild ignores SIGTERM (only SIGKILL removes it)
//   terminate  emit a header, write PIGENT_TERMINATE_FILE, then never exit
// FAKE_PI_ARGV_FILE, when set, receives the argv the fake was called with (JSON).
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const behavior = process.env.FAKE_PI_BEHAVIOR || 'replay';
if (process.env.FAKE_PI_ARGV_FILE) fs.writeFileSync(process.env.FAKE_PI_ARGV_FILE, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: { PIGENT_MODE: process.env.PIGENT_MODE, PIGENT_ROOT: process.env.PIGENT_ROOT, PIGENT_POLICY_LOG: process.env.PIGENT_POLICY_LOG, PIGENT_TERMINATE_FILE: process.env.PIGENT_TERMINATE_FILE } }));

const header = () => {
  process.stdout.write(JSON.stringify({ type: 'session', version: 3, id: 'fake-session', timestamp: new Date().toISOString(), cwd: process.cwd() }) + '\n');
  process.stdout.write(JSON.stringify({ type: 'agent_start' }) + '\n');
};

if (behavior === 'replay' || behavior === 'truncated') {
  let lines = fs.readFileSync(process.env.FAKE_PI_TRACE, 'utf8').split('\n').filter((l) => l.trim());
  if (behavior === 'truncated') { const last = lines.pop(); lines.push(last.slice(0, Math.floor(last.length / 2))); }
  let i = 0;
  const tick = () => {
    if (i >= lines.length) { process.stdout.write('', () => process.exit(parseInt(process.env.FAKE_PI_EXIT || '0', 10))); return; }
    process.stdout.write(lines[i++] + (behavior === 'truncated' && i === lines.length ? '' : '\n'));
    setTimeout(tick, 5);
  };
  tick();
} else if (behavior === 'hang' || behavior === 'hang-stubborn') {
  header();
  const child = behavior === 'hang'
    ? spawn('sleep', ['300'], { detached: true, stdio: 'ignore' })
    : spawn('bash', ['-c', 'trap "" TERM; sleep 300'], { detached: true, stdio: 'ignore' });
  child.unref();
  if (process.env.FAKE_PI_CHILD_PID_FILE) fs.writeFileSync(process.env.FAKE_PI_CHILD_PID_FILE, String(child.pid));
  setInterval(() => {}, 1000);
} else if (behavior === 'terminate') {
  header();
  setTimeout(() => { fs.writeFileSync(process.env.PIGENT_TERMINATE_FILE, JSON.stringify({ reason: 'fake: the same refused write call was repeated 5 times', tool: 'write', gist: 'x.txt', count: 5 }) + '\n'); }, 500);
  setInterval(() => {}, 1000);
} else {
  process.stderr.write(`fake-pi: unknown behavior ${behavior}\n`);
  process.exit(3);
}
