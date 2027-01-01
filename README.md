# Basegrad MCP

For new installations, use `npx -y @basegrad/mcp` once the package is published and its installation is verified. Only after that verification should maintainers deprecate `@gridlinegpu/mcp`. Existing installations can still run `gridline-mcp`.

[![GridlineGPU/gridline-mcp MCP server](https://glama.ai/mcp/servers/GridlineGPU/gridline-mcp/badges/score.svg)](https://glama.ai/mcp/servers/GridlineGPU/gridline-mcp)

Basegrad turns the work you do most into a small model you own that
continuously improves. This server lets an AI agent (Claude Code, Claude Desktop or any other MCP
client) train, evaluate and run open models through Basegrad's OpenAI-compatible API, with no GPUs,
containers or sandboxes to manage.

- Docs: <https://basegrad.com/docs/agents>
- Pricing: <https://basegrad.com/pricing>
- Benchmark: <https://basegrad.com/benchmarks/fda-maude>
- Basegrad API base URL: `https://api.basegrad.com/openai/v1`

## Install Basegrad from npm

You need Node.js 18 or later. Run the server over stdio with `npx -y @basegrad/mcp`. If installed globally with `npm install -g @basegrad/mcp`, run `basegrad-mcp`.

To migrate an existing client, keep its server name and replace `@gridlinegpu/mcp@0.1.14` with `@basegrad/mcp` in the npx arguments. For a global install, change the command from `gridline-mcp` to `basegrad-mcp` after installing the new package.

The Basegrad server checks each row independently. It uses the first nonblank value from left to right, skipping empty and whitespace-only settings.

| First choice | Legacy alias | Default |
| --- | --- | --- |
| `BASEGRAD_AUTH_URL` | `GRIDLINE_AUTH_URL` | `https://basegrad.com` for login |
| `BASEGRAD_BASE_URL` | `GRIDLINE_BASE_URL` | `https://api.basegrad.com/openai/v1` for API requests |
| `BASEGRAD_TOKEN` | `GRIDLINE_TOKEN` | Use the saved login or sign in through the browser |
| `BASEGRAD_API_TOKEN_FILE` | `GRIDLINE_API_TOKEN_FILE` | Use the server’s default login file |

To keep using Gridline with the Basegrad package, set `GRIDLINE_AUTH_URL` to `https://gridlinegpu.com` and `GRIDLINE_BASE_URL` to `https://api.gridlinegpu.com/openai/v1`. Leave the corresponding Basegrad overrides blank. Use a separate login file for each service.

### Build from source

Use a checkout containing the Basegrad port. With dependencies installed, run `bun run build` in the repository root. In your MCP client, set the stdio command to `node` and the sole argument to the absolute path to `dist/main.js`. Restart the client and use the same tools to submit a training task as in [A worked loop](#a-worked-loop).

### Claude Code

```sh
claude mcp add basegrad --scope user -- npx -y @basegrad/mcp
```

No key is needed up front: see [Logging in](#logging-in). To pass a key you already have, add
`--env BASEGRAD_TOKEN=$BASEGRAD_TOKEN` before `--`.

`--scope user` makes the server available in every project; leave it out to add it to the current
project only. Check it with `claude mcp list`, or `/mcp` inside Claude Code.

### Cursor

Add the server to `~/.cursor/mcp.json` (every project) or `.cursor/mcp.json` in a project's root
(that project only), then enable it under Cursor Settings → MCP:

```json
{
  "mcpServers": {
    "basegrad": {
      "command": "npx",
      "args": ["-y", "@basegrad/mcp"]
    }
  }
}
```

Do not write your key in `.cursor/mcp.json`: a project's file is easy to commit by accident. Log in
through your browser instead (see [Logging in](#logging-in)), or set `BASEGRAD_TOKEN` in your
environment and add `"env": { "BASEGRAD_TOKEN": "${env:BASEGRAD_TOKEN}" }`.

### Claude Desktop

Open Settings → Developer → Edit Config, which opens `claude_desktop_config.json`
(`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS,
`%APPDATA%\Claude\claude_desktop_config.json` on Windows). Add the server under `mcpServers`, save,
and restart Claude Desktop:

```json
{
  "mcpServers": {
    "basegrad": {
      "command": "npx",
      "args": ["-y", "@basegrad/mcp"]
    }
  }
}
```

Claude Desktop starts `npx` itself, so Node.js 18 or later has to be installed where it can find it.

### Any other MCP client with a JSON config

The same block works in any client that reads an `mcpServers` config:

```json
{
  "mcpServers": {
    "basegrad": {
      "command": "npx",
      "args": ["-y", "@basegrad/mcp"]
    }
  }
}
```

Start without a key and use the login tool. Check the code at <https://basegrad.com/cli/auth> before approving. If both token variables are set, `BASEGRAD_TOKEN` wins.

Its name in the official MCP Registry is `io.github.GridlineGPU/mcp` (see `server.json` in this
folder).

## Existing Gridline installations

To keep running the legacy version, use `npx -y @gridlinegpu/mcp@0.1.14`. This version reads only `GRIDLINE_*` settings and defaults to `https://api.gridlinegpu.com/openai/v1`. The login and environment details below cover version 0.1.14.

### Logging in

The server finds its API key in this order:

1. `GRIDLINE_TOKEN`, if set.
2. The private key file that `gridline login` (the Python SDK, `pip install gridlinegpu`) or this
   server's login saved: `GRIDLINE_API_TOKEN_FILE`, else `~/.config/gridline/python-token`. A key
   recorded as expired is skipped.
3. Otherwise every tool answers `not_logged_in`, and the agent calls the `login` tool. It opens
   <https://gridlinegpu.com/cli/auth> with a one-time code (and returns the URL and code, for the
   agent to show you). Sign in, or sign up if you are new, check the code matches and click
   Approve. The agent calls `login` again, and the server saves a 90-day key (scopes `read` and
   `routing:write`, the same as a dashboard key) to the file above, mode 0600. The key is never
   printed or returned to the agent. You can list and revoke keys in the dashboard.

If a saved key stops working, `login` finds out with one request to the API and asks for a new
approval. It can't replace a key set in `GRIDLINE_TOKEN`: remove or change that setting, then restart
the server.

`login`, `signup` and `email_login` replace the key file only if it holds a Gridline key. If
something else is at that path, such as notes, an empty file, a folder or a link, they leave it alone
and say how to choose another path. Starting a login with `force: true` replaces any regular file.

No account yet? Call `signup` with `accept_terms` false to show the terms and privacy policy.
After consent, call it with `email` and `accept_terms` true to send a 6-digit code. Within one
hour call `signup` again with the same email, `accept_terms` true and the emailed `code` as a
string. Only this call creates the account and saves the key privately. Repeat the first send
after a minute to replace a code. `verify_email` is for existing keys. A new account then opens once, before its first upload or job: `add_credit` returns a card checkout link you pay once (the first payment opens it too) (or a USDC Solana Pay request, when that is open). For an existing account, `email_login` emails you a code and turns it into a key, with no browser. `list_keys` lists your keys (with an emailed code) and `revoke_key` revokes the server's own key (`this_key: true`), or another key with the code. Closing the account stays in the dashboard.

### Gridline npm 0.1.14 environment

| Variable | Required | Meaning |
| --- | --- | --- |
| `GRIDLINE_TOKEN` | no | Your Gridline API key. Sent only as the `Authorization: Bearer` header to Gridline's API; never printed and never returned in a tool result. Without it, see [Logging in](#logging-in). |
| `GRIDLINE_API_TOKEN_FILE` | no | The private key file to read and to save a login to (default `~/.config/gridline/python-token`, shared with the Python SDK). |
| `GRIDLINE_BASE_URL` | no | Overrides the API base URL. Must be https. |
| `GRIDLINE_AUTH_URL` | no | Overrides the login site (default `https://gridlinegpu.com`). Must be https. |

## Spending credit: `confirm_spend`

Ask your agent to show you the quote or price before you approve a charge.
For `create_fine_tune`, `compare_fine_tune`, `create_eval_run`, `create_distillation` and
`task_create`, set `dry_run` to true to get a quote. To start work, set `confirm_spend` to true.
A task also needs `spend_cap_usd`. Creating a batch also requires confirmation.
Check rates and minimums at <https://basegrad.com/pricing>.

### When a paid start fails

Each of these tools sends its start once, with one `Idempotency-Key`: the one you pass as
`idempotency_key`, or a new one. It does not follow a redirect.

- If the answer was lost, timed out, was incomplete, or was a redirect or an HTTP 5xx, the job may
  have started. The error says so, names the key and says which tool to check. A second start can be
  a second bill, so check before you send it again, even with the same key.
- If the server refused the request (HTTP 4xx), that request started nothing you pay for. A refused
  eval run or comparison can still appear in your list as failed.

## Tools

| Tool | Spends credit | What it does |
| --- | --- | --- |
| `login` | no | Log in through your browser when no key is set (see [Logging in](#logging-in)). |
| `list_models` | no | Base models you can batch or fine-tune on, and your `ft:` models. |
| `upload_file` | no | Upload a local JSONL file (purpose `fine-tune` or `batch`). |
| `create_fine_tune` | yes | Start a LoRA, QLoRA or DPO fine-tuning job, or quote it with `dry_run`. |
| `list_fine_tunes` | no | Your fine-tuning jobs. |
| `get_fine_tune` | no | A job's status, its quote and its `ft:` model once it succeeds. |
| `list_fine_tune_events` | no | A job's progress and loss. |
| `cancel_fine_tune` | no | Cancel a fine-tuning job. |
| `create_batch` | yes | Run a batch on a base model or your `ft:` model. |
| `list_batches` | no | Your batches, newest first. |
| `get_batch` | no | A batch's status, counts and output file ids. |
| `cancel_batch` | no | Cancel a batch. |
| `download_results` | no | Save a batch's output or error file to a local path. By default, the download stops if the path already exists. Set `overwrite` to true to replace a regular file. |
| `create_eval` | no | Define an eval: its item schema and graders. |
| `create_eval_run` | yes | Run an eval, or quote it with `dry_run`. |
| `list_eval_runs` | no | An eval's runs, newest first. |
| `get_eval_run` | no | A run's status and per-grader results. |
| `list_output_items` | no | A run's graded rows. |
| `create_distillation` | yes | Run a one-call distillation job (teacher, student, prompt baking with `student_system`), or quote it with `dry_run`. |
| `list_distillations` | no | Your distillation jobs. |
| `get_distillation` | no | A job's status, stage, costs and its `ft:` model once it succeeds. |
| `list_distillation_events` | no | A job's stage events. |
| `cancel_distillation` | no | Cancel a distillation job and its current stage. |
| `request_merged_weights` | no | Export an `ft:` model merged into its base. |
| `get_merged_weights` | no | A merged-weights export's status and files. |
| `get_merged_file_url` | no | A signed download URL for stored weights, or a Gridline API URL for a serving config. Send your API key only when `requires_authorization` is true. |
| `compare_fine_tune` | yes | Compare a fine-tuned model with its base, or quote it with `dry_run`. |
| `get_fine_tune_comparison` | no | A comparison's status and report. |
| `task_create` | yes | Create a task and its first version, or quote it with `dry_run`. |
| `task_list` | no | Your tasks, newest first. |
| `task_get` | no | A task with its live version and its latest version. |
| `task_update` | no | Rename a task, or set its metadata or its serving (batch only today). |
| `task_delete` | no | Delete a task and its versions. Refused while a version is running. |
| `task_versions_list` | no | A task's versions, newest first. |
| `task_version_get` | no | One version of a task: its status, and its scores once it succeeds. |
| `task_improve` | no | Quote the next version of a task. It starts no job. |
| `datasets_list` | no | Your datasets, with the id and version a task trains on. |

## A worked loop

Ask your agent, for example: "Fine-tune qwen3.5-9b on ./train.jsonl, compare it with the
base on ./eval.jsonl, and run ./requests.jsonl as a batch on whichever scores higher. Tell me what
each paid step will cost before you run it." It uploads the files, starts the fine-tune, quotes and
runs an eval on both models, then batches on the better one and downloads the results.

## Licence

MIT: see `LICENSE`. Use of Gridline's API is subject to Gridline's terms
(<https://gridlinegpu.com/terms>). The bundled third-party packages and their licences are listed in
`THIRD_PARTY_NOTICES.md`.
