---
description: Delegate a bounded coding task to pi on a local model under a permission mode (piGent), or check, list, fetch and resume piGent runs
argument-hint: "[--mode read|investigate|implement|full] [--cwd DIR] [--detach] [--cloud] [--timeout S] [--wait S] [--task-file F] [--model PROVIDER/ID] [--attach PATH ...] <task>   |   status [--cloud]   |   result <run-id> [--wait S]   |   list   |   resume <run-id> <task>"
allowed-tools: Bash(node:*), Agent
---

`/piGent` hands a bounded coding task to the `pi` coding agent, which runs headless on a local model under a permission mode, through the `pigent` subagent. The `pigent-runtime` skill documents the modes, the run directory and the handling of results; read it before routing anything unusual.

Raw user request:
$ARGUMENTS

Routing:

- If the request is `status [--cloud]`, `list`, `result <run-id> [--wait S]`, or `resume <run-id> <task>`, run the runner directly from this thread with one Bash call and show its output: `node "$HOME/.claude/skills/pigent-runtime/scripts/pigent.mjs" <subcommand> ...`. For `resume`, pass the task with `--task`. The subagent forwards only `run`.
- Otherwise invoke the `pigent` subagent through the `Agent` tool (`subagent_type: "pigent"`), forwarding the raw request as the prompt. Show its output to the user verbatim, without paraphrase or added commentary.
- `pigent` is a subagent, not a skill. Do not call `Skill(pigent)` or `Skill(piGent)`; the skill named `pigent-runtime` is documentation, not an entry point.
- `--mode`, `--cwd`, `--detach`, `--cloud`, `--timeout`, `--wait`, `--task-file`, `--model` and `--attach` are routing flags for the runner; leave them in the forwarded request and do not treat them as part of the task text.
- Without `--mode`, the subagent uses `implement` for a task that asks for a change and `investigate` for any other task. `full` is used only when the user wrote it.
- `--cloud` sends the run to a cloud provider. Add it only when the user wrote it. Forward `--model` when the user wrote it; never add one.
- For a task longer than about 32 KB, write it to a file first and pass `--task-file <path>` in the forwarded request.
- A run that is still going prints `STATUS=running` and its run id. Fetch it later with `/piGent result <run-id> --wait 540`; never assume that it finished.
- If the runner reports that pi is missing, that the policy file is faulty, or that the model server cannot be reached, stop and tell the user what the message says; do not retry.
- If the user supplied no request, ask what pi should do.
