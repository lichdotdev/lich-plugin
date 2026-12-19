# Hook: bot access

Client side of the [bot-access contract](https://github.com/lichdotdev/lich/blob/main/docs/hooks/bot-access.md)
(the request, the answers, what counts as each git action and which session
works for a bot are defined in the lich repository; this plugin only
implements it).

Before a session runs a shell command or an MCP tool, the pre-tool hook asks
lich whether the call runs a git action the bot the session works for is
switched off for (push branches, push tags, merge pull requests). lich answers
`deny` with a reason in the session's prompt language, and the hook turns it
into the harness's own refusal, the same one the subagent veto uses
([subagent-cards.md](subagent-cards.md)). Every session asks: which ones work
for a bot is lich's call.

| Harness     | Client                       | Event                                         | Shell tool → `command`             | MCP tool → `mcp_tool`               | Veto                                           |
|-------------|------------------------------|-----------------------------------------------|------------------------------------|-------------------------------------|------------------------------------------------|
| Claude Code | `bot-access.sh claude`       | `PreToolUse` matcher `^(Bash\|Monitor\|PowerShell\|Shell\|mcp__.*\|MCP:.*)$` | `Bash`, `Monitor`, `PowerShell` (Windows): `tool_input.command`; a `Monitor` with none (a WebSocket) is allowed | `mcp__<server>__<tool>`             | `hookSpecificOutput.permissionDecision: "deny"` |
| Cursor CLI  | the Claude Code install's    | the same, in the terminal                     | `Shell`: `tool_input.command`      | `MCP:<tool>`                        | the same                                       |
| Codex       | `bot-access.sh codex`        | `PreToolUse` matcher `Bash\|mcp__.*`           | `Bash`: `tool_input.command`       | `mcp__<server>__<tool>`             | the same                                       |
| Antigravity | `bot-access.sh antigravity`  | `PreToolUse`, chained with the tool report and the subagent veto | `run_command`: `toolCall.args.CommandLine` | `call_mcp_tool`: `toolCall.args.ToolName` | `{"decision":"deny","reason":R}`, `allow` otherwise |
| Kiro CLI    | `bot-access.sh kiro`         | `preToolUse` `*`, registered by lich          | `shell` (the TUI), `execute_bash` (`--no-interactive`): `tool_input.command` | `@<server>/<tool>` | exit 2, `R` on stderr          |
| Crush       | `bot-access.sh crush`        | `PreToolUse`, every tool, registered by lich  | `bash`: `tool_input.command`       | `mcp_<server>_<tool>`               | exit 2, `R` on stderr                          |
| opencode 1  | `opencode/lich.js`           | `tool.execute.before`                         | `bash`: `args.command`             | `<server>_<tool>`                   | `throw new Error(R)`                           |
| oh-my-pi    | `omp/lich.js`                | `tool_call`                                   | `bash`: `input.command`            | `mcp__<server>_<tool>`              | `return {block: true, reason: R}`              |

`POST /bot-access` with `session_id`, `provider_session_id`, `tool`,
`command`, `mcp_tool` and `cwd`, every field present. `cwd` is the payload's
`cwd`, else Antigravity's first `workspacePaths`, else the hook's own working
directory; omp's is the bash call's `input.cwd`, opencode's the directory the
plugin was loaded for. The token rides an `Authorization: Bearer` header from
the script and `?token=` from the two modules, as in every other report.

## How it behaves

- **It blocks, 5 seconds at most.** Registrations give it 10 (Antigravity 20,
  the whole chain).
- **The reason is lich's**, passed on byte for byte.
- **A deny is a refusal** even with an empty or missing `reason`: the hook
  then gives the answer's `offline_reason`, or text of its own.
- **`locked` is kept on disk**, in a directory only the user can write:
  `$XDG_RUNTIME_DIR/lich-bot-access/` when set, else
  `${TMPDIR:-/tmp}/lich-bot-access-<uid>/`, and on Windows `lich-bot-access`
  under the user's temporary folder, created `0700`. A directory that is a
  symlink, another user's, or writable by group or others is no lock: neither
  read nor written. After every answer the file `<LICH_SESSION_ID>` there
  exists, holding the answer's `offline_reason`, when the answer said
  `locked: true`, and is removed when it said `false`. It is written to a new
  file, opened exclusively, and renamed over the old one, so a symlink at its
  path is replaced, never written through; one found there is not read.
- **When lich does not answer** (no listener, a timeout, a status but 200, a
  body that is not a decision) and that file exists, the hook refuses a git,
  `gh` or `glab` command and an MCP tool whose name holds `merge_pull_request`
  or `merge_merge_request`, with the `offline_reason` the file holds (lich's
  text, in the prompt language), or the plugin's English one when the file is
  empty. Everything else runs, and with no file everything does. The command
  is read word by word as lich reads it (`internal/bots/gitpush.go`
  `splitCommands`/`readChar` and `gitcmd.go` `commandWords`/`commandActions`
  there), ported to jq in the script and to JavaScript in both modules:
  quotes and backslashes join a word (`g""it`, `\git`), lich's separators
  (`&&`, `||`, `;`, `|`, `&`, new line, `$(`, backtick), `VAR=value`, reserved
  words, the wrappers with their options and `timeout`'s duration, a shell's
  `-c` line (`bash -lc`) read as a line of its own, and the command's base name
  lowercased without `.exe`. A change to lich's reader lands in all three.
- **opencode names an MCP tool `<server>_<tool>`** and gives no other sign of
  one, so every tool with an underscore in its name but `apply_patch` is asked
  about (lich's own tools included, which lich allows).
- **Antigravity gets one verdict per call.** Its `PreToolUse` command runs the
  tool report, then this check, and prints a deny if it got one; otherwise the
  subagent veto prints the verdict.
- **Codex on Windows** runs it through `hooks/win-veto.cmd`, which keeps stdout.
- **Outside lich** it allows everything and asks nothing.

## Registration lich writes

| Harness     | Event        | Matcher    | Command                                   | Timeout     |
|-------------|--------------|------------|-------------------------------------------|-------------|
| Kiro CLI    | `preToolUse` | `*`        | `"<plugin>/hooks/bot-access.sh" kiro`     | none written |
| Crush       | `PreToolUse` | every tool | `"<plugin>/hooks/bot-access.sh" crush`    | 10          |
| Antigravity | `PreToolUse` | `""`       | as shipped in `hooks.json`                | 20          |

The files each needs: `hooks/bot-access.sh` and `hooks/conversation-id.sh`.

## Measured, and not

Measured on 2026-12-19 against a stub MCP server and a hook that printed its
payload: Antigravity CLI 1.6.1, Codex 0.170.0 (`codex exec`), opencode 1.19.4
(`opencode run`), oh-my-pi 19.1.1 (`omp -p`), Kiro CLI 2.21.0 (the TUI and
`--no-interactive`), Crush v0.100.0 (`crush run`) and Cursor CLI 2026.11.19
(the TUI). On Cursor the plugin's matcher and Claude Code's deny JSON were
checked too: both a `Shell` and an `MCP:` call were refused with the reason
shown. `cursor-agent -p` runs no tool hook. The anchored matcher was checked
the same way on Claude Code 2.1.353 (`claude -p`): `Bash`, `Monitor`, whose
payload carries `tool_input.command`, and `mcp__github__merge_pull_request`
were all refused, and on Cursor CLI its `Shell` and `MCP:` calls.

Not measured: Kiro over ACP (lich's chat), opencode 2 (left out, as for the
subagent veto), Claude Code's `PowerShell` (served on Windows only), and
`win-veto.cmd` and the lock directory on a Windows machine.
