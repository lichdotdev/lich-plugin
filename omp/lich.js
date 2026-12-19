// Reports an omp (oh-my-pi) session to lich. Contracts: ../docs/, canonical in
// https://github.com/lichdotdev/lich/tree/main/docs/hooks
//
// omp runs no hook commands. `--hook` and `--extension` are the same list — it
// merges both into one set of extension paths and loads every entry as a module
// (`import()`), so even the files it calls "hooks" are modules, never scripts
// fed a payload on stdin. So this one file plays the part the four hooks/*.sh
// scripts play on the harnesses that do run commands, the way opencode/lich.js
// does: same transport, same payloads, same rule — outside lich it is a no-op,
// and it never fails the user's turn. It blocks in three places, because there
// the answer is what the model reads: a `task` call waiting on lich's veto
// (vetoReason), a shell command or an MCP tool waiting on the bot's git access
// (botAccessDenial), and a write waiting on lich's edit note (touchedNote), all
// below.
//
// Every event name and context method used here was measured against omp
// v17.3.0 (@oh-my-pi/pi-coding-agent), against a stub listener, not read off
// its documentation. 17.x moves fast: re-measure before trusting a name that is
// not in this file.
//
// The transport below is a copy of opencode/lich.js's, not an import of it.
// Each client is a single file dropped into its harness's own directory, with
// no package around it to resolve a shared module from — so the duplication is
// the packaging, not an oversight.

import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Fire and forget. No report is awaited but three: omp awaits its extension handlers,
// so a slow or dead listener would sit in front of the agent's next step. The
// environment is read per report rather than at import, so a module loaded
// outside lich stays a no-op instead of a cached decision.
// Sent as X-Lich-Plugin on every report; bumped at release (CLAUDE.md, Release).
const PLUGIN_VERSION = "0.23.0"

function report(path, body) {
  const port = process.env.LICH_PORT
  const token = process.env.LICH_TOKEN
  const session = process.env.LICH_SESSION_ID
  if (!port || !token || !session) return
  try {
    fetch(`http://127.0.0.1:${port}/${path}?token=${token}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-lich-plugin": PLUGIN_VERSION },
      body: JSON.stringify({ session_id: session, ...body }),
      signal: AbortSignal.timeout(1000),
    }).catch(() => {})
  } catch {}
}

// The one request this module awaits: lich's answer decides whether a `task`
// call runs (docs/subagent-cards.md), so the call waits for it, 10 seconds at
// most. Every way of not getting a deny (an error, a timeout, a status other
// than 200, a body that is not a decision) resolves to undefined, which lets
// the call run. A deny resolves to lich's reason, untouched.
const VETO_WAIT_MS = 10000

async function vetoReason(body) {
  try {
    const res = await fetch(
      `http://127.0.0.1:${process.env.LICH_PORT}/subagent?token=${process.env.LICH_TOKEN}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-lich-plugin": PLUGIN_VERSION },
        body: JSON.stringify({ session_id: process.env.LICH_SESSION_ID, ...body }),
        signal: AbortSignal.timeout(VETO_WAIT_MS),
      },
    )
    if (res.status !== 200) return undefined
    const answer = await res.json()
    return answer?.decision === "deny" && typeof answer.reason === "string" && answer.reason !== ""
      ? answer.reason
      : undefined
  } catch {
    return undefined
  }
}

// lich's say on a shell command or an MCP tool, for a session working for a bot
// whose git access the person switched off in part (docs/bot-access.md). The
// call waits for it, 5 seconds at most. Each answer's `locked` is kept in a
// file the scripts share, holding the answer's `offline_reason`, and when lich
// does not answer while that file exists, a git, gh or glab command or an MCP
// merge tool is refused with that reason (BOT_ACCESS_UNCHECKED when the file is
// empty): letting it through would hand the bot back what the person switched
// off. Resolves to the reason of a refusal, or undefined.
const BOT_ACCESS_WAIT_MS = 5000
const MERGE_TOOL = /merge_pull_request|merge_merge_request/
const BOT_ACCESS_UNCHECKED =
  "lich is not answering, so this bot's git access cannot be checked, and the person has turned some of it off. Do not try another way to do it; say what you would have run and leave it to the person."
const BOT_ACCESS_DENIED =
  "lich blocked this: the person turned off part of this bot's git access. Do not try another way to do it; say what you would have run and leave it to the person."

// A command line read word by word as lich reads it, and as hooks/bot-access.sh
// does: internal/bots/gitpush.go (splitCommands, readChar) and gitcmd.go
// (commandWords, commandActions) in lich. A change there lands in all three.
const SHELL_TOKEN =
  /&&|\|\||[;|&\n]|\$\(|`|[ \t()]+|\\[\s\S]|'[^']*'?|"[^"]*"?|[^ \t()&|;\n$`\\'"]+|[\s\S]/g
const SHELL_SEPARATOR = /^(&&|\|\||[;|&\n]|\$\(|`)$/
const RESERVED_WORDS = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "for", "case", "esac", "!", "{", "}", "time"])
// Each wrapper with the options that take the next word.
const WRAPPERS = new Map([
  ["env", ["-u", "--unset", "-C", "--chdir"]],
  ["sudo", ["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U"]],
  ["doas", ["-u", "-C"]],
  ["nice", ["-n", "--adjustment"]],
  ["timeout", ["-s", "--signal", "-k", "--kill-after"]],
  ["stdbuf", ["-i", "-o", "-e"]],
  ["xargs", ["-I", "-n", "-P", "-d", "-L", "-s", "-a", "-E"]],
  ["exec", ["-a"]],
  ["command", []],
  ["nohup", []],
])
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh"])
const HELD_COMMANDS = new Set(["git", "gh", "glab"])

function shellCommands(line) {
  const out = []
  let words = []
  let word = ""
  let inWord = false
  const flushWord = () => {
    if (inWord) words.push(word)
    word = ""
    inWord = false
  }
  for (const [token] of line.matchAll(SHELL_TOKEN)) {
    if (SHELL_SEPARATOR.test(token)) {
      flushWord()
      if (words.length > 0) out.push(words)
      words = []
    } else if (/^[ \t()]+$/.test(token)) flushWord()
    else {
      if (token.length === 2 && token[0] === "\\") word += token[1]
      else if (token[0] === "'" || token[0] === '"') {
        const inner = token.slice(1)
        word += inner.length > 0 && inner.endsWith(token[0]) ? inner.slice(0, -1) : inner
      } else word += token
      inWord = true
    }
  }
  flushWord()
  if (words.length > 0) out.push(words)
  return out
}

function commandWords(words) {
  while (words.length > 0) {
    const w = words[0]
    if ((!w.startsWith("-") && w.includes("=")) || RESERVED_WORDS.has(w)) words = words.slice(1)
    else if (WRAPPERS.has(w)) {
      let args = words.slice(1)
      while (args.length > 0 && args[0].startsWith("-")) {
        if (args[0] === "--") {
          args = args.slice(1)
          break
        }
        args = args.slice(WRAPPERS.get(w).includes(args[0]) && args.length > 1 ? 2 : 1)
      }
      words = w === "timeout" && args.length > 0 ? args.slice(1) : args
    } else return words
  }
  return words
}

function holdsGit(line) {
  return shellCommands(line).some((all) => {
    const words = commandWords(all)
    if (words.length === 0) return false
    const name = words[0].toLowerCase().split("/").pop().replace(/\.exe$/, "")
    if (HELD_COMMANDS.has(name)) return true
    if (!SHELLS.has(name)) return false
    const args = words.slice(1)
    const flag = args.findIndex((a) => a.startsWith("-") && !a.startsWith("--") && a.includes("c"))
    return flag >= 0 && flag + 1 < args.length && holdsGit(args[flag + 1])
  })
}

// The lock lives in a directory only this user can write (docs/bot-access.md,
// Client rules): one anybody else could plant or rewrite would let them lift the
// hold or forge its reason. A directory that is not the user's own is no lock.
function botAccessLockDir() {
  if (process.platform === "win32") return join(tmpdir(), "lich-bot-access")
  if (process.env.XDG_RUNTIME_DIR) return join(process.env.XDG_RUNTIME_DIR, "lich-bot-access")
  return join(process.env.TMPDIR || "/tmp", `lich-bot-access-${process.getuid()}`)
}

function ownDir(dir) {
  try {
    const st = lstatSync(dir)
    if (!st.isDirectory()) return false
    return process.platform === "win32" || (st.uid === process.getuid() && (st.mode & 0o022) === 0)
  } catch {
    return false
  }
}

// Written to a new file, opened exclusively, and renamed over the lock, so a
// symlink planted at the lock's path is replaced rather than written through.
function keepLock(dir, session, answer) {
  try {
    if (answer.locked !== true) {
      if (ownDir(dir)) rmSync(join(dir, session), { force: true })
      return
    }
    try {
      mkdirSync(dir, { mode: 0o700 })
    } catch {}
    if (!ownDir(dir)) return
    const fresh = join(dir, `.${session}.${process.pid}.${Date.now()}`)
    writeFileSync(fresh, typeof answer.offline_reason === "string" ? answer.offline_reason : "", { flag: "wx", mode: 0o600 })
    renameSync(fresh, join(dir, session))
  } catch {}
}

/** The reason the lock holds, "" for an empty one, or undefined for no lock. */
function lockedReason(dir, session) {
  try {
    if (!ownDir(dir) || !lstatSync(join(dir, session)).isFile()) return undefined
    return readFileSync(join(dir, session), "utf8")
  } catch {
    return undefined
  }
}

async function botAccessDenial(fields) {
  const session = process.env.LICH_SESSION_ID
  const dir = botAccessLockDir()
  const body = { session_id: session, provider_session_id: "", tool: "", command: "", mcp_tool: "", cwd: "", ...fields }
  try {
    const res = await fetch(`http://127.0.0.1:${process.env.LICH_PORT}/bot-access?token=${process.env.LICH_TOKEN}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-lich-plugin": PLUGIN_VERSION },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(BOT_ACCESS_WAIT_MS),
    })
    const answer = res.status === 200 ? await res.json() : undefined
    if (answer?.decision === "allow" || answer?.decision === "deny") {
      keepLock(dir, session, answer)
      if (answer.decision === "allow") return undefined
      // A deny is a refusal even with no reason to give.
      return [answer.reason, answer.offline_reason].find((r) => typeof r === "string" && r !== "") ?? BOT_ACCESS_DENIED
    }
  } catch {}
  const held = holdsGit(body.command) || MERGE_TOOL.test(body.mcp_tool)
  if (!held) return undefined
  const reason = lockedReason(dir, session)
  return reason === undefined ? undefined : reason || BOT_ACCESS_UNCHECKED
}

const text = (value) => (typeof value === "string" ? value : "")

// The files a write touched go to lich, which answers with a note when another
// session wrote one of them minutes ago (docs/session-touched.md). The note is
// lich's, handed to the model as the tool's result goes back, so the request is
// awaited, a second at most like every report. Every failure says nothing.
async function touchedNote(paths) {
  const port = process.env.LICH_PORT
  const token = process.env.LICH_TOKEN
  const session = process.env.LICH_SESSION_ID
  if (!port || !token || !session) return undefined
  try {
    const res = await fetch(`http://127.0.0.1:${port}/session-touched?token=${token}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-lich-plugin": PLUGIN_VERSION },
      body: JSON.stringify({ session_id: session, ...(paths.length > 0 ? { paths } : {}) }),
      signal: AbortSignal.timeout(1000),
    })
    if (res.status !== 200) return undefined
    const answer = await res.json()
    return typeof answer?.note === "string" && answer.note !== "" ? answer.note : undefined
  } catch {
    return undefined
  }
}

/** The absolute paths among `candidates`, each once, in order. */
function absolutePaths(candidates) {
  return [...new Set(candidates.filter((p) => typeof p === "string" && p.startsWith("/")))]
}

// The `task` call as lich's /subagent body, one task per entry of its `tasks`,
// or undefined when lich would refuse it for want of a prompt, which leaves it
// native without asking. Field names are the contract's table (Event → veto
// mapping), measured on 18.8.9 there; how `context` joins each prompt is not
// given, so it goes first with a blank line after it.
function subagentBody(event, ctx) {
  const input = event?.input
  const entries = Array.isArray(input?.tasks) ? input.tasks : []
  const context = text(input?.context).trim()
  const tasks = entries.map((entry) => ({
    title: text(entry?.name),
    prompt: context && text(entry?.task) ? `${context}\n\n${text(entry.task)}` : text(entry?.task),
    type: text(entry?.agent),
  }))
  if (tasks.length === 0 || tasks.some((task) => task.prompt.trim() === "")) return undefined
  return {
    provider_session_id: sessionIdOf(ctx) ?? "",
    nested: false,
    call: "spawn",
    tool: event.toolName,
    tool_use_id: text(event.toolCallId),
    tasks,
    model: "",
    sealed: false,
    isolation: "",
    background: false,
  }
}

// The call as lich's /bot-access fields, or undefined for a tool lich does not
// judge: `bash` with its `command` and `cwd`, and an MCP tool, which omp names
// `mcp__<server>_<tool>` (both measured on 19.1.1).
function botAccessFields(event, ctx) {
  const tool = event.toolName
  const base = { provider_session_id: sessionIdOf(ctx) ?? "", tool, cwd: text(event.input?.cwd) || process.cwd() }
  if (tool === "bash") return text(event.input?.command).trim() ? { ...base, command: event.input.command } : undefined
  if (tool.startsWith("mcp__")) return { ...base, mcp_tool: tool }
  return undefined
}

function inLich() {
  return Boolean(process.env.LICH_PORT && process.env.LICH_TOKEN && process.env.LICH_SESSION_ID)
}

// The words for what a tool acts on. omp's built-ins name it `path` (read,
// write, edit, glob), `command` (bash) or `pattern` (grep) — those three are
// measured. `filePath` / `query` / `url` follow for the tools omp does not
// define itself: an extension's or an MCP server's, which spell it however
// their author did. A call carrying none of them sends no detail, which the
// contract accepts.
function detailOf(input) {
  if (!input || typeof input !== "object") return undefined
  for (const key of ["path", "command", "pattern", "filePath", "query", "url"]) {
    const value = input[key]
    if (typeof value === "string" && value !== "") return value
  }
  return undefined
}

// The tools that write to disk, so a git-status refresh is worth its cost.
// Mirrors the `Edit|Write|NotebookEdit|Bash` matcher the script harnesses
// register, in omp's own lower-case spelling. Read-only tools (`read`, `grep`,
// `glob`) must stay out: a refresh per read would cost more than the ~3s poll
// it front-runs.
const WRITERS = new Set(["write", "edit", "bash", "notebook"])

// The id of the session the manager holds, or undefined when it holds none.
function sessionIdOf(ctx) {
  const id = ctx?.sessionManager?.getSessionId?.()
  return typeof id === "string" && id !== "" ? id : undefined
}

// The conversation a state report comes from, so lich can drop one from an
// agent CLI nested in the session (docs/session-state.md, Nested agent CLIs).
function conversation(ctx) {
  const id = sessionIdOf(ctx)
  return id === undefined ? {} : { provider_session_id: id }
}

// omp catches what a handler throws, but a throwing extension is still a
// visible startup warning and a line in its log. Nothing here is worth either.
// omp heads a generated title with a card, `<icon> <CODE>: <title>` (its
// `title.icons` setting, on by default; measured on 18.8.9), which a lich card
// would show as a Nerd Font glyph and a shouting prefix. The pattern and the
// icon test mirror omp's own `splitCardTitle` (src/utils/title-card.ts): an
// icon is non-ASCII and at most 8 codepoints, so `Fix: the parser` stays whole.
const CARD_LINE = /^(\S+) ([A-Z0-9]{1,6}): (\S.*)$/u
const MAX_ICON_CODEPOINTS = 8

function cardIcon(icon) {
  const chars = [...icon]
  return chars.length <= MAX_ICON_CODEPOINTS && chars.every((char) => char.charCodeAt(0) >= 0x80)
}

function withoutCard(title) {
  const line = CARD_LINE.exec(title)
  return line && cardIcon(line[1]) ? line[3] : title
}

const safely = (fn) => (event, ctx) => {
  try {
    fn(event, ctx)
  } catch {}
}

export default function lichPlugin(pi) {
  // Outside lich, nothing is subscribed at all. omp discovers `~/.claude`
  // wholesale, so an install meant for lich is loaded by every omp run on the
  // machine; there is no per-harness registration to gate on. `report` guards
  // itself too — this one just makes sure there is nothing to guard.
  if (!pi || typeof pi.on !== "function" || !inLich()) return

  // The last title sent, so a title that has not changed is not re-sent. lich
  // applies a title only while the card's label is still automatic, so a repeat
  // would be harmless — but it would also be a POST per turn saying nothing.
  let reportedTitle = ""

  // omp generates its session title asynchronously, after a turn: the manager
  // holds it (`getSessionName`) once `setSessionName` has run. So it is read at
  // the end of a turn and at the start of the next — a session whose only turn
  // is its last still reports the title that turn produced, one turn later.
  const reportTitle = (ctx) => {
    const title = ctx?.sessionManager?.getSessionName?.()
    const trimmed = typeof title === "string" ? withoutCard(title.trim()) : ""
    if (!trimmed || trimmed === reportedTitle) return
    reportedTitle = trimmed
    report("session-title", { title: trimmed })
  }

  // The session id lich resumes from. It is on the manager rather than in the
  // environment: omp exports nothing about the running session to its own
  // process env, so `ctx` is the only source.
  const reportStart = safely((_event, ctx) => {
    const id = sessionIdOf(ctx)
    if (id !== undefined) report("session-start", { provider_session_id: id, provider: "omp" })
  })
  pi.on("session_start", reportStart)
  // A `/resume` moves the session onto another conversation with no second
  // `session_start`: omp emits `session_switch` instead, its manager already
  // on the new id (measured on 18.8.9). Reported like a start, so lich holds
  // the conversation the card runs now.
  pi.on("session_switch", reportStart)

  // The user has sent something: the turn starts here in an interactive
  // session, which is the only kind lich spawns.
  pi.on(
    "input",
    safely((_event, ctx) => report("hook", { state: "busy", ...conversation(ctx) })),
  )

  // Every turn passes through here, including the ones no `input` precedes — a
  // continuation, a retry, a print-mode run. It is this contract's equivalent of
  // the `PostToolUse → busy` the script harnesses register: the spinner comes
  // back after anything that cleared it.
  pi.on(
    "turn_start",
    safely((_event, ctx) => {
      report("hook", { state: "busy", ...conversation(ctx) })
      reportTitle(ctx)
    }),
  )

  // The tool line on the card, lich's say on a shell command or an MCP tool
  // (the bot's git access), and on a `task` call. This handler
  // is on the agent's critical path: returning `{block: true}` from it refuses
  // the call, so it returns that for a deny and nothing otherwise. One
  // handler does all three, since `safely` drops what a handler returns.
  pi.on("tool_call", async (event, ctx) => {
    try {
      if (typeof event?.toolName !== "string" || event.toolName === "") return
      report("hook", { state: "busy", tool: event.toolName, detail: detailOf(event.input), ...conversation(ctx) })
      const access = botAccessFields(event, ctx)
      const denial = access && (await botAccessDenial(access))
      if (denial) return { block: true, reason: denial }
      if (event.toolName !== "task") return
      const body = subagentBody(event, ctx)
      const reason = body && (await vetoReason(body))
      if (reason) return { block: true, reason }
    } catch {}
  })

  // After the write, not before it: `tool_result` is where the tree has already
  // changed, so the refresh lich runs sees it. The file is the result's
  // absolute path (`details.resolvedPath` on `write`, `details.path` on `edit`,
  // measured on 18.8.9), and lich's note goes back as the handler's
  // additionalContext, which the model reads.
  pi.on("tool_result", async (event) => {
    try {
      if (!WRITERS.has(event?.toolName)) return
      const note = await touchedNote(absolutePaths([event.details?.resolvedPath ?? event.details?.path]))
      if (note) return { additionalContext: note }
    } catch {}
  })

  // The turn settling, which is this contract's `done`. It fires even when the
  // turn ended in a provider error, so the spinner always comes off.
  //
  // Nothing reports `idle`: the event that would say "the CLI has left" is the
  // process exiting with this module inside it. `session_shutdown` fires there,
  // but a report fired and not awaited during shutdown is a report that may not
  // leave — so an omp card holds its last indicator until lich respawns its
  // terminal, like a Codex or an opencode one.
  pi.on(
    "session_stop",
    safely((_event, ctx) => {
      report("hook", { state: "done", ...conversation(ctx) })
      reportTitle(ctx)
    }),
  )
}
