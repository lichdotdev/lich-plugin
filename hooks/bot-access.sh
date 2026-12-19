#!/bin/sh
# Asks lich whether a shell command or an MCP tool runs a git action the bot
# this session works for is switched off for, and turns lich's deny into the
# harness's own veto. Contract: docs/bot-access.md
# $1: the harness, which decides where the payload names the command or the MCP
#     tool and how the veto is spelled: claude (Cursor CLI runs this one too),
#     codex, antigravity, kiro or crush.
# stdin: the harness's pre-tool payload.
#
# Blocks like the subagent veto, 5 seconds at most. Unlike it, a lich that does
# not answer is not always an allow: while the last answer said the session is
# locked, a git, gh or glab command and an MCP merge tool are refused with the
# `offline_reason` that answer carried, since letting them through would be the
# bot getting back what the person switched off.

harness=$1

# Antigravity needs a verdict on every path; the others read silence as allow.
allow() {
  [ "$harness" = antigravity ] && printf '{"decision":"allow"}'
  exit 0
}

[ -n "$LICH_PORT" ] && [ -n "$LICH_TOKEN" ] && [ -n "$LICH_SESSION_ID" ] || allow

# Sent as X-Lich-Plugin on every request; bumped at release (CLAUDE.md, Release).
plugin_version=0.25.0

command -v jq >/dev/null 2>&1 || allow

if [ -r "${0%/*}/conversation-id.sh" ]; then
  . "${0%/*}/conversation-id.sh"
else
  conversation_id() { :; }
fi

payload=$(cat)
conversation=$(printf '%s' "$payload" | conversation_id)

# The body lich takes, or nothing for a call that is neither a shell command nor
# an MCP tool. Tool and field names were measured on each harness
# (docs/bot-access.md, Event → veto mapping).
body=$(printf '%s' "$payload" | jq -c --arg harness "$harness" --arg sid "$LICH_SESSION_ID" \
  --arg conversation "$conversation" --arg pwd "$PWD" '
  def s: if type == "string" then . else "" end;
  . as $root
  | (.tool_input // {}) as $in
  | (.toolCall.args // {}) as $args
  | (.tool_name // .toolCall.name // "" | s) as $tool
  | if $harness == "claude" then
      if $tool | IN("Bash", "Monitor", "PowerShell", "Shell") then {command: ($in.command | s)}
      elif ($tool | startswith("mcp__")) or ($tool | startswith("MCP:")) then {mcp_tool: $tool}
      else empty end
    elif $harness == "codex" then
      if $tool == "Bash" then {command: ($in.command | s)}
      elif $tool | startswith("mcp__") then {mcp_tool: $tool}
      else empty end
    elif $harness == "antigravity" then
      if $tool == "run_command" then {command: ($args.CommandLine | s)}
      elif $tool == "call_mcp_tool" then {mcp_tool: ($args.ToolName | s)}
      else empty end
    elif $harness == "kiro" then
      if $tool == "shell" or $tool == "execute_bash" then {command: ($in.command | s)}
      elif $tool | startswith("@") then {mcp_tool: $tool}
      else empty end
    elif $harness == "crush" then
      if $tool == "bash" then {command: ($in.command | s)}
      elif $tool | startswith("mcp_") then {mcp_tool: $tool}
      else empty end
    else empty end
  | select((.command // "" | test("\\S")) or (.mcp_tool // "" | test("\\S")))
  | {session_id: $sid, provider_session_id: $conversation, tool: $tool, command: "", mcp_tool: "",
     cwd: ([$root.cwd, $root.workspacePaths[0]?] | map(select(type == "string" and . != "")) | first // $pwd)}
    + .
' 2>/dev/null)
[ -n "$body" ] || allow

# The plugin's own reasons, for a deny lich gave none for and for a locked
# session lich does not answer. Kept out of `${reason:-…}`: inside double quotes
# bash outside POSIX mode, which is how win-veto.cmd runs this, reads the
# apostrophes there as quotes and fails to parse the script.
denied="lich blocked this: the person turned off part of this bot's git access. Do not try another way to do it; say what you would have run and leave it to the person."
unchecked="lich is not answering, so this bot's git access cannot be checked, and the person has turned some of it off. Do not try another way to do it; say what you would have run and leave it to the person."

deny() {
  case $harness in
    claude | codex)
      jq -nc --arg reason "$1" '{hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: $reason}}'
      ;;
    antigravity)
      jq -nc --arg reason "$1" '{decision: "deny", reason: $reason}'
      ;;
    kiro | crush)
      printf '%s' "$1" >&2
      exit 2
      ;;
  esac
  exit 0
}

# Neither the token nor the body goes in curl's command line, which every user
# on the machine can read (veto-subagent.sh does the same).
url="http://127.0.0.1:${LICH_PORT}/bot-access"
answer=$(printf '%s' "$body" |
  curl -s --max-time 5 -X POST \
    -H 'Content-Type: application/json' \
    -H "X-Lich-Plugin: ${plugin_version}" \
    --data-binary @- -w '\n%{http_code}' -K /dev/fd/3 "$url" 2>/dev/null 3<<EOF
header = "Authorization: Bearer ${LICH_TOKEN}"
EOF
)

# The lock lives in a directory only this user can write (docs/bot-access.md,
# Client rules): one anybody else could plant or rewrite would let them lift
# the hold or forge its reason. A directory that is not the user's own is no
# lock at all, neither read nor written.
case $(uname -s 2>/dev/null) in
  MINGW* | MSYS* | CYGWIN*)
    windows=true
    lock_dir="${TMPDIR:-${TMP:-/tmp}}/lich-bot-access"
    ;;
  *)
    windows=false
    if [ -n "$XDG_RUNTIME_DIR" ]; then
      lock_dir="$XDG_RUNTIME_DIR/lich-bot-access"
    else
      lock_dir="${TMPDIR:-/tmp}/lich-bot-access-$(id -u)"
    fi
    ;;
esac
lock="$lock_dir/$LICH_SESSION_ID"

# A real directory, owned by this user, that neither group nor others can
# write. Git Bash reports no meaningful owner or mode, and the folder it is in
# is the user's own temporary folder already.
own_dir() {
  [ -d "$lock_dir" ] && [ ! -L "$lock_dir" ] || return 1
  [ "$windows" = true ] && return 0
  set -- $(ls -ldn "$lock_dir" 2>/dev/null)
  [ "$3" = "$(id -u)" ] || return 1
  case $1 in ?????w* | ????????w*) return 1 ;; esac
}

# Written to a new file and renamed over the lock, so a symlink planted at the
# lock's path is replaced rather than written through.
write_lock() {
  mkdir -m 700 "$lock_dir" 2>/dev/null
  own_dir || return 0
  tmp=$(mktemp "$lock_dir/.$LICH_SESSION_ID.XXXXXX" 2>/dev/null) || return 0
  { printf '%s' "$1" >"$tmp" && mv -f "$tmp" "$lock"; } 2>/dev/null || rm -f "$tmp"
}

if [ "$(printf '%s' "$answer" | tail -n 1)" = 200 ]; then
  decision=$(printf '%s' "$answer" | sed '$d' | jq -c 'select(.decision == "allow" or .decision == "deny")' 2>/dev/null)
fi

if [ -n "$decision" ]; then
  if [ "$(printf '%s' "$decision" | jq -r '.locked == true')" = true ]; then
    write_lock "$(printf '%s' "$decision" | jq -j '.offline_reason | strings')"
  elif own_dir; then
    rm -f "$lock"
  fi
  [ "$(printf '%s' "$decision" | jq -r '.decision')" = deny ] || allow
  # A deny is a refusal even with no reason to give.
  reason=$(printf '%s' "$decision" | jq -j '[.reason, .offline_reason] | map(strings | select(. != "")) | first // empty')
  deny "${reason:-$denied}"
fi

own_dir && [ -f "$lock" ] && [ ! -L "$lock" ] || allow

# lich did not answer and the session was locked: hold what may run a held
# action, the command read word by word as lich reads it. `commands` and
# `holds_git` follow lich's internal/bots/gitpush.go (splitCommands, readChar)
# and gitcmd.go (commandWords, commandActions); a change there lands here.
# Prints true for a call that may run a held action. The program comes in on fd
# 3, stdin being the body.
holds() {
  jq -r -f /dev/fd/3 2>/dev/null 3<<'JQ'
# The commands of a shell line, each a list of words, read as lich's
# splitCommands and readChar read them (internal/bots/gitpush.go).
def commands:
  def flushword: if .in then .words += [.word] else . end | .word = "" | .in = false;
  def flushcmd: flushword | if (.words | length) > 0 then .out += [.words] else . end | .words = [];
  reduce scan("&&|\\|\\||[;|&\n]|\\$\\(|`|[ \t()]+|\\\\[\\s\\S]|'[^']*'?|\"[^\"]*\"?|[^ \t()&|;\n$`\\\\'\"]+|[\\s\\S]") as $t
    ({word: "", in: false, words: [], out: []};
     if $t | test("^(&&|\\|\\||[;|&\n]|\\$\\(|`)$") then flushcmd
     elif $t | test("^[ \t()]+$") then flushword
     elif ($t | length) == 2 and ($t | startswith("\\")) then .word += $t[1:] | .in = true
     elif $t | test("^['\"]") then .word += ($t[1:] | if endswith($t[0:1]) and length > 0 then .[:-1] else . end) | .in = true
     else .word += $t | .in = true end)
  | flushcmd | .out;

# Whether a line runs git, gh or glab, past what lich skips before a command
# (internal/bots/gitcmd.go, commandWords and commandActions).
def holds_git:
  def wrappers: {env: ["-u", "--unset", "-C", "--chdir"],
    sudo: ["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U"], doas: ["-u", "-C"],
    nice: ["-n", "--adjustment"], timeout: ["-s", "--signal", "-k", "--kill-after"],
    stdbuf: ["-i", "-o", "-e"], xargs: ["-I", "-n", "-P", "-d", "-L", "-s", "-a", "-E"],
    exec: ["-a"], command: [], nohup: []};
  def reserved: ["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "for", "case", "esac", "!", "{", "}", "time"];
  def wrapper_args($name; $opts):
    {a: ., done: false}
    | until(.done or (.a | length) == 0 or (.a[0] | startswith("-") | not);
        if .a[0] == "--" then .a |= .[1:] | .done = true
        elif (.a[0] | IN($opts[])) and (.a | length) > 1 then .a |= .[2:]
        else .a |= .[1:] end)
    | .a | if $name == "timeout" and length > 0 then .[1:] else . end;
  def command_words:
    if length == 0 then .
    else .[0] as $w
      | if ($w | startswith("-") | not) and ($w | contains("=")) or ($w | IN(reserved[])) then .[1:] | command_words
        elif wrappers | has($w) then .[1:] | wrapper_args($w; wrappers[$w]) | command_words
        else . end
    end;
  any(commands[];
    command_words
    | length > 0 and (
        (.[0] | ascii_downcase | split("/") | last | sub("\\.exe$"; "")) as $name
        | if $name == "git" or $name == "gh" or $name == "glab" then true
          elif $name | IN("sh", "bash", "zsh", "dash", "fish", "ksh") then
            .[1:] as $args
            | (first($args | to_entries[] | select(.value | startswith("-") and (startswith("--") | not) and contains("c")) | .key) // null) as $k
            | $k != null and $k + 1 < ($args | length) and ($args[$k + 1] | holds_git)
          else false end));

(.command | holds_git) or (.mcp_tool | test("merge_pull_request|merge_merge_request"))
JQ
}
held=$(printf '%s' "$body" | holds)
[ "$held" = true ] || allow
# lich writes the reason in the session's prompt language; a lock left by a lich
# that sent none is empty, and this English stands in.
reason=$(cat "$lock" 2>/dev/null)
deny "${reason:-$unchecked}"
