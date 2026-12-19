// Reports an opencode session to lich. Contracts: ../docs/, canonical in
// https://github.com/lichdotdev/lich/tree/main/docs/hooks
//
// opencode loads a module rather than running a script, so this one file plays
// the part the hooks/*.sh scripts play on the other harnesses. Same transport,
// same payloads, same rule: outside lich it is a no-op, and it never fails the
// user's turn. It blocks in three places, because there the answer is what the
// model reads: a `task` call waiting on lich's veto (vetoReason), a shell
// command or an MCP tool waiting on the bot's git access (botAccessDenial), and
// a write waiting on lich's edit note (touchedNote), all below.

import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Fire and forget. No report is awaited but three: opencode awaits its hooks, so a
// slow or dead listener would sit in front of the agent's next step. The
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
// most. Every way of not getting a deny (no lich, an error, a timeout, a status
// other than 200, a body that is not a decision) resolves to undefined, which
// lets the call run. A deny resolves to lich's reason, untouched.
const VETO_WAIT_MS = 10000

async function vetoReason(body) {
  const port = process.env.LICH_PORT
  const token = process.env.LICH_TOKEN
  const session = process.env.LICH_SESSION_ID
  if (!port || !token || !session) return undefined
  try {
    const res = await fetch(`http://127.0.0.1:${port}/subagent?token=${token}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-lich-plugin": PLUGIN_VERSION },
      body: JSON.stringify({ session_id: session, ...body }),
      signal: AbortSignal.timeout(VETO_WAIT_MS),
    })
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

function inLich() {
  return Boolean(process.env.LICH_PORT && process.env.LICH_TOKEN && process.env.LICH_SESSION_ID)
}

// The call as lich's /bot-access fields, or undefined for a tool lich does not
// judge. opencode names an MCP tool `<server>_<tool>` and gives no other sign of
// one (measured on 1.19.4), so every tool with an underscore in its name but
// `apply_patch` is asked about: an extra ask costs lich an allow, a missed MCP
// merge tool costs the lock.
function botAccessFields(input, args, directory) {
  const tool = input.tool
  const base = { provider_session_id: text(input.sessionID), tool, cwd: text(directory) || process.cwd() }
  if (tool === "bash") return text(args?.command).trim() ? { ...base, command: text(args.command) } : undefined
  if (tool.includes("_") && tool !== "apply_patch") return { ...base, mcp_tool: tool }
  return undefined
}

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

// The tools that write, and where each names its files: `apply_patch` in its
// metadata, `write` and `edit` in their arguments (measured on 1.19.4, the
// first with GPT models, the other two with DeepSeek). `bash` names none and
// is only the refresh. `file.edited` is not reported: it fires before the
// same write's `tool.execute.after`, so the one edit would go twice.
const WRITERS = new Set(["write", "edit", "apply_patch", "bash"])

function writtenPaths(input, output) {
  if (input.tool === "apply_patch") {
    const files = output?.metadata?.files
    return absolutePaths(Array.isArray(files) ? files.map((f) => f?.filePath) : [])
  }
  return absolutePaths([input.args?.filePath])
}

// The `task` call as lich's /subagent body, or undefined when lich would refuse
// it for want of a prompt, which leaves it native without asking. Field names
// are the contract's table (Event → veto mapping), measured on 1.19.4 there.
function subagentBody(input, args, nested) {
  const prompt = text(args?.prompt)
  if (prompt.trim() === "") return undefined
  return {
    provider_session_id: text(input.sessionID),
    nested,
    call: "spawn",
    tool: input.tool,
    tool_use_id: text(input.callID),
    tasks: [{ title: text(args?.description), prompt, type: text(args?.subagent_type) }],
    model: "",
    sealed: false,
    isolation: "",
    background: false,
  }
}

// The conversation a state report comes from, so lich can drop one from an
// agent CLI nested in the session (docs/session-state.md, Nested agent CLIs).
// An id opencode did not give is left out rather than sent empty.
function conversation(sessionID) {
  return typeof sessionID === "string" && sessionID !== "" ? { provider_session_id: sessionID } : {}
}

// The name a card shows under a session's label, and the words for what it acts
// on. opencode's args are per-tool; these are the keys that identify a call.
function detailOf(args) {
  if (!args || typeof args !== "object") return undefined
  for (const key of ["filePath", "command", "pattern", "query", "url", "path"]) {
    const value = args[key]
    if (typeof value === "string" && value !== "") return value
  }
  return undefined
}

// What an opencode prompt is blocking on. Read by field, the way detailOf
// above reads a tool call: the four `.asked` events spell it four ways
// (`permission`, the v2 `action`, and a question's own short `header` with its
// full text behind it), and a field rule covers the next one too. A type that
// carries none of them still reports `waiting` with no reason, which is the
// documented degrade rather than a bug.
function reasonOf(properties) {
  const first = properties?.questions?.[0]
  const reason = properties?.permission ?? properties?.action ?? first?.header ?? first?.question
  return typeof reason === "string" && reason.trim() !== "" ? reason : undefined
}

// The lich command every tool below shells out to. lich exports it into each
// PTY it spawns, and the contract says to call *that* one rather than whatever
// `lich` resolves to on PATH: a machine running an installed lich beside a
// `task dev` build has two, and only this one belongs to the session.
function lichBin() {
  return process.env.LICH_BIN || "lich"
}

// How long a tool that waits on another session may block. It mirrors the cap
// lich's own MCP server applies (docs/cli.md, mcpMaxWait): the ticket is what
// makes a short wait cheap, so a wait that ends unanswered costs one more tool
// call rather than a call that hangs.
const MAX_WAIT_SECONDS = 90

function waitSeconds(asked) {
  const seconds = Number(asked)
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_WAIT_SECONDS) {
    return MAX_WAIT_SECONDS
  }
  return Math.floor(seconds)
}

// What a send or wait exits with when it ran as it should: answered, still
// pending under a ticket, or over with no answer coming.
const ERRAND_OUTCOMES = [0, 2, 3]

// flag builds one optional argument pair, dropping it when the value is empty —
// an empty --project would narrow to a project named "".
function flag(name, value) {
  return typeof value === "string" && value !== "" ? [name, value] : []
}

// controlWords is what follows `lich control <session> <action>`: the value,
// then a slash command's arguments. Both are positional, so arguments without a
// value keep the value's place with an empty one instead of taking it.
function controlWords(value, commandArgs) {
  const word = typeof value === "string" ? value : ""
  if (typeof commandArgs === "string" && commandArgs !== "") return [word, commandArgs]
  return word !== "" ? [word] : []
}

// runner turns a tool call into a `lich` invocation.
//
// Shelling out rather than posting to the endpoint directly is deliberate. lich
// documents one contract (docs/cli.md) and already implements it twice — the
// command line and the MCP server, both in Go. A third implementation here, in
// another repository, is one an argument change would leave behind silently.
// This way what lives here is the argv, and every refusal, every wording and
// every rule about worktrees and force stays where it is written.
//
// The command's own stderr is the answer on failure: those messages are written
// to be read by an agent — they name what was refused and what to do about it.
//
// `outcomes` lists the exit codes that are a result rather than a failure. A
// send or wait exits 2 when the wait ran out and hands back a ticket, and 3 when
// the errand ended with no answer coming (docs/cli.md in lich); both explain
// themselves on stdout and write nothing on stderr.
function runner($) {
  return async (args, outcomes = [0]) => {
    const result = await $`${lichBin()} ${args}`.nothrow().quiet()
    const stdout = result.stdout?.toString().trim() ?? ""
    if (!outcomes.includes(result.exitCode)) {
      return result.stderr?.toString().trim() || stdout || `lich exited ${result.exitCode}`
    }
    return stdout
  }
}

// lichTools is the other half of this plugin: the reports above tell lich what a
// session is doing, and these let that session act on the ones beside it.
//
// A lich that hands opencode its MCP server at spawn puts it in
// $OPENCODE_CONFIG_CONTENT, and every operation is there under the `lich`
// server, so nothing is defined here: each would be listed twice. A lich from
// before that registers nothing, and its sessions get the tools below instead.
//
// Two more guards, both about not breaking what already works:
//
//   - Nothing is registered outside lich. The module is a no-op there by
//     design, and tools that could only answer "no lich is running" would be
//     that many tools in every unrelated opencode session's prompt.
//   - The helper is imported at run time, inside a try. It resolves from
//     opencode's own plugin dependencies, and a plugin dropped somewhere they
//     do not reach would otherwise fail at import — taking the reports, which
//     need nothing, down with the tools.
// helper is the injection seam the suite uses: opencode's package resolves from
// its own plugin dependencies, which a checkout of this repository does not
// have, and the argv these tools build is worth testing without it. It is
// reached through LichPlugin's own second argument rather than exported,
// because opencode loads *every* export of a plugin module as a plugin: a
// second export would be called with a plugin input and its return value read
// for hook keys, which took the server down when it was null.
// lichServerRegistered reports whether lich put its MCP server in opencode's
// inline config at spawn. A value that is not JSON registers nothing.
function lichServerRegistered() {
  try {
    return Boolean(JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? "{}")?.mcp?.lich)
  } catch {
    return false
  }
}

async function lichTools($, helper) {
  if (!$ || !process.env.LICH_PORT || !process.env.LICH_TOKEN || !process.env.LICH_SESSION_ID) {
    return null
  }
  if (lichServerRegistered()) return null
  let tool = helper
  if (!tool) {
    try {
      ;({ tool } = await import("@opencode-ai/plugin"))
    } catch {
      return null
    }
  }
  if (typeof tool !== "function" || !tool.schema) return null

  const s = tool.schema
  const run = runner($)
  const session = s.string().describe("The session, by the label on its card or the name it answers to.")
  const project = s.string().optional().describe("Project to narrow to, when the same label exists in more than one.")
  // The newer tools word their project the way lich's MCP server does today:
  // either a name or a directory path resolves it.
  const projectByPath = s
    .string()
    .optional()
    .describe("Project to narrow to, by name or by directory path, when the same label exists in more than one.")
  const folderProject = s
    .string()
    .optional()
    .describe("Project the folder is in, by name or by directory path. Defaults to your own.")

  return {
    list_sessions: tool({
      description:
        "The lich sessions you can give work to right now, as JSON. Each carries the label on " +
        "its card and the name it answers to; either addresses it.",
      args: {},
      execute: () => run(["sessions", "--json"]),
    }),

    send_to_session: tool({
      description:
        "Give a task to another lich session and wait for its agent to answer. The answer comes " +
        "back as that agent wrote it. If the wait runs out the task is still delivered and you " +
        "get a ticket to pick the answer up with — carry on and it arrives at your own prompt.",
      args: {
        session,
        prompt: s.string().describe("What to ask that session's agent to do."),
        project,
        timeout_seconds: s.number().optional().describe("Seconds to wait. Capped at 90."),
        private: s
          .boolean()
          .optional()
          .describe(
            "Set this when you are a sub-agent running inside a session rather than the " +
              "session's own agent. The answer is then yours alone: no note announces it at " +
              "the session's prompt, and only wait_for_answer with this ticket returns it.",
          ),
      },
      execute: (args) =>
        run([
          "send",
          ...(args.private === true ? ["--private"] : []),
          ...flag("--project", args.project),
          "--timeout",
          String(waitSeconds(args.timeout_seconds)),
          args.session,
          args.prompt,
        ], ERRAND_OUTCOMES),
    }),

    wait_for_answer: tool({
      description: "Wait again on a ticket an earlier send handed back.",
      args: {
        ticket: s.string().describe("The ticket from a previous send."),
        timeout_seconds: s.number().optional().describe("Seconds to wait. Capped at 90."),
      },
      execute: (args) =>
        run(["wait", "--timeout", String(waitSeconds(args.timeout_seconds)), args.ticket], ERRAND_OUTCOMES),
    }),

    reply_to_session: tool({
      description:
        "Answer a task another session sent you. A relayed task names the ticket to use, and " +
        "that ticket is the only way back: whoever asked is blocked on it and reading nothing " +
        "else. Do not answer by messaging a peer session instead.",
      args: {
        ticket: s.string().describe("The ticket named in the task you were given."),
        answer: s.string().describe("Your answer, in full."),
      },
      execute: (args) => run(["reply", args.ticket, args.answer]),
    }),

    open_session: tool({
      description:
        "Open a new lich session and start it, so it can be given work with send_to_session. " +
        "Optionally creates a git worktree first and roots the new session in it, which is how " +
        "you give a task its own checkout instead of sharing yours. A branch that is already " +
        "checked out is opened rather than created again.",
      args: {
        project: s.string().optional().describe("Project to open it in. Defaults to your own."),
        kind: s
          .string()
          .optional()
          .describe("What it runs: claude, codex, opencode, omp, crush or shell. Defaults to yours."),
        worktree: s.string().optional().describe("Branch name for the worktree to root it in."),
        base: s.string().optional().describe("Branch the new worktree starts from."),
      },
      execute: (args) =>
        run([
          "open",
          ...flag("--project", args.project),
          ...flag("--kind", args.kind),
          ...flag("--worktree", args.worktree),
          ...flag("--base", args.base),
        ]),
    }),

    close_session: tool({
      description:
        "Close a lich session. Closing the last session in a git worktree decides what happens " +
        "to that checkout, so it needs the worktree argument: keep it on disk (the session is " +
        "parked, and opening that branch again resumes its conversation) or remove it. A " +
        "checkout with uncommitted work is only removed with force, because what that discards " +
        "is in no commit and on no remote — ask the user first. You cannot close your own session.",
      args: {
        session,
        project,
        worktree: s
          .string()
          .optional()
          .describe('Required for a worktree\'s last session: "keep" or "remove".'),
        force: s.boolean().optional().describe("Remove a checkout that still has uncommitted work."),
      },
      execute: (args) =>
        run([
          "close",
          ...flag("--project", args.project),
          ...flag("--worktree", args.worktree),
          ...(args.force === true ? ["--force"] : []),
          args.session,
        ]),
    }),

    rename_session: tool({
      description:
        "Rename a lich session: the name on its card, which is also the name it is addressed " +
        "by. Omit the session to rename your own — the way a card comes to say what the work in " +
        "it is rather than the number it was born with. A name another session in that project " +
        "already holds is refused, because two sessions under one name is the one thing " +
        "send_to_session cannot resolve. The name becomes the user's: the provider's own " +
        "auto-title never overwrites it again.",
      args: {
        label: s.string().describe("The new name for the card."),
        session: s
          .string()
          .optional()
          .describe(
            "Session to rename, by the label on its card or the name it answers to. " +
              "Omit to rename the session you are running in.",
          ),
        project,
      },
      execute: (args) =>
        run([
          "rename",
          ...flag("--project", args.project),
          // The target is positional and optional, so it is dropped rather than
          // sent empty: `lich rename "" x` would look for a session named "",
          // where one argument is the label for the caller's own session.
          ...(typeof args.session === "string" && args.session !== "" ? [args.session] : []),
          args.label,
        ]),
    }),

    control_session: tool({
      description:
        "Drive another running Claude Code session in lich: type a prompt into it, stop the " +
        "turn it is running, set the model or reasoning effort its next requests use, or run one " +
        "of its slash commands, such as compact or clear. It waits up to 10 seconds (60 for a " +
        "slash command) for the session to confirm. A result saying delivered, with an id, is " +
        "not a failure: the command still goes through. One the session never took fails, and " +
        "nothing ran. Claude Code sessions only, and never your own. model and effort change " +
        "that session only; the slash commands /model and /effort are refused because Claude " +
        "Code would save them as the user's default for every new session.",
      args: {
        session: s.string().describe("The session to drive, by the label on its card or the name it answers to."),
        action: s.string().describe("One of prompt, abort, model, effort, command."),
        value: s
          .string()
          .optional()
          .describe(
            "prompt: the text (required). model: the model name, or omit to go back to the " +
              "session's own. effort: low, medium, high, xhigh or max, or omit likewise. " +
              "command: the slash command's name, with or without the slash (required). " +
              "abort: omit.",
          ),
        args: s.string().optional().describe("command only: what follows the command's name, as typed."),
        project: projectByPath,
      },
      execute: (args) =>
        run([
          "control",
          ...flag("--project", args.project),
          args.session,
          args.action,
          ...controlWords(args.value, args.args),
        ], ERRAND_OUTCOMES),
    }),

    ask_session: tool({
      description:
        "Ask another running Claude Code session in lich a side question and get its " +
        "answer, without interrupting it: it answers from its own conversation while its turn " +
        "goes on, and neither the question nor the answer enters that conversation. It sees " +
        "the conversation as of its last finished reply, not the step it is taking right now, " +
        "and cannot use tools to find out more. Waits up to 90 seconds; ask for a brief " +
        "answer. Claude Code sessions only, and never your own.",
      args: {
        session: s.string().describe("The session to ask, by the label on its card or the name it answers to."),
        question: s.string().describe("The question."),
        project: projectByPath,
      },
      execute: (args) => run(["ask", ...flag("--project", args.project), args.session, args.question]),
    }),

    list_worktrees: tool({
      description:
        "A project's git worktrees as JSON: what each is called, whether it has uncommitted " +
        "work, and which sessions are open in it. Read it before opening a session on a branch " +
        "and before closing one — the last session in a checkout decides that checkout's fate.",
      args: { project: s.string().optional().describe("Project to list. Defaults to your own.") },
      execute: (args) => run(["worktrees", "--json", ...flag("--project", args.project)]),
    }),

    list_folders: tool({
      description:
        "The sidebar folders of a project: each folder's name and the sessions " +
        "filed under it, by label. A folder groups sessions by the work they are on rather " +
        "than the checkout they live in, and exists only while a session is filed under it. " +
        "Use it before filing a session, to reuse a name exactly: names are matched as " +
        'written, so "apps" beside "Apps" is a second folder.',
      args: { project: s.string().optional().describe("Project to list, by name or by directory path. Defaults to your own.") },
      execute: (args) => run(["folders", "--json", ...flag("--project", args.project)]),
    }),

    file_session: tool({
      description:
        'Move a lich session into a sidebar folder, the window\'s "Move to ' +
        'folder". Omit the session to file your own. A session is in at most one folder, ' +
        "so filing it moves it; a folder no session carries yet starts existing with this " +
        "one in it, and an empty folder takes the session out of the one it is in.",
      args: {
        folder: s
          .string()
          .describe(
            "Folder to file the session under, exactly as list_folders names it, or a new " +
              "name. An empty string takes the session out of its folder.",
          ),
        session: s
          .string()
          .optional()
          .describe(
            "Session to file, by the label on its card or the name it answers to. Omit to " +
              "file the session you are running in.",
          ),
        project: projectByPath,
      },
      // The folder is sent even when empty: "" is what takes the session out.
      // The target is dropped when empty, as rename_session's is.
      execute: (args) =>
        run([
          "file",
          ...flag("--project", args.project),
          ...(typeof args.session === "string" && args.session !== "" ? [args.session] : []),
          args.folder,
        ]),
    }),

    rename_folder: tool({
      description:
        "Rename a sidebar folder across every session filed under it (the " +
        'window\'s "Rename folder"), or, with an empty new name, take it apart: its ' +
        "sessions go back among their checkout's cards. Renaming onto a name the project " +
        "already has merges the two folders. Returns every session that moved.",
      args: {
        folder: s.string().describe("The folder to rename, exactly as list_folders names it."),
        to: s.string().describe("Its new name. An empty string takes the folder apart."),
        project: folderProject,
      },
      execute: (args) => run(["rename-folder", ...flag("--project", args.project), args.folder, args.to]),
    }),

    color_folder: tool({
      description:
        "Paint every session filed under a sidebar folder with one color, the " +
        'window\'s folder "Color", or with an empty color hand them back to the theme. ' +
        "A folder has no color of its own: it shows the one its cards share, so a card " +
        "filed later keeps its own. Returns every session painted.",
      args: {
        folder: s.string().describe("The folder to paint, exactly as list_folders names it."),
        color: s
          .string()
          .describe("One of red, orange, amber, green, teal, blue, violet, pink. An empty string clears it."),
        project: folderProject,
      },
      execute: (args) => run(["color-folder", ...flag("--project", args.project), args.folder, args.color]),
    }),
  }
}

// The 1.x plugin, and the only named export: opencode 1.x calls every named
// export of a plugin module with a plugin input and reads hook keys off what
// comes back. helper is the suite's seam for the tool package; opencode passes
// one argument, so the second is invisible to it.
export const LichPlugin = async ({ $, directory } = {}, helper) => {
  // A sub-session (the `task` tool) reports its own status and would answer for
  // the card: its `idle` is a sub-agent finishing, not the turn ending. They are
  // known by the parentID their session events carry.
  const subSessions = new Set()
  // The title opencode gives a session at creation is a placeholder built from
  // the timestamp. Holding it is what tells a real title apart from it later,
  // without matching on its wording.
  const bornTitles = new Map()

  const tools = await lichTools($, helper)

  const track = (properties) => {
    const info = properties?.info
    if (!info?.id) return
    if (info.parentID) {
      subSessions.add(info.id)
      return
    }
    if (!bornTitles.has(info.id)) bornTitles.set(info.id, info.title ?? "")
  }

  return {
    event: async ({ event }) => {
      const properties = event?.properties ?? event?.data ?? {}

      switch (event?.type) {
        case "session.created": {
          track(properties)
          const id = properties.info?.id ?? properties.sessionID
          if (id && !subSessions.has(id)) {
            report("session-start", { provider_session_id: id, provider: "opencode" })
          }
          return
        }
        case "session.updated": {
          track(properties)
          const info = properties.info
          if (!info?.id || subSessions.has(info.id)) return
          const title = typeof info.title === "string" ? info.title.trim() : ""
          if (title && title !== bornTitles.get(info.id)) report("session-title", { title })
          return
        }
        case "session.status": {
          if (subSessions.has(properties.sessionID)) return
          // opencode's `idle` is the turn ending, which is lich's `done`.
          // lich's own `idle` means the CLI has left, which nothing here can
          // report — the plugin dies with the server that would say it.
          const type = properties.status?.type
          if (type === "idle") report("hook", { state: "done", ...conversation(properties.sessionID) })
          else if (type === "busy" || type === "retry") {
            report("hook", { state: "busy", ...conversation(properties.sessionID) })
          }
          return
        }
        default:
          // Anything opencode *asked* the user is "your turn": a permission and
          // a question today, each in two spellings (`permission.asked`,
          // `question.asked`, and their `.v2.` variants). Matched by suffix
          // rather than by name because opencode's event catalogue is not
          // exhaustive — its server emits types its own schema does not list —
          // and a prompt whose name is not here would leave the card silent,
          // which is the failure this line exists for. A surplus bell costs the
          // next status report, which follows a reply within ~100ms; a missing
          // one costs the user the session.
          if (event?.type?.endsWith(".asked") && !subSessions.has(properties.sessionID)) {
            report("hook", { state: "waiting", reason: reasonOf(properties), ...conversation(properties.sessionID) })
          }
      }
    },

    // The tool line on the card, lich's say on a shell command or an MCP tool
    // (the bot's git access), and on a `task` call. A sub-session's `task` is
    // still
    // asked about, as nested, and lich leaves it native. A deny is thrown: that
    // is how opencode refuses a call, and the model reads the message.
    "tool.execute.before": async (input, output) => {
      if (!input?.tool) return
      const nested = subSessions.has(input.sessionID)
      if (!nested) {
        report("hook", {
          state: "busy",
          tool: input.tool,
          detail: detailOf(output?.args),
          ...conversation(input.sessionID),
        })
      }
      const access = botAccessFields(input, output?.args, directory)
      const denial = access && inLich() && (await botAccessDenial(access))
      if (denial) throw new Error(denial)
      if (input.tool !== "task") return
      const body = subagentBody(input, output?.args, nested)
      const reason = body && (await vetoReason(body))
      if (reason) throw new Error(reason)
    },

    // A write's files go to lich, and its note, when lich has one, is appended
    // to the tool's output, which is what the model reads. A sub-session's
    // write is the card's too: it edits the same checkout.
    "tool.execute.after": async (input, output) => {
      if (!WRITERS.has(input?.tool)) return
      const note = await touchedNote(writtenPaths(input, output))
      if (note && typeof output?.output === "string") output.output += `\n\n${note}`
    },

    // Absent outside lich, and absent when the helper cannot be imported: the
    // reports above must work in both cases (see lichTools).
    ...(tools ? { tool: tools } : {}),
  }
}

// opencode 2 moved every report to new names and loads a plugin through a
// different door: the default export's `setup(ctx)`, with events read off
// `ctx.event.subscribe` and tool calls off `ctx.tool.hook` (measured on 2.2.5).
// 1.x (1.18.23 and 1.19.4) reads the same default export's `server()` and runs
// LichPlugin once through it; it also calls `setup()`, with a context missing
// both of those, which is how the 2.x half tells it is not running under 2.x.
//
// A sub-session (the `subagent` tool) carries no parent on its events, only on
// its own record, so each session is looked up once and remembered.
const MUTATING_TOOLS = new Set(["write", "edit", "patch"])
// How a 2.x run ends: the three words its binary spells beside `started`.
const RUN_ENDED = new Set(["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"])

function opencode2Session(ctx) {
  const known = new Map()
  const started = new Set()
  const isSub = async (id) => {
    if (!known.has(id)) {
      let parentID
      try {
        parentID = (await ctx.session.get({ sessionID: id }))?.parentID
      } catch {}
      known.set(id, typeof parentID === "string" && parentID !== "")
    }
    return known.get(id)
  }
  const fromRoot = (id, fn) => {
    if (typeof id !== "string" || id === "") return
    isSub(id).then((sub) => sub || fn()).catch(() => {})
  }
  const onEvent = (event) => {
    const data = event?.data ?? {}
    const id = data.sessionID
    const type = typeof event?.type === "string" ? event.type : ""
    if (type === "session.execution.started") {
      fromRoot(id, () => {
        if (!started.has(id)) {
          started.add(id)
          report("session-start", { provider_session_id: id, provider: "opencode" })
        }
        report("hook", { state: "busy", ...conversation(id) })
      })
    } else if (RUN_ENDED.has(type)) {
      fromRoot(id, () => report("hook", { state: "done", ...conversation(id) }))
    } else if (type === "session.renamed") {
      const title = typeof data.title === "string" ? data.title.trim() : ""
      if (title) fromRoot(id, () => report("session-title", { title }))
    } else if (type.endsWith(".asked")) {
      fromRoot(id, () => report("hook", { state: "waiting", reason: reasonOf(data), ...conversation(id) }))
    }
  }
  return { onEvent, fromRoot }
}

async function setup(ctx) {
  if (typeof ctx?.event?.subscribe !== "function" || typeof ctx?.session?.get !== "function") return
  if (!process.env.LICH_PORT || !process.env.LICH_TOKEN || !process.env.LICH_SESSION_ID) return
  const session = opencode2Session(ctx)
  try {
    await ctx.tool?.hook?.("execute.before", (call) => {
      session.fromRoot(call?.sessionID, () =>
        report("hook", { state: "busy", tool: call.tool, detail: detailOf(call.input), ...conversation(call.sessionID) }),
      )
    })
    await ctx.tool?.hook?.("execute.after", (call) => {
      if (MUTATING_TOOLS.has(call?.tool) && call?.status === "completed") {
        session.fromRoot(call.sessionID, () => report("session-touched", {}))
      }
    })
  } catch {}
  const controller = new AbortController()
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) session.onEvent(event)
    } catch {}
  })()
  return () => controller.abort()
}

export default { id: "lich", setup, server: (input) => LichPlugin(input) }
