# Sourced by the report scripts, not run: conversation_id reads a hook payload on
# stdin and prints the provider's id for the conversation that fired it, or
# nothing; from_subagent succeeds when a subagent inside it did. Antigravity names it `conversationId`, every other harness
# `session_id`. Prefers jq; falls back to sed so it works on Windows, where jq is
# usually absent but sed (Git Bash) is not.
conversation_id() {
  if command -v jq >/dev/null 2>&1; then
    jq -r '.conversationId // .session_id // empty' 2>/dev/null
  else
    sed -n -e 's/.*"conversationId"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
           -e 's/.*"session_id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1
  fi
}

# context_window prints `,"model":…,"window":…` for a report's body, or nothing:
# Claude Code's tool, Stop and StopFailure payloads name the model and the size
# of its context window (from 2.1.345, measured on 2.1.346), no other event or
# harness does. Without jq the two are matched side by side, as Claude Code
# writes them, so a tool input's own `model` alone is not taken for the
# session's. A tool input holding that same pair as an object is, being the last
# match: lich drops a window whose model is not the conversation's.
context_window() {
  if command -v jq >/dev/null 2>&1; then
    jq -r 'select((.model | type) == "string" and (.context_window.context_window_size | type) == "number")
      | ",\"model\":\(.model | tojson),\"window\":\(.context_window.context_window_size)"' 2>/dev/null
  else
    sed -n 's/.*"model"[[:space:]]*:[[:space:]]*\("[^"\\]*"\)[[:space:]]*,[[:space:]]*"context_window"[[:space:]]*:[[:space:]]*{[[:space:]]*"context_window_size"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/,"model":\1,"window":\2/p' | head -n 1
  fi
}

# Claude Code fires the session's tool hooks for its subagents too, adding
# `agent_id` (measured on 2.1.302), and their tools keep running after the
# session's Stop. Without jq the match is not anchored to the top level, so a
# tool input carrying its own `agent_id` reads as a subagent's call: one
# unreported tool, against a card stuck on busy.
from_subagent() {
  if command -v jq >/dev/null 2>&1; then
    jq -e 'has("agent_id")' >/dev/null 2>&1
  else
    grep -q '"agent_id"[[:space:]]*:[[:space:]]*"'
  fi
}
