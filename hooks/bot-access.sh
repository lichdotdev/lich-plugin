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
plugin_version=0.23.0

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
      if $tool == "Bash" or $tool == "Shell" then {command: ($in.command | s)}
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

lock="${TMPDIR:-/tmp}/lich-bot-access/${LICH_SESSION_ID}"
if [ "$(printf '%s' "$answer" | tail -n 1)" = 200 ]; then
  decision=$(printf '%s' "$answer" | sed '$d' | jq -c 'select(.decision == "allow" or .decision == "deny")' 2>/dev/null)
fi

if [ -n "$decision" ]; then
  if [ "$(printf '%s' "$decision" | jq -r '.locked == true')" = true ]; then
    mkdir -p -m 700 "${lock%/*}" 2>/dev/null &&
      printf '%s' "$decision" | jq -j '.offline_reason | strings' >"$lock"
  else
    rm -f "$lock"
  fi
  reason=$(printf '%s' "$decision" | jq -j 'select(.decision == "deny") | .reason | strings')
  [ -n "$reason" ] && deny "$reason"
  allow
fi

[ -e "$lock" ] || allow

# lich did not answer and the session was locked: hold what may run a held
# action, read as lich reads it (docs/bot-access.md). The command is cut at
# lich's separators and at quotes and parentheses too, so `bash -lc "git push"`
# and `$(git push)` count. A part held starts with git, gh or glab after any
# `VAR=value`, or starts with one of the reserved words or wrappers lich skips
# and names one of the three anywhere after it, which covers their options and
# `timeout`'s duration without parsing them. Both overreach (an echo of quoted
# text starting with git, `sudo -u git ls`), and only while lich is down.
held=$(printf '%s' "$body" | jq -r '
  ([.command | splits("&&|\\|\\||[;|&\n\"'"'"'()`]")]
   | any(test("^\\s*([A-Za-z_][A-Za-z0-9_]*=\\S*\\s+)*((env|sudo|doas|nice|timeout|stdbuf|xargs|command|exec|nohup|time|if|then|else|elif|fi|do|done|while|until|for|case|esac|!|\\{|\\})(\\s.*)?\\s)?(\\S*/)?(git|gh|glab)(\\s|$)")))
  or (.mcp_tool | test("merge_pull_request|merge_merge_request"))' 2>/dev/null)
[ "$held" = true ] || allow
# lich writes the reason in the session's prompt language; a lock left by a lich
# that sent none is empty, and this English stands in.
reason=$(cat "$lock" 2>/dev/null)
deny "${reason:-lich is not answering, so this bot's git access cannot be checked, and the person has turned some of it off. Do not try another way to do it; say what you would have run and leave it to the person.}"
