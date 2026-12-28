# piGent

**piGent lets Claude Code hand a coding task to a second AI agent, and limits what that agent can do to your files.**

The second agent is [pi](https://pi.dev), a free, open-source coding agent. pi can work with a language model on your own computer or with a model from a cloud provider. You describe a task in Claude Code, pi carries it out, and Claude Code shows you pi's report.

People use piGent for three reasons:

- **To save Claude usage.** Routine work, such as searching many files or writing a first draft of a script, can run on a local model at no cost per use.
- **To keep files on their own hardware.** With a local model, pi sends file contents only to your own model server. Your task text and pi's report still pass through Claude Code.
- **To get a second opinion.** A different model looks at the same problem.

## What happens when you use it

You type a task in Claude Code, for example:

```
/piGent Find out why the test in test_checkout.py fails. Do not change anything.
```

1. Claude Code passes the task to piGent.
2. piGent starts pi in the background, in your project folder.
3. pi works on the task step by step. In each step the model asks to read a file, run a command or change a file.
4. piGent checks every step before it happens. A step that is not allowed does not happen, and the model is told why.
5. When pi has finished, piGent writes a report, and Claude Code shows it to you.

The report contains pi's answer, every step it took and every step that was blocked. This is a shortened example:

```
# piGent run 20261227-185356-ac8b2d — status: ok
mode: investigate · root: /home/you/webshop · model: local/your-model-name

## Final message
The test expects the total price as a number, but load_prices() returns the prices as text...

## Tool calls (3)
1. read — test_checkout.py [ok]
2. bash — pytest test_checkout.py [ok]
3. bash — git push origin main [blocked]
```

Four parts are involved:

| Part | What it does |
|---|---|
| Claude Code | Takes your task and shows the report |
| piGent | Starts pi, checks each step and writes the report |
| pi | Does the work: reads files, runs commands, changes files |
| The model | Decides what pi does next; it runs on your computer or at a cloud provider |

## What you need

- Linux, or Windows with WSL. macOS has not been tested.
- [Node.js](https://nodejs.org) 22.19 or newer.
- [Claude Code](https://code.claude.com).
- pi, connected to a model. Steps 1 and 2 below explain how to set this up.
- [ripgrep](https://github.com/BurntSushi/ripgrep), the program `rg`, which pi uses to search files. If it is missing, pi downloads it when it is first needed.

## Set-up

Follow the steps in order. pi must work on its own before piGent can use it.

### Step 1. Install pi

```bash
npm install -g @earendil-works/pi-coding-agent
```

```bash
pi --version
```

The second command should print a version number. This release of piGent was tested with pi 1.12.0.

### Step 2. Connect pi to a model

Choose a local model, a cloud model, or both.

| | Local model | Cloud model |
|---|---|---|
| Where the model runs | On your computer or another computer in your network | At a provider such as OpenRouter, Anthropic or OpenAI |
| Cost | None per use | The provider charges for each use |
| Where your files go | To your own model server | To the provider |
| How you start a task | `/piGent <task>` | `/piGent --cloud <task>` |

#### Option A: a local model

1. **Start a model server.** Any server with an OpenAI-compatible interface works, for example Ollama, LM Studio, llama.cpp or vLLM. Choose a model that supports *tool calling*, which is the ability to ask for a file to be read or a command to be run. Without it, pi cannot work.

2. **Tell pi where the server is.** Create the file `~/.pi/agent/models.json` with the following content, and replace the address and the model name with your own:

   ```json
   {
     "providers": {
       "local": {
         "baseUrl": "http://127.0.0.1:11434/v1",
         "api": "openai-completions",
         "apiKey": "none",
         "models": [{ "id": "your-model-name" }]
       }
     }
   }
   ```

   The usual addresses on the same computer are:

   | Server | Address |
   |---|---|
   | Ollama | `http://127.0.0.1:11434/v1` |
   | LM Studio | `http://127.0.0.1:1234/v1` |
   | llama.cpp | `http://127.0.0.1:8080/v1` |
   | vLLM | `http://127.0.0.1:8000/v1` |

   If the model accepts fewer than 128,000 tokens at once, say so with a second entry beside `id`, for example `{ "id": "your-model-name", "contextWindow": 32768 }`. An agent sends long messages, so use at least 32,000 tokens and set the same size in the model server.

   Keep the name `local`, because piGent looks for it. The address must begin with `http://`, because piGent treats every `https://` address as a cloud service.

3. **Make this model pi's default.** Create the file `~/.pi/agent/settings.json`:

   ```json
   { "defaultProvider": "local", "defaultModel": "your-model-name" }
   ```

4. **Check that pi works on its own:**

   ```bash
   pi -p "Reply with OK"
   ```

   Continue only when the model answers.

#### Option B: a cloud model

1. **Get an API key** from a provider, for example OpenRouter, Anthropic or OpenAI.

2. **Give the key to pi.** Start pi by typing `pi`. Inside pi, type `/login`, choose the provider and enter the key. Then type `/quit`. pi stores the key in `~/.pi/agent/auth.json`.

3. **Find the exact name of the model.** This command lists every model whose name contains "claude", with the provider in the first column and the model name in the second:

   ```bash
   pi --list-models claude
   ```

4. **Check that pi works on its own,** with your provider and model name in place of these:

   ```bash
   pi -p --provider openrouter --model anthropic/claude-opus-5 "Reply with OK"
   ```

5. **Tell piGent which cloud model to use.** Add two lines to the file `~/.bashrc`, with the same provider and model name as in the previous step:

   ```bash
   export PIGENT_CLOUD_PROVIDER=openrouter
   export PIGENT_CLOUD_MODEL=anthropic/claude-opus-5
   ```

   Then open a new terminal, and start Claude Code from that terminal.

piGent uses the cloud model only when you add `--cloud` to a task.

### Step 3. Install piGent

```bash
git clone https://github.com/alexs42/piGent-releaseVer.git ~/piGent
```

```bash
bash ~/piGent/install.sh --all
```

The installer copies piGent into `~/.claude`, the settings folder of Claude Code. It adds the `/piGent` command, a subagent that lets Claude delegate tasks itself, and the program that runs pi.

### Step 4. Check the installation

For a local model:

```bash
node ~/.claude/skills/pigent-runtime/scripts/pigent.mjs status
```

For a cloud model:

```bash
node ~/.claude/skills/pigent-runtime/scripts/pigent.mjs status --cloud
```

The first line of the answer should end with `ready`.

### Step 5. Give pi a first task

Start a new Claude Code session in any project folder and type:

```
/piGent List the files in this folder and say what each one is for.
```

Add `--cloud` after `/piGent` if you use a cloud model.

## Decide what pi may do

Every task runs in one of four modes:

| Mode | pi can read files | pi can run commands | pi can change files |
|---|---|---|---|
| `read` | yes | no | no |
| `investigate` | yes | only harmless ones, such as `ls`, `grep`, `git log` and test runs | no |
| `implement` | yes | yes, except destructive ones, such as `sudo`, `git push` and deleting folders outside the project | only inside the project folder |
| `full` | yes | yes, except commands that would show an unreadable file | yes, except protected files |

Unreadable files are those that hold passwords or keys, and those that you list yourself. They are explained below.

You can name the mode yourself:

```
/piGent --mode implement Add a function that converts temperatures from Celsius to Fahrenheit, with tests.
```

If you do not name a mode, a task that asks for a change runs in `implement`, and any other task runs in `investigate`. `full` is used only when you name it.

### Protected files

pi's editing tools cannot change the following files in any mode, and `implement` also blocks commands that would change them:

- `CLAUDE.md`, the instruction file of Claude Code
- everything in the `.git` folder
- files that usually hold passwords or keys: `.env`, `*.pem`, `*.key`, and `auth.json` or `credentials.json` in a hidden folder or in your home folder

pi also cannot read the files that hold passwords or keys. The same applies to every file that you list as unreadable. These rules hold in every mode, including `full`:

- **Reading:** pi's reading tool cannot open these files.
- **Commands:** a command that names such a file is blocked, for example `cat .env`. A command with a wildcard, such as `cat *.md`, is blocked when the wildcard includes such a file.
- **Searching:** `grep -r`, `rg` and `git grep` are blocked, because they search every file. The model uses pi's own search tool instead, and piGent removes matches in unreadable files from its results.
- **Git history:** `git show HEAD:<file>` is blocked for unreadable files, and also for the protected files listed above. piGent removes the parts that belong to unreadable files from the output of `git diff`, `git show` and `git log -p`.

To protect more files, create the file `~/.config/pigent/policy.json`:

```json
{
  "protected_files": ["AGENTS.md", "notes_*.md"],
  "protected_dirs": ["migrations"],
  "unreadable_files": ["confidential.md"]
}
```

- `protected_files` and `protected_dirs` list files and folders that pi must not change.
- `unreadable_files` lists files that pi must neither read nor change, in addition to the files that hold passwords or keys.
- Write names only, without a path. `*` stands for any characters.

If the file contains a mistake, piGent refuses to start any task until the mistake is corrected.

### Limits of this protection

piGent checks the text of each command. It does not isolate pi from your computer.

- A script that pi runs, including a test, can do anything that you can do. The checks prevent accidents. They do not stop a model that deliberately works around them.
- A file name that appears only while a command runs is not recognized. Examples are `find -exec`, `xargs`, shell variables, and Git output that is passed on to another command.
- In `full` mode, commands are checked only for reading unreadable files, so a command can change protected files.
- For a local model, piGent removes passwords and keys from the environment that pi receives. A command can still find them if they are stored in files such as `~/.bashrc`.

Do not use `implement` or `full` for tasks that involve text from strangers, such as downloaded web pages, because such text can contain instructions to the model. If you need real isolation, run everything in a container or a virtual machine.

## Commands

| Command | What it does |
|---|---|
| `/piGent <task>` | Runs a task and shows the report |
| `/piGent status` | Checks the installation and the local model |
| `/piGent list` | Lists recent tasks with their identifiers |
| `/piGent result <id>` | Shows the report of an earlier task |
| `/piGent resume <id> <task>` | Continues an earlier task with new instructions |

These options go between `/piGent` and the task:

| Option | Meaning |
|---|---|
| `--mode <mode>` | `read`, `investigate`, `implement` or `full` |
| `--cloud` | Use the cloud model |
| `--cwd <folder>` | Work in another folder than the current one |
| `--attach <file>` | Give pi a file together with the task; images need a model that accepts images |
| `--detach` | Do not wait for the result; fetch it later with `result` |
| `--timeout <seconds>` | Stop the task after this time; the default is 3600 |
| `--model <provider>/<model>` | Use another model from `models.json` for this task |

A task that takes longer than nine minutes continues in the background. The answer then ends with `STATUS=running` and the identifier of the task, and `/piGent result <id>` shows the report later.

You can also use piGent without Claude Code:

```bash
node ~/.claude/skills/pigent-runtime/scripts/pigent.mjs run --mode investigate --cwd ~/my-project --task "Summarize this project."
```

## If something goes wrong

| What you see | What to do |
|---|---|
| Claude Code does not know `/piGent` | Run `install.sh` with `--all`, then start a new Claude Code session. |
| `launcher not found` | pi is not installed, or not on your `PATH`. Repeat step 1. |
| `unreachable` in the status | The model server is not running, or the address in `models.json` is wrong. Test it with `pi -p "Reply with OK"`. |
| `no 'local' provider` in the status | `models.json` has no entry named `local`. Repeat step 2, option A. For a cloud-only set-up, use `status --cloud`. |
| `pi ?` in the status, where a version number should be | pi did not report its version within 20 seconds, usually because the computer was busy. This is harmless: tasks are not affected. |
| pi answers but never reads a file or runs a command | The model or the server does not support tool calling. vLLM, for example, needs the option `--enable-auto-tool-choice` and a matching `--tool-call-parser`. |
| The report says `terminated` | The model repeated the same forbidden step five times. Use a mode that allows the step, or change the task. |
| The report says `error` | Read the reason in the first line of the report. Common causes are a wrong key, a wrong model name and an answer that was too long. |
| The report says `runner_error` | pi could not start, or a different provider answered than the one you asked for. |
| A message about the policy file | `policy.json` contains a mistake. The message names it. |

piGent keeps a complete record of every task under `~/.cache/pigent/runs/`, in one folder per task. `report.md` holds the report, `policy.jsonl` lists every allowed and blocked step, and `stderr.log` contains the error messages of pi. `trace.jsonl` is pi's own unfiltered log. It can contain text that piGent kept from the model, for example from `git log -p`, so do not share it without checking.

## Settings

All settings are optional. They are environment variables, set in the same way as in step 2, option B.

| Variable | Default | Meaning |
|---|---|---|
| `PIGENT_PROVIDER` | `local` | Name of the local model's entry in `models.json` |
| `PIGENT_CLOUD_PROVIDER` | `openrouter` | Provider for `--cloud` |
| `PIGENT_CLOUD_MODEL` | `anthropic/claude-opus-5` | Model for `--cloud` |
| `PIGENT_KEEP_ENV` | none | Names of password-like variables that a local task may see, separated by commas; needed only if your model server requires a key from a variable |
| `PIGENT_POLICY_FILE` | `~/.config/pigent/policy.json` | Location of the policy file |
| `PIGENT_RUNS_DIR` | `~/.cache/pigent/runs` | Where the records are kept |
| `PIGENT_LAUNCHER` | `~/.local/bin/pi`, then `pi` on the `PATH` | The pi program to start |

## For developers

- `skill/pigent-runtime/` contains the program. `scripts/pigent.mjs` starts and supervises pi, and `scripts/pigent-policy.mjs` decides which steps are allowed. `SKILL.md` describes the exact rules.
- `claude/` contains the `/piGent` command and the subagent.
- `tests/` contains the tests. They need Python with `pytest`, but neither a model nor a network:

  ```bash
  cd tests && python3 -m pytest -m unit
  ```

[oGentCo](https://github.com/alexs42/oGentCo-releaseVer) is the same tool for the OpenCode agent.

## How this was built

Author: Aleksandar Stanic-Kostic, MD, PhD.

Tools: piGent and its companion oGentCo were developed with a custom multi-harness, multi-agent configuration, designed and directed by the author, with extensive use of premade custom Claude Skills. Claude Code (Claude Fable 5, Claude Opus 5.5 with extra-high reasoning, and Claude Opus 5.6) was used for planning, implementation, testing and documentation. Codex CLI agents (GPT-6 Astra and GPT-6.3 Astra, both with extra-high reasoning) independently reviewed the plans and the code, and contributed fixes and tests.

## Licence

[MIT](LICENSE). Copyright (c) 2026 Aleksandar Stanic-Kostic.

pi is a separate project with its own licence, also MIT. piGent is not affiliated with pi or Anthropic.
