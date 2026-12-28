---
name: pigent-runtime
description: Runtime contract for piGent, which lets Claude Code delegate a bounded coding task to the pi coding agent running headless on a local model under a permission mode (read, investigate, implement, full). Preloaded by the `pigent` subagent; read it when routing a /piGent request, interpreting a piGent report, or deciding whether a task suits piGent.
allowed-tools: Bash
---

# piGent runtime

piGent runs the `pi` coding agent (npm `@earendil-works/pi-coding-agent`) headless on a local model and returns a report. pi executes whatever tools it is given, so every run carries a permission mode that is enforced before each tool call. Claude Code reaches piGent through the `pigent` subagent, which makes one call to the runner and returns the output unchanged. The user reaches it through `/piGent`.

Files, all under `~/.claude/skills/pigent-runtime/`:

| File | Role |
|---|---|
| `scripts/pigent.mjs` | The runner: `run`, `resume`, `result`, `status`, `list`, `plan`, `parse` |
| `scripts/pigent-policy.mjs` | The permission policy: path rules and the shell-command parser |
| `scripts/pigent-guard-impl.mjs` | The pi extension that applies the policy to every tool call |
| `extensions/pigent-guard.ts` | The file pi loads; it re-exports the implementation |
| `scripts/pigent-guard-harness.mjs` | Feeds exact tool calls to the guard without a model; used by the tests |

## Permission modes

| Mode | pi tools loaded | `edit` and `write` | `bash` |
|---|---|---|---|
| `read` | read, grep, find, ls | not loaded | not loaded |
| `investigate` (default) | read, grep, find, ls, bash | not loaded | only a read-only allowlist of commands runs |
| `implement` | all seven | only under the workspace root | destructive forms refused |
| `full` | all seven | anywhere except protected paths | unrestricted, except reads of unreadable files |

The workspace root is the run's `--cwd`. Enforcement happens twice: pi's own `--tools` flag never loads the tools a mode excludes, and the guard vets each remaining call and returns a refusal to the model as an error beginning "piGent policy". The refusal states that the action itself is forbidden, not merely the tool.

**Path rules are deterministic.** For `edit` and `write`, paths are normalized as pi's tools normalize them (Unicode spaces, a leading `@`, `~`, `file://`), resolved through symbolic links so that a link cannot lead outside the root, and compared without regard to case when the filesystem ignores case. Protected paths are refused in every mode, including `full`: `CLAUDE.md`, anything under `.git/`, credentials (`.env` and variants, `*.pem`, `*.key` anywhere; `credentials.json` and `auth.json` in a dot-directory or directly in the home directory), the names listed in the policy file, and the policy file itself.

**Unreadable files** are credentials and the files that the policy file lists under `unreadable_files`. No tool reads them in any mode, `full` included:

- `read` refuses them. `grep` refuses a path or file filter that names one, and the guard removes matches in them from the result.
- `bash` refuses a command that names one, also inside program text when the file exists, and a wildcard that includes one. It refuses recursive content searches (`grep -r`, `rg`, `git grep`); use the grep tool.
- `bash` refuses `<revision>:<path>` arguments of Git, as in `git show HEAD:.env`, for unreadable files and for all protected paths. The guard removes the sections of unreadable files from Git patches in shell output.

**Shell rules are textual.** Commands are parsed, not sandboxed.

- `investigate` refuses command and process substitution, output redirection to files, and every executable that is not on a read-only allowlist (`ls`, `cat`, `grep`, `find` without `-delete` or `-exec`, read-only `git` subcommands, test runners such as `pytest` and `npm test`, and similar). It also refuses the write options of allowlisted commands, such as `sort -o` and `sed -i`.
- `implement` refuses `sudo`, `git push`, `git reset --hard`, `git clean`, changes to remotes, recursive `rm` outside the root, `kill`, `dd`, and any write to a protected file. It vets substitution bodies by the same rules.
- `full` applies only the rules for unreadable files.

Names that appear only while a command runs are not seen: `find -exec`, `xargs`, shell variables, and Git output that is piped into another command.

A script that the model runs can still write files, so `investigate` protects against accidental changes by a cooperative model, and `implement` trusts the shell inside the root. Where real isolation is required, use a tool that has a kernel-enforced sandbox.

**Loop guard.** The fifth identical refused call stops the run with status `terminated`.

## The policy file

`~/.config/pigent/policy.json` (or `PIGENT_POLICY_FILE`) adds names to the built-in protection. Its keys are `protected_files`, `protected_dirs` and `unreadable_files`, each a list of names in which `*` and `?` are wildcards. With a faulty file no run starts and every tool call is refused; report the error to the user and do not edit the file.

## The runner

```
node "$HOME/.claude/skills/pigent-runtime/scripts/pigent.mjs" run --mode implement --cwd /path/to/project --task-file task.md
```

Flags of `run`:

| Flag | Meaning |
|---|---|
| `--mode` | `read`, `investigate` (default), `implement` or `full` |
| `--cwd DIR` | Workspace root; the current directory by default |
| `--task TEXT`, `--task-file FILE` | The task; one of the two is required |
| `--attach FILE` | Attach a file to the first message; repeatable; images need a vision-capable model; protected files are refused |
| `--timeout S`, `--wait S` | Limit of the run (3600) and time the caller waits (540) |
| `--detach` | Return the run id at once |
| `--model PROVIDER/ID` | Use another local provider or model for this run |
| `--cloud` | Use the cloud provider; only when the user asked for it |
| `--thinking LEVEL`, `--no-context-files` | Passed to pi |
| `--name LABEL`, `--json` | Label the run; print `result.json` in place of the report |

`run` starts a detached supervisor that owns pi, the timeout and the report, so the run survives the end of whoever launched it. The run directory, `~/.cache/pigent/runs/<id>/`, holds `task.md`, `contract.md`, `meta.json`, `trace.jsonl`, `stderr.log`, `policy.jsonl`, `session/`, `heartbeat`, `result.json`, `report.md`, and `exit`, which is written last.

`run` prints the report and ends with `PIGENT_RUN=<id> STATUS=<status>`. The statuses are `ok`, `error`, `timeout`, `terminated`, `abandoned`, `runner_error` and, while the run continues, `running`.

Other subcommands:

- `resume <id> --task …` continues a run's session as a new run with the same root.
- `result <id> [--wait S]` fetches a report.
- `status [--json]` checks pi, the guard, the policy file and the local model server. `status --cloud` checks a cloud-only setup, without testing the credential. `pi ?` in the output means that the version query timed out, which is harmless.
- `list` shows recent runs.
- `plan` prints the resolved command and runs nothing.
- `parse <trace.jsonl>` prints the result that a trace produces.

## Rules for the caller

- **Trust the run directory, not the subagent's return.** `STATUS=running` means that the run continues; fetch it later with `result <id> --wait 540`. It does not mean failure.
- **Do not start more runs at once than the model server can answer.** Further requests wait without output until a slot is free, and the waiting time counts toward `--timeout`.
- **Write long tasks to a file.** A task above about 32 KB does not fit into the subagent's shell call; pass it with `--task-file`.
- **Keep untrusted content out of `implement` and `full`.** Local runs do not receive variables that look like credentials, but a shell started by the model can read start-up files that export them.
- **Use `--cloud` only when the user asked for it.** A local run that is answered by another provider ends as `runner_error`.
- **State the result you need.** Name the output files, set a word limit, say which packages exist, and ask for the complete result in the final message, because the report contains only the last message of the model.
- **Check the result.** Review changed files, and verify counts, sums and figures independently.

## Known behaviour of pi

- pi reads its standard input to the end before it starts. The runner closes it; a `pi -p` call typed into a tool shell can wait forever without `< /dev/null`.
- pi starts each shell command in its own process group. The supervisor records and stops these processes too.
