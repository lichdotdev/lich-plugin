// Pins this plugin's hook scripts to lich's contract fixtures.
//
// Every case here drives a real script as a subprocess — the command line taken
// from the hook registration a harness actually reads — against a stub HTTP
// server, and asserts the body it POSTs. The fixtures, the assertions and the
// stub live in contract.mjs, shared with the opencode client's suite.
//
// Run: node --test tests/

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, symlinkSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  CASES,
  LICH_SESSION_ID,
  PROVIDERS,
  PENDING_UPSTREAM,
  ROOT,
  REJECT_RULES,
  STATES,
  TOKEN,
  assertContractHonoured,
  assertReportHonoured,
  lichEnv,
  rejected,
  settleStubs,
  startStub,
  withStub,
} from './contract.mjs'

/** The ambient environment minus anything lich would inject. */
const BASE_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith('LICH_')),
)

/**
 * Runs a hook exactly as its registration spells it: the command string from
 * the harness's own hook file, through a shell.
 *
 * `pluginRoot` is what the harness gives the command to find the scripts with.
 * Claude Code, Codex and Crush get $CLAUDE_PLUGIN_ROOT. Antigravity expands no
 * such variable — it runs the command with the working directory set to the
 * folder holding hooks.json — so it is run here with the variable unset, which
 * is the regression test for a registration that reaches for it anyway: the
 * command resolves to /hooks/<script> and exits 127.
 *
 * `tmpdir` is a scratch directory of the run's own, because a hook keeps state
 * there: report-title.sh latches under $TMPDIR so it stops scanning once it has
 * reported. A fresh one per call is what keeps these tests independent of each
 * other and out of the developer's /tmp — the latch is keyed by session id, and
 * every test here uses the same one. A test that means to exercise what carries
 * across calls passes the same directory to both.
 */
function runHook(command, { env = {}, stdin = '', pluginRoot = true, tmpdir = null } = {}) {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', command], {
      cwd: ROOT,
      env: {
        ...BASE_ENV,
        TMPDIR: tmpdir ?? mkdtempSync(path.join(TMP, 'run-')),
        ...(pluginRoot ? { CLAUDE_PLUGIN_ROOT: SPACED_ROOT } : {}),
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => {
      stdout += c
    })
    child.stderr.on('data', (c) => {
      stderr += c
    })
    child.stdin.on('error', () => {}) // a script that reads no stdin is fine
    child.stdin.end(stdin)
    child.on('close', (code) =>
      settleStubs().then(() => resolve({ code, stdout, stderr })),
    )
  })
}

// A report script never speaks on stdout: on Codex the session-state hook rides
// PermissionRequest, where output and a non-zero exit are an answer to the
// request rather than an observation.
//
// Antigravity is the harness that needs one anyway — it reads a JSON object off
// stdout and acts on it, and a PreToolUse handler that says nothing leaves the
// tool call without the `decision` its contract makes required. So the verdict
// is appended by the registration, not printed by the shared script, and what
// arrives on stdout is exactly that verdict and nothing the script added. The
// subagent veto is the one script that speaks, its stdout being the veto: on
// Antigravity's PreToolUse it prints the verdict (ANTIGRAVITY_VETO_CHAIN).
function assertHookSucceeded(result, stdout = '') {
  assert.equal(result.code, 0, `exited ${result.code}: ${result.stderr}`)
  assert.equal(result.stdout, stdout, `stdout was ${JSON.stringify(result.stdout)}`)
}

// A script's token rides a header and stays out of the URL: the URL is an
// argument of curl, and a process's arguments are readable by every user on the
// machine. The in-process clients keep `?token=`, which no process is handed.
function assertHookHonoured(endpoint, request) {
  assert.equal(request.url, endpoint, `posted to ${request.url}, expected ${endpoint} with no token in it`)
  assert.equal(request.headers.authorization, `Bearer ${TOKEN}`)
  return assertReportHonoured(endpoint, request)
}

// ------------------------------------------------------------ registrations --

const TMP = mkdtempSync(path.join(tmpdir(), 'lich-plugin-test-'))

// The plugin root a harness hands the hooks, with a space in it: on macOS it
// sits under ~/Library/Application Support, and an unquoted expansion splits
// there and every hook runs a path that does not exist (issue #90).
const SPACED_ROOT = path.join(TMP, 'Application Support')
symlinkSync(ROOT, SPACED_ROOT)

const HOOK_FILES = [
  { provider: 'claude', file: 'hooks/hooks.json' },
  { provider: 'codex', file: 'hooks/codex-hooks.json' },
  { provider: 'crush', file: 'hooks/crush-hooks.json' },
  // Antigravity fixes both the name and the place: a plugin's hooks are read
  // from `hooks.json` beside its `plugin.json`, so this one alone sits at the
  // plugin root rather than in hooks/ (docs/providers.md).
  { provider: 'antigravity', file: 'hooks.json', pluginRoot: false },
]

// Crush has no plugin root to expand, so its registration ships the clone's
// path as a placeholder the user replaces. Here it becomes this checkout, under
// the same spaced path the other harnesses get.
const PLUGIN_ROOT_PLACEHOLDER = '<lich-plugin>'

const SCRIPTS = {
  'report-state.sh': '/hook',
  'report-tool.sh': '/hook',
  'report-session-start.sh': '/session-start',
  'report-title.sh': '/session-title',
  'report-touched.sh': '/session-touched',
}

/**
 * What each harness registers. Claude Code, Codex and Antigravity carry every
 * report; Crush carries the two its single `PreToolUse` event can honour,
 * besides the subagent veto, which is no report (subagent.test.mjs),
 * because a `busy` nothing can end would pin a spinner to a card
 * (docs/providers.md).
 */
const REGISTERED_SCRIPTS = {
  claude: Object.keys(SCRIPTS),
  codex: Object.keys(SCRIPTS),
  crush: ['report-session-start.sh', 'report-touched.sh'],
  antigravity: Object.keys(SCRIPTS),
}

/**
 * A registration group is either Claude Code's shape (a matcher wrapping a
 * `hooks` array) or Crush's (the hook itself, matcher included). Antigravity
 * uses both, one per event: `PreToolUse`/`PostToolUse` are grouped behind a
 * matcher, `PreInvocation`/`Stop` are flat lists of handlers.
 */
const hooksIn = (group) => (Array.isArray(group.hooks) ? group.hooks : [group])

/**
 * Every hook file maps events to handlers; only the key it hangs that map on
 * differs. Claude Code, Codex and Crush use `hooks`; an Antigravity file is
 * keyed by hook *name* instead, so several integrations can merge into one
 * file — lich's is `lich`.
 */
const eventsIn = (json) => json.hooks ?? json.lich

/**
 * Antigravity reads a JSON object off the hook's stdout and acts on it, so its
 * registration appends the verdict the event's contract asks for. Split back
 * off here, so every assertion below stays about the report the script sent.
 */
function splitVerdict(command) {
  const chained = command.match(ANTIGRAVITY_VETO_CHAIN)
  if (chained) return { report: chained[1], stdout: chained[2] }
  // The collect that hands Antigravity a held edit note prints its own verdict,
  // `{}` when lich has nothing to say, which is every answer the stub gives.
  if (/^hooks\/report-touched\.sh collect$/.test(command)) return { report: command, stdout: '{}' }
  const m = command.match(/;\s*printf\s+'(.*)'\s*$/)
  return m
    ? { report: command.slice(0, m.index), stdout: m[1] }
    : { report: command, stdout: '' }
}

/**
 * Antigravity's `PreToolUse` runs the tool report, the bot-access check and the
 * subagent veto as one command, so the tool call gets one verdict: how it would
 * merge several is not measured. All read the one payload, which the command
 * keeps in a variable. A bot-access deny is the verdict; otherwise it is the
 * subagent veto's: for a call that starts no subagent it answers the allow the
 * fallback spells, which is the stdout asserted here. Both vetoes have their
 * own suites (bot-access.test.mjs, subagent.test.mjs).
 */
const ANTIGRAVITY_VETO_CHAIN =
  /^payload=\$\(cat\); printf '%s' "\$payload" \| (hooks\/[a-z-]+\.sh); verdict=\$\(printf '%s' "\$payload" \| hooks\/bot-access\.sh antigravity\); case \$verdict in \*'"deny"'\*\) printf '%s' "\$verdict" ;; \*\) printf '%s' "\$payload" \| hooks\/veto-subagent\.sh antigravity \|\| printf '(.*)' ;; esac$/

/** The two vetoes are no reports: their own suites run their registrations. */
const VETO_SCRIPTS = ['veto-subagent.sh', 'bot-access.sh']


function registrations() {
  const out = []
  for (const { provider, file, pluginRoot = true } of HOOK_FILES) {
    const json = JSON.parse(readFileSync(path.join(ROOT, file), 'utf8'))
    const events = eventsIn(json)
    assert.ok(events, `${file} hangs its events on no key this suite knows`)
    for (const [event, groups] of Object.entries(events)) {
      for (const group of groups) {
        for (const hook of hooksIn(group)) {
          if (VETO_SCRIPTS.some((v) => hook.command.includes(v)) && !ANTIGRAVITY_VETO_CHAIN.test(hook.command)) continue
          const script = Object.keys(SCRIPTS).find((s) => hook.command.includes(s))
          assert.ok(script, `unknown script in ${file}: ${hook.command}`)
          const command = hook.command.split(PLUGIN_ROOT_PLACEHOLDER).join(SPACED_ROOT)
          const { report, stdout } = splitVerdict(hook.command)
          out.push({
            provider,
            file,
            event,
            matcher: group.matcher,
            command,
            pluginRoot,
            stdout,
            report,
            script,
            endpoint: SCRIPTS[script],
            argument: report.trim().split(/\s+/).slice(1).join(' '),
          })
        }
      }
    }
  }
  return out
}

const REGISTRATIONS = registrations()

// ------------------------------------------------------------- transcripts --

/** Claude Code keeps its generated title in the transcript as an ai-title line. */
function claudeTranscript(title, name = 'claude.jsonl') {
  const file = path.join(TMP, name)
  const lines = [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }),
    ...(title === null ? [] : [JSON.stringify({ type: 'ai-title', aiTitle: title })]),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'ok' } }),
  ]
  writeFileSync(file, lines.join('\n') + '\n')
  return file
}

/** Codex generates no title: its rollout carries the first user message. */
function codexTranscript(message, name = 'codex.jsonl') {
  const file = path.join(TMP, name)
  const lines = [
    JSON.stringify({ timestamp: '2026-08-10T12:00:00.000Z', type: 'session_meta', payload: {} }),
    ...(message === null
      ? []
      : [
          JSON.stringify({
            timestamp: '2026-08-10T12:00:01.000Z',
            type: 'event_msg',
            payload: { type: 'user_message', message, kind: 'plain' },
          }),
        ]),
  ]
  writeFileSync(file, lines.join('\n') + '\n')
  return file
}

/**
 * Codex 0.147.0 and later: a paginated rollout writes no user_message event,
 * only the message as a completed UserMessage item (measured on 0.162.1).
 */
function codexPaginatedTranscript(message, name = 'codex-paginated.jsonl') {
  const file = path.join(TMP, name)
  const lines = [
    JSON.stringify({ timestamp: '2026-10-21T12:00:00.000Z', type: 'session_meta', payload: { cli_version: '0.162.1' } }),
    ...(message === null
      ? []
      : [
          JSON.stringify({
            timestamp: '2026-10-21T12:00:01.000Z',
            type: 'event_msg',
            payload: { type: 'item_started', item: { type: 'UserMessage', content: [{ type: 'text', text: message }] } },
          }),
          JSON.stringify({
            timestamp: '2026-10-21T12:00:01.000Z',
            type: 'event_msg',
            payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: message }] } },
          }),
        ]),
  ]
  writeFileSync(file, lines.join('\n') + '\n')
  return file
}

/** Antigravity names a thread after its first USER_INPUT content. */
function antigravityTranscript(content, name = 'antigravity.jsonl') {
  const file = path.join(TMP, name)
  const lines = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-08-23T22:05:42Z',
      content: content === null ? '' : `<USER_REQUEST>\n${content}\n</USER_REQUEST>`,
    }),
  ]
  writeFileSync(file, lines.join('\n') + '\n')
  return file
}

/**
 * A PATH holding every tool the hooks use except the named one — for the
 * fallbacks a script keeps for machines where a tool is absent.
 */
function binWithout(missing) {
  const dir = path.join(TMP, `bin-without-${missing}`)
  mkdirSync(dir, { recursive: true })
  for (const tool of ['sh', 'sed', 'grep', 'cut', 'head', 'tail', 'cat', 'sleep', 'curl', 'jq']) {
    if (tool === missing) continue
    const found = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim()
    if (!found) continue
    try {
      symlinkSync(found, path.join(dir, tool))
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
    }
  }
  return dir
}

const PROVIDER_SESSION_ID = {
  claude: '9f1c7c1e-8f2a-4c3b-9d5e-2a7b6c4d1e05',
  codex: '018f9c5a-0000-7000-9a3b-1c2d3e4f5c01',
  crush: 'db3492a0-4a6b-4335-8c0b-d4cc43fc4cb0',
  opencode: 'ses_011856954ffe5NEMhsYeTuWykR',
  antigravity: 'a1604c72-3091-449e-a60b-27da041f8ca2',
}

// Crush has no transcript to point a hook at: its payload is about the tool.
const TRANSCRIPT = {
  claude: claudeTranscript('Fix the replay ring overflow'),
  codex: codexTranscript('Fix the replay ring overflow\nand its second line'),
  antigravity: antigravityTranscript('Fix the replay ring overflow\nand its second line'),
}

/**
 * The tool call a PreToolUse payload describes. Both harnesses spell the
 * envelope the same way (`tool_name` / `tool_input`), and Codex reports a shell
 * call as `Bash` with a plain-string `command` exactly as Claude Code does —
 * verified against a real `codex exec` run, not assumed. Its one own word is
 * `apply_patch` (see the details table below).
 */
const TOOL_CALL = {
  claude: { tool_name: 'Bash', tool_input: { command: 'pnpm test', description: 'run the suite' } },
  codex: { tool_name: 'Bash', tool_input: { command: 'go test ./...' } },
  crush: { tool_name: 'write', tool_input: { file_path: 'probe.txt', content: 'ok\n' } },
  antigravity: { toolCall: { name: 'run_command', args: { CommandLine: 'pnpm test' } } },
}

/** The event each harness raises a `waiting` report from. */
const WAITING_EVENT = { claude: 'Notification', codex: 'PermissionRequest' }

/**
 * The payload behind a `waiting` report, per harness. Claude Code's
 * `Notification` is the only one carrying a sentence written for a human, and
 * it fires for the plain idle nudge with the same fields; Codex's
 * `PermissionRequest` has no message at all — its required fields (measured
 * against the schema in the codex 0.149.0 binary) are the PreToolUse envelope
 * plus `model`, `permission_mode` and `turn_id`.
 */
const WAITING = {
  claude: {
    message: 'Claude needs your permission to use Bash',
    title: 'Claude Code',
    notification_type: 'permission_prompt',
  },
  codex: {
    ...TOOL_CALL.codex,
    model: 'gpt-5.1-codex',
    permission_mode: 'default',
    turn_id: 'turn_01',
  },
}

/** The reason each of those payloads must put on the card. */
const WAITING_REASON = {
  claude: WAITING.claude.message,
  codex: 'Bash: go test ./...',
}

/**
 * What the harness puts on stdin for the event this registration rides. Crush's
 * envelope is Claude Code's with two differences, both taken off a real run: it
 * names the event `event`, and it carries no transcript.
 */
function stdinFor({ provider, event }) {
  if (provider === 'crush') {
    return JSON.stringify({
      event,
      session_id: PROVIDER_SESSION_ID.crush,
      cwd: ROOT,
      ...(event === 'PreToolUse' ? TOOL_CALL.crush : {}),
    })
  }
  if (provider === 'antigravity') {
    return JSON.stringify({
      conversationId: PROVIDER_SESSION_ID.antigravity,
      transcriptPath: TRANSCRIPT.antigravity,
      workspacePaths: [ROOT],
      ...(event === 'PreToolUse' ? TOOL_CALL.antigravity : {}),
    })
  }
  return JSON.stringify({
    session_id: PROVIDER_SESSION_ID[provider],
    transcript_path: TRANSCRIPT[provider],
    cwd: ROOT,
    hook_event_name: event,
    ...(event === 'PreToolUse' ? TOOL_CALL[provider] : {}),
    ...(WAITING_EVENT[provider] === event ? WAITING[provider] : {}),
  })
}


// ----------------------------------------------------------------- the suite --

test('the vendored fixtures parse and carry exactly one body and one verdict', () => {
  for (const [endpoint, cases] of Object.entries(CASES)) {
    assert.ok(cases.length > 0, `${endpoint} has no cases`)
    const names = new Set()
    for (const c of cases) {
      assert.ok(typeof c.name === 'string' && c.name !== '', `case without a name in ${endpoint}`)
      assert.ok(!names.has(c.name), `duplicate case name "${c.name}" in ${endpoint}`)
      names.add(c.name)
      assert.equal(
        ('body' in c ? 1 : 0) + ('raw' in c ? 1 : 0),
        1,
        `case "${c.name}" must carry exactly one of body/raw`,
      )
      assert.equal(
        ('accept' in c ? 1 : 0) + ('reject' in c ? 1 : 0),
        1,
        `case "${c.name}" must carry exactly one of accept/reject`,
      )
    }
  }
  assert.deepEqual([...STATES].sort(), ['busy', 'compacting', 'done', 'idle', 'waiting'])
  assert.deepEqual(
    [...PROVIDERS].sort(),
    ['antigravity', 'claude', 'codex', 'crush', 'cursor', 'kiro', 'omp', 'opencode'],
  )
})

test('every rejected case is modelled by a client-side rule', () => {
  for (const endpoint of Object.keys(CASES)) {
    for (const c of rejected(endpoint)) {
      assert.ok(
        c.name in REJECT_RULES[endpoint],
        `${endpoint} fixture rejects "${c.name}" (${c.reject}) with no rule in REJECT_RULES — ` +
          `the contract moved upstream; model it here before trusting the suite`,
      )
    }
  }
})

test('each harness registers exactly the scripts it can honour', () => {
  for (const [provider, expected] of Object.entries(REGISTERED_SCRIPTS)) {
    const scripts = new Set(REGISTRATIONS.filter((r) => r.provider === provider).map((r) => r.script))
    assert.deepEqual([...scripts].sort(), [...expected].sort(), `${provider} registers the wrong set`)
  }
})

test("Crush's registration keeps the placeholder for the clone's path", () => {
  const raw = readFileSync(path.join(ROOT, 'hooks/crush-hooks.json'), 'utf8')
  assert.ok(
    raw.includes(PLUGIN_ROOT_PLACEHOLDER),
    'crush-hooks.json must ship the placeholder, not a path from somebody\'s machine',
  )
})

// Codex substitutes `${KEY}` and nothing else, then hands the line to a shell:
// `$SHELL -lc` on Unix, `cmd.exe /C` on Windows. A bare `$CLAUDE_PLUGIN_ROOT`
// therefore only works by accident — the Unix shell expands what Codex left
// alone, and cmd.exe does not, so every hook ran a path that does not exist.
test("Codex's registration spells the plugin root the way Codex expands it", () => {
  const raw = readFileSync(path.join(ROOT, 'hooks/codex-hooks.json'), 'utf8')
  assert.ok(
    !/\$CLAUDE_PLUGIN_ROOT/.test(raw),
    'codex-hooks.json must use ${CLAUDE_PLUGIN_ROOT}: Codex only substitutes the braced form',
  )
})

// cmd.exe cannot execute a .sh, so the Windows line hands the same script and
// the same argument to win-run.cmd, which finds a POSIX shell for it.
test("Codex's registration runs every hook through the wrapper on Windows", () => {
  const json = JSON.parse(readFileSync(path.join(ROOT, 'hooks/codex-hooks.json'), 'utf8'))
  const hooks = Object.values(json.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks))
  assert.ok(hooks.length > 0)
  for (const hook of hooks) {
    assert.ok(hook.commandWindows, `no commandWindows for ${hook.command}`)
    // The vetoes and the edit note are answers on stdout, which win-run.cmd
    // drops: win-veto.cmd keeps it.
    const answers = VETO_SCRIPTS.some((v) => hook.command.includes(v)) || hook.command.includes('report-touched.sh')
    const wrapper = answers ? 'win-veto.cmd' : 'win-run.cmd'
    assert.equal(
      hook.commandWindows,
      `"\${CLAUDE_PLUGIN_ROOT}/hooks/${wrapper}" ${hook.command}`,
      `commandWindows must wrap the command unchanged: ${hook.command}`,
    )
  }
})

// win-run.cmd and win-veto.cmd hand a script to `bash`, which runs it outside
// POSIX mode, where some lines sh parses are a syntax error (a quote inside
// `${var:-…}` within double quotes opens a string there). A script that does
// not parse dies before it answers, and the .cmd exits 0 anyway: on Codex that
// is an allow. So every script a Windows line can launch must parse as bash.
test('every script a Windows wrapper launches parses under plain bash', () => {
  const json = JSON.parse(readFileSync(path.join(ROOT, 'hooks/codex-hooks.json'), 'utf8'))
  const scripts = new Set(
    Object.values(json.hooks)
      .flatMap((groups) => groups.flatMap((g) => g.hooks))
      .flatMap((hook) => [...hook.commandWindows.matchAll(/hooks\/([a-z-]+\.sh)/g)].map((m) => m[1])),
  )
  assert.ok(scripts.has('bot-access.sh') && scripts.has('veto-subagent.sh'))
  for (const script of [...scripts, 'conversation-id.sh']) {
    const result = spawnSync('bash', ['-n', path.join(ROOT, 'hooks', script)], { encoding: 'utf8' })
    assert.equal(result.status, 0, `bash cannot parse ${script}: ${result.stderr}`)
  }
})

// Antigravity expands no plugin-root variable of any kind. It runs the command
// through `sh -c` with the working directory set to the folder holding
// hooks.json — which, for a plugin, is the plugin root — so the paths are
// relative to that and nothing else. A ${CLAUDE_PLUGIN_ROOT} borrowed from the
// Claude Code registration expands to nothing there and every hook exits 127
// on a path that starts at the filesystem root.
test("Antigravity's registration reaches for no plugin root", () => {
  const raw = readFileSync(path.join(ROOT, 'hooks.json'), 'utf8')
  assert.ok(
    !/PLUGIN_ROOT/.test(raw),
    'hooks.json must not name a plugin-root variable: Antigravity sets none',
  )
  for (const r of REGISTRATIONS.filter((r) => r.provider === 'antigravity')) {
    assert.match(
      r.report,
      /^hooks\/[a-z-]+\.sh\b/,
      `command must be relative to the plugin root: ${r.command}`,
    )
  }
})

// Antigravity reads a JSON object off the hook's stdout and acts on it, so
// silence is not the neutral answer it is everywhere else: `decision` is
// required on PreToolUse, and an unanswered tool call is a turn this plugin
// interfered with. The report scripts stay silent — Codex reads their stdout as
// an answer to a permission request — so the verdict belongs to the
// registration, and every handler carries one; on PreToolUse it is the subagent
// veto's, chained after the tool report.
const ANTIGRAVITY_VERDICT = {
  // Let the tool run: this is an observation, never a gate.
  PreToolUse: '{"decision":"allow"}',
  // Anything other than "continue" lets the loop end, and a card must be able
  // to reach `done`.
  Stop: '{"decision":""}',
  PostToolUse: '{}',
  PreInvocation: '{}',
}

test("Antigravity's registration answers every event with its verdict", () => {
  const registered = REGISTRATIONS.filter((r) => r.provider === 'antigravity')
  assert.ok(registered.length > 0)
  for (const r of registered) {
    assert.equal(
      r.stdout,
      ANTIGRAVITY_VERDICT[r.event],
      `${r.event} hook answers ${JSON.stringify(r.stdout)}`,
    )
  }
})

test('every registered state argument is an accepted state', () => {
  const sent = REGISTRATIONS.filter((r) => r.script === 'report-state.sh').map((r) => r.argument)
  assert.ok(sent.length > 0)
  for (const state of sent) assert.ok(STATES.has(state), `registration reports unknown state "${state}"`)
  // A harness that reports state at all wires up the whole vocabulary but
  // `compacting`, which no client reports (docs/session-state.md,
  // Compacting); Codex's SessionEnd never fires today, but the
  // entry is deliberate. Antigravity reports busy and done. Crush reports no
  // state at all — see docs/providers.md for all three.
  const SCRIPTED_STATES = new Set([...STATES].filter((state) => state !== 'compacting'))
  const EXPECTED_STATES = {
    claude: SCRIPTED_STATES,
    codex: SCRIPTED_STATES,
    antigravity: new Set(['busy', 'done']),
  }
  for (const [provider, scripts] of Object.entries(REGISTERED_SCRIPTS)) {
    if (!scripts.includes('report-state.sh')) continue
    const states = new Set(
      REGISTRATIONS.filter((r) => r.provider === provider && r.script === 'report-state.sh').map(
        (r) => r.argument,
      ),
    )
    assert.deepEqual(
      [...states].sort(),
      [...(EXPECTED_STATES[provider] ?? SCRIPTED_STATES)].sort(),
      `${provider} misses a state`,
    )
  }
})

// Claude Code fires StopFailure *instead of* Stop when an API error ends the
// turn (a usage limit, an overload, a failed login), so a registration with
// Stop alone leaves the card spinning, and lich never gets to read the limit
// off the transcript (lich docs/hooks/session-state.md).
test('claude ends a turn an API error stopped like any other', () => {
  const failure = REGISTRATIONS.filter(
    (r) => r.provider === 'claude' && r.event === 'StopFailure' && r.script === 'report-state.sh',
  )
  assert.deepEqual(
    failure.map((r) => [r.argument, r.matcher]),
    [['done', undefined]],
    'StopFailure reports done for every error',
  )
})

test('every registered provider argument is a registered provider', () => {
  for (const r of REGISTRATIONS.filter((r) => r.script === 'report-session-start.sh')) {
    assert.ok(
      PROVIDERS.has(r.argument) || PENDING_UPSTREAM.has(r.argument),
      `registration reports unknown provider "${r.argument}"`,
    )
    assert.equal(r.argument, r.provider, `${r.file} reports the wrong provider`)
  }
})

test('the pending set is still pending upstream', () => {
  for (const provider of PENDING_UPSTREAM) {
    assert.ok(
      !PROVIDERS.has(provider),
      `lich registers "${provider}" now — drop it from PENDING_UPSTREAM and let the ` +
        `fixtures enumerate it like every other provider`,
    )
  }
})

// 1-4: shape, endpoint, token, no deprecated alias — for every script, as each
// harness registers it.
for (const registration of REGISTRATIONS) {
  const { provider, event, script, endpoint, argument, matcher } = registration
  const label = [provider, event, script, argument, matcher && `matcher ${matcher}`]
    .filter(Boolean)
    .join(' ')

  test(`${label} posts an accepted payload`, async () => {
    await withStub(async (stub) => {
      const result = await runHook(registration.command, {
        env: lichEnv(stub.port),
        stdin: stdinFor(registration),
      })
      assertHookSucceeded(result, registration.stdout ?? '')
      // Antigravity's PreToolUse also runs the bot-access check on a shell
      // call, which asks lich; that request has its own suite (bot-access.test.mjs).
      const requests = stub.requests.filter((r) => r.url.split('?')[0] !== '/bot-access')
      assert.equal(requests.length, 1, `sent ${requests.length} requests, expected 1`)

      const { body } = assertHookHonoured(endpoint, requests[0])
      assert.equal(body.session_id, LICH_SESSION_ID)
      if (script === 'report-state.sh') {
        assert.equal(body.state, argument)
        // Only `waiting` carries a reason — lich drops it on every other state,
        // so sending one there would be noise the contract throws away.
        if (argument === 'waiting') assert.equal(body.reason, WAITING_REASON[provider])
        else assert.ok(!('reason' in body), `${argument} sent a reason: ${requests[0].raw}`)
      }
      if (script === 'report-state.sh' || script === 'report-tool.sh') {
        // Names the conversation that fired the hook, so lich can drop a report
        // from an agent CLI nested in the session.
        assert.equal(body.provider_session_id, PROVIDER_SESSION_ID[provider])
      }
      if (script === 'report-tool.sh') {
        assert.equal(body.state, 'busy')
        assert.equal(body.tool, TOOL_CALL[provider].tool_name ?? TOOL_CALL[provider].toolCall?.name)
      }
      if (script === 'report-session-start.sh') {
        assert.equal(body.provider, provider)
        assert.equal(body.provider_session_id, PROVIDER_SESSION_ID[provider])
      }
      if (script === 'report-title.sh') assert.equal(body.title, 'Fix the replay ring overflow')
    })
  })
}

test('session-start falls back to claude when the registration passes no provider', async () => {
  await withStub(async (stub) => {
    const result = await runHook(`"${ROOT}/hooks/report-session-start.sh"`, {
      env: lichEnv(stub.port),
      stdin: stdinFor({ provider: 'claude', event: 'SessionStart' }),
    })
    assertHookSucceeded(result)
    const { body } = assertHookHonoured('/session-start', stub.requests[0])
    assert.equal(body.provider, 'claude')
  })
})

// The reason is what a bell on a card says the session is blocked on. It is
// optional in the contract, and the bell has to land either way — so every
// shape that cannot produce one still sends the plain `waiting`.
const NO_REASON = [
  ['a payload with neither a message nor a tool', { hook_event_name: 'Notification' }],
  ['a message that is whitespace', { message: '   ' }],
  ['a message that is not a string', { message: { text: 'permission' } }],
]

for (const [label, payload] of NO_REASON) {
  test(`waiting still rings the bell for ${label}`, async () => {
    await withStub(async (stub) => {
      const result = await runHook(`"${ROOT}/hooks/report-state.sh" waiting`, {
        env: lichEnv(stub.port),
        stdin: JSON.stringify({ cwd: ROOT, ...payload }),
      })
      assertHookSucceeded(result)
      assert.equal(stub.requests.length, 1, 'a reason it could not build cost the report')
      const { body } = assertHookHonoured('/hook', stub.requests[0])
      assert.equal(body.state, 'waiting')
      assert.ok(!('reason' in body), `sent a reason it has no words for: ${stub.requests[0].raw}`)
    })
  })
}

// Windows ships sed (Git Bash) but rarely jq. A message is arbitrary text a
// hand-built body cannot escape, so it stays home; Codex's tool name is an
// identifier, and Codex is the harness that needs the Windows wrapper.
test('waiting reports the tool name as its reason without jq', async () => {
  await withStub(async (stub) => {
    const result = await runHook(`"${ROOT}/hooks/report-state.sh" waiting`, {
      env: { ...lichEnv(stub.port), PATH: binWithout('jq') },
      stdin: stdinFor({ provider: 'codex', event: 'PermissionRequest' }),
    })
    assertHookSucceeded(result)
    const { body } = assertHookHonoured('/hook', stub.requests[0])
    assert.equal(body.reason, TOOL_CALL.codex.tool_name)
  })
})

test('waiting sends no message-shaped reason without jq', async () => {
  await withStub(async (stub) => {
    const result = await runHook(`"${ROOT}/hooks/report-state.sh" waiting`, {
      env: { ...lichEnv(stub.port), PATH: binWithout('jq') },
      stdin: stdinFor({ provider: 'claude', event: 'Notification' }),
    })
    assertHookSucceeded(result)
    const { body } = assertHookHonoured('/hook', stub.requests[0])
    assert.equal(body.state, 'waiting')
    assert.ok(!('reason' in body), `escaped nothing and sent it anyway: ${stub.requests[0].raw}`)
  })
})

// Only `waiting` reads stdin. The other three states are reported from events
// whose payload says nothing about a reason, and a script waiting on a pipe
// nobody writes to would hold the turn it must never block.
for (const state of ['busy', 'done', 'idle']) {
  test(`${state} reports without reading stdin`, async () => {
    await withStub(async (stub) => {
      const child = spawn('/bin/sh', ['-c', `"${ROOT}/hooks/report-state.sh" ${state}`], {
        env: { ...BASE_ENV, ...lichEnv(stub.port) },
        stdio: ['pipe', 'ignore', 'ignore'],
      })
      child.stdin.on('error', () => {})
      const code = await new Promise((resolve) => child.on('close', resolve))
      child.stdin.destroy()
      await settleStubs()
      assert.equal(code, 0)
      assert.equal(stub.requests.length, 1)
      assert.equal(assertHookHonoured('/hook', stub.requests[0]).body.state, state)
    })
  })
}

// A turn that ends with background work still running is not the worker's
// answer, so its `done` says so and the next one without it answers. Both
// payloads measured: Claude Code 2.1.330's `background_tasks` (`[]` once the
// work ends), Antigravity 1.5.15's `fullyIdle`.
const BACKGROUND = [
  ['claude', 'Stop', { background_tasks: [{ type: 'shell', status: 'running' }] }, true],
  ['claude', 'Stop', { background_tasks: [{ type: 'subagent', status: 'running' }] }, true],
  ['claude', 'Stop', { background_tasks: [] }, false],
  ['claude', 'StopFailure', { background_tasks: [{ type: 'shell', status: 'running' }] }, true],
  ['antigravity', 'Stop', { fullyIdle: false }, true],
  ['antigravity', 'Stop', { fullyIdle: true }, false],
]

for (const [provider, event, fields, background] of BACKGROUND) {
  const registration = REGISTRATIONS.find(
    (r) => r.provider === provider && r.event === event && r.script === 'report-state.sh',
  )
  for (const [how, env] of [['', {}], [' without jq', { PATH: binWithout('jq') }]]) {
    test(`${provider} ${event} ${JSON.stringify(fields)} reports background ${background}${how}`, async () => {
      await withStub(async (stub) => {
        const result = await runHook(registration.command, {
          env: { ...lichEnv(stub.port), ...env },
          stdin: JSON.stringify({ ...JSON.parse(stdinFor(registration)), ...fields }),
          pluginRoot: registration.pluginRoot,
        })
        assertHookSucceeded(result, registration.stdout ?? '')
        const { body } = assertHookHonoured('/hook', stub.requests[0])
        assert.equal(body.state, 'done')
        if (background) assert.equal(body.background, true)
        else assert.ok(!('background' in body), `sent background: ${stub.requests[0].raw}`)
        assert.equal(body.provider_session_id, PROVIDER_SESSION_ID[provider])
      })
    })
  }
}

// lich drops `background` on any state but `done`, so no other one sends it.
test('busy says nothing of the background work still running', async () => {
  await withStub(async (stub) => {
    const result = await runHook(`"${ROOT}/hooks/report-state.sh" busy`, {
      env: lichEnv(stub.port),
      stdin: JSON.stringify({ session_id: PROVIDER_SESSION_ID.claude, background_tasks: [{ type: 'shell', status: 'running' }] }),
    })
    assertHookSucceeded(result)
    const { body } = assertHookHonoured('/hook', stub.requests[0])
    assert.ok(!('background' in body), `busy sent background: ${stub.requests[0].raw}`)
  })
})

// Claude Code 2.1.346's tool, Stop and StopFailure payloads, with the fields in
// the order it writes them. The tool input names a model of its own, as the
// Agent tool's does, and text spelling the pair, neither of which is the session's.
const WINDOW_FIELDS = { model: 'claude-haiku-4-5', context_window: { context_window_size: 200000 } }
const WINDOW_EVENTS = REGISTRATIONS.filter(
  (r) =>
    r.provider === 'claude' &&
    r.endpoint === '/hook' &&
    ['PreToolUse', 'PostToolUse', 'Stop', 'StopFailure'].includes(r.event),
)

test('every Claude Code event that measures the window has a report to carry it', () => {
  assert.equal(WINDOW_EVENTS.length, 4)
})

for (const registration of WINDOW_EVENTS) {
  for (const [how, env] of [['', {}], [' without jq', { PATH: binWithout('jq') }]]) {
    const send = (fields) =>
      withStub(async (stub) => {
        const { session_id, ...payload } = JSON.parse(stdinFor(registration))
        const result = await runHook(registration.command, {
          env: { ...lichEnv(stub.port), ...env },
          stdin: JSON.stringify({
            session_id,
            ...fields,
            ...payload,
            tool_name: 'Agent',
            tool_input: {
              model: 'opus',
              prompt: JSON.stringify({ model: 'x', context_window: { context_window_size: 1 } }),
            },
          }),
        })
        assertHookSucceeded(result)
        return assertHookHonoured('/hook', stub.requests[0]).body
      })

    test(`${registration.event} reports the model and the window Claude Code measured${how}`, async () => {
      const body = await send(WINDOW_FIELDS)
      assert.equal(body.model, 'claude-haiku-4-5')
      assert.equal(body.window, 200000)
      assert.equal(body.provider_session_id, PROVIDER_SESSION_ID.claude)
    })

    test(`${registration.event} from a Claude Code older than the window reports none${how}`, async () => {
      const body = await send({})
      assert.ok(!('model' in body) && !('window' in body), `sent ${JSON.stringify(body)}`)
    })
  }
}

for (const [script, argument] of [['report-state.sh', 'busy'], ['report-tool.sh', '']]) {
  const command = `"${ROOT}/hooks/${script}" ${argument}`
  test(`${script} names the conversation without jq`, async () => {
    await withStub(async (stub) => {
      const result = await runHook(command, {
        env: { ...lichEnv(stub.port), PATH: binWithout('jq') },
        stdin: stdinFor({ provider: 'claude', event: 'PreToolUse' }),
      })
      assertHookSucceeded(result)
      const { body } = assertHookHonoured('/hook', stub.requests[0])
      assert.equal(body.provider_session_id, PROVIDER_SESSION_ID.claude)
    })
  })

  test(`${script} leaves the conversation out when the payload names none`, async () => {
    await withStub(async (stub) => {
      const { session_id: _, ...payload } = JSON.parse(stdinFor({ provider: 'claude', event: 'PreToolUse' }))
      const result = await runHook(command, {
        env: lichEnv(stub.port),
        stdin: JSON.stringify(payload),
      })
      assertHookSucceeded(result)
      const { body } = assertHookHonoured('/hook', stub.requests[0])
      assert.ok(!('provider_session_id' in body), `sent an empty conversation: ${stub.requests[0].raw}`)
    })
  })
}

// A subagent's tool calls fire the session's own PreToolUse and PostToolUse,
// carrying `agent_id` (measured on Claude Code 2.1.302). Its tools still run
// after the session's Stop: a background agent, and the fork Claude Code runs to
// suggest the next prompt. Reported, they put a finished card back on busy.
for (const [script, argument] of [['report-state.sh', 'busy'], ['report-tool.sh', '']]) {
  const command = `"${ROOT}/hooks/${script}" ${argument}`
  const subagentCall = JSON.stringify({
    ...JSON.parse(stdinFor({ provider: 'claude', event: 'PreToolUse' })),
    agent_id: 'aab6524dbdaf8ca5a',
    agent_type: 'Explore',
  })

  for (const [how, env] of [['', {}], [' without jq', { PATH: binWithout('jq') }]]) {
    test(`${script} leaves a subagent's tool call unreported${how}`, async () => {
      await withStub(async (stub) => {
        const result = await runHook(command, { env: { ...lichEnv(stub.port), ...env }, stdin: subagentCall })
        assertHookSucceeded(result)
        assert.equal(stub.requests.length, 0, `reported a subagent's call: ${stub.requests[0]?.raw}`)
      })
    })
  }

  test(`${script} still reports a call whose input names an agent_id`, async () => {
    await withStub(async (stub) => {
      const payload = JSON.parse(stdinFor({ provider: 'claude', event: 'PreToolUse' }))
      payload.tool_input = { agent_id: 'not-the-caller' }
      const result = await runHook(command, { env: lichEnv(stub.port), stdin: JSON.stringify(payload) })
      assertHookSucceeded(result)
      assert.equal(stub.requests.length, 1)
    })
  })
}

// lich writes the scripts of a file-shipped harness one by one (Antigravity,
// Kiro), so an install can carry them without conversation-id.sh. Each says so
// on stderr and reports what it can without it.
const WITHOUT_HELPER = [
  ['report-state.sh', 'busy', 'reporting without provider_session_id', 1],
  ['report-tool.sh', '', 'reporting without provider_session_id', 1],
  ['report-session-start.sh', 'claude', 'session-start not reported', 0],
]

for (const [script, argument, lost, reports] of WITHOUT_HELPER) {
  test(`${script} without conversation-id.sh says so and ${reports ? 'reports without the id' : 'reports nothing'}`, async () => {
    const dir = mkdtempSync(path.join(TMP, 'no-helper-'))
    copyFileSync(path.join(ROOT, 'hooks', script), path.join(dir, script))
    await withStub(async (stub) => {
      const result = await runHook(`"${dir}/${script}" ${argument}`, {
        env: lichEnv(stub.port),
        stdin: stdinFor({ provider: 'claude', event: 'PreToolUse' }),
      })
      assertHookSucceeded(result)
      assert.equal(result.stderr, `lich-plugin: hooks/conversation-id.sh missing; ${lost}\n`)
      assert.equal(stub.requests.length, reports)
      if (reports) {
        const { body } = assertHookHonoured('/hook', stub.requests[0])
        assert.ok(!('provider_session_id' in body), `sent a conversation it cannot read: ${stub.requests[0].raw}`)
      }
    })
  })
}

test('session-start parses the payload without jq', async () => {
  // Windows ships sed (Git Bash) but rarely jq; the script falls back to sed.
  await withStub(async (stub) => {
    const result = await runHook(`"${ROOT}/hooks/report-session-start.sh" claude`, {
      env: { ...lichEnv(stub.port), PATH: binWithout('jq') },
      stdin: stdinFor({ provider: 'claude', event: 'SessionStart' }),
    })
    assertHookSucceeded(result)
    assert.equal(stub.requests.length, 1)
    const { body } = assertHookHonoured('/session-start', stub.requests[0])
    assert.equal(body.provider_session_id, PROVIDER_SESSION_ID.claude)
  })
})

test('session-start no-ops when the payload carries no session id', async () => {
  await withStub(async (stub) => {
    const result = await runHook(`"${ROOT}/hooks/report-session-start.sh" codex`, {
      env: lichEnv(stub.port),
      stdin: JSON.stringify({ transcript_path: TRANSCRIPT.codex }),
    })
    assertHookSucceeded(result)
    assert.equal(stub.requests.length, 0, 'sent a report with no provider session id')
  })
})

// A title the contract calls blank must never leave the client: the fixture
// rejects "", "   \n" and a missing field alike.
const NO_TITLE = [
  ['claude transcript without an ai-title line', () => claudeTranscript(null, 'no-title.jsonl')],
  ['claude ai-title that is empty', () => claudeTranscript('', 'empty-title.jsonl')],
  ['claude ai-title that is whitespace', () => claudeTranscript('   ', 'blank-title.jsonl')],
  ['codex rollout without a user message', () => codexTranscript(null, 'no-message.jsonl')],
  ['codex first line that is whitespace', () => codexTranscript('   \nreal work', 'blank-line.jsonl')],
  ['codex message that is a newline', () => codexTranscript('\nreal work', 'leading-nl.jsonl')],
  ['codex paginated rollout without a user message', () => codexPaginatedTranscript(null, 'paginated-no-message.jsonl')],
  ['codex paginated first line that is whitespace', () => codexPaginatedTranscript('   \nreal work', 'paginated-blank-line.jsonl')],
  ['antigravity transcript without user input', () => antigravityTranscript(null, 'no-user-input.jsonl')],
  ['antigravity user input that is whitespace', () => antigravityTranscript('   ', 'blank-user-input.jsonl')],
]

for (const [label, make] of NO_TITLE) {
  test(`session-title stays silent: ${label}`, async () => {
    await withStub(async (stub) => {
      const result = await runHook(`"${ROOT}/hooks/report-title.sh"`, {
        env: lichEnv(stub.port),
        stdin: JSON.stringify({ session_id: 's', transcript_path: make() }),
      })
      assertHookSucceeded(result)
      assert.equal(
        stub.requests.length,
        0,
        `posted a blank title, which the contract rejects: ${stub.requests[0]?.raw}`,
      )
    })
  })
}

// A hook inherits the harness's locale, and under a C one `cut -c` counts
// bytes: a title cut mid-character reaches lich as a replacement glyph, with
// nothing anywhere returning non-zero. The cap is a jq slice for that reason, so
// this runs in the locale that breaks the other spelling — and asserts the title
// survives the round trip character for character, which is what a byte cut
// cannot do. A title written in English would pass either way.
for (const [provider, make] of [
  ['codex', codexTranscript],
  ['codex paginated', codexPaginatedTranscript],
  ['antigravity', antigravityTranscript],
]) {
  test(`session-title caps ${provider} by character, not by byte`, async () => {
    // Accented, so a byte cut lands mid-character: 40 * 3 bytes, cut at 80.
    const long = 'ação '.repeat(40).trim()
    await withStub(async (stub) => {
      const result = await runHook(`"${ROOT}/hooks/report-title.sh"`, {
        env: { ...lichEnv(stub.port), LC_ALL: 'C', LANG: 'C' },
        stdin: JSON.stringify({
          session_id: 's',
          transcript_path: make(long, `long-${provider}.jsonl`),
        }),
      })
      assertHookSucceeded(result)
      assert.equal(stub.requests.length, 1)
      const { body } = assertHookHonoured('/session-title', stub.requests[0])
      assert.equal([...body.title].length, 80, 'title is not 80 characters')
      assert.equal(body.title, [...long].slice(0, 80).join(''))
      assert.ok(!body.title.includes('\uFFFD'), `title carries a broken character: ${body.title}`)
    })
  })
}

test('session-title reports the first line of a paginated Codex rollout', async () => {
  await withStub(async (stub) => {
    const file = codexPaginatedTranscript('Fix the replay ring overflow\nand its second line')
    const result = await runHook(`"${ROOT}/hooks/report-title.sh"`, {
      env: lichEnv(stub.port),
      stdin: JSON.stringify({ session_id: 's', transcript_path: file }),
    })
    assertHookSucceeded(result)
    assert.equal(stub.requests.length, 1)
    assert.equal(assertHookHonoured('/session-title', stub.requests[0]).body.title, 'Fix the replay ring overflow')
  })
})

test('session-title trims the title it reports', async () => {
  await withStub(async (stub) => {
    const file = claudeTranscript('  Fix the replay ring overflow  ', 'padded-title.jsonl')
    const result = await runHook(`"${ROOT}/hooks/report-title.sh"`, {
      env: lichEnv(stub.port),
      stdin: JSON.stringify({ session_id: 's', transcript_path: file }),
    })
    assertHookSucceeded(result)
    const { body } = assertHookHonoured('/session-title', stub.requests[0])
    assert.equal(body.title, 'Fix the replay ring overflow')
  })
})

// The in-turn registrations run the script as `once`, on every tool call, and
// finding a title means scanning a transcript that grows all turn. So `once`
// reports the first one it finds and then stops looking, while the Stop
// registration keeps scanning — that is the path a later retitle arrives on.
// Both calls share a $TMPDIR here, because the latch living there is the thing
// under test.
test('session-title reported once per session stops scanning', async () => {
  await withStub(async (stub) => {
    const scratch = mkdtempSync(path.join(TMP, 'latch-'))
    const file = claudeTranscript('Fix the replay ring overflow', 'latched.jsonl')
    const stdin = JSON.stringify({ session_id: 's', transcript_path: file })
    const run = () =>
      runHook(`"${ROOT}/hooks/report-title.sh" once`, {
        env: lichEnv(stub.port),
        stdin,
        tmpdir: scratch,
      })

    assertHookSucceeded(await run())
    assertHookHonoured('/session-title', stub.requests[0])
    assertHookSucceeded(await run())
    assert.equal(stub.requests.length, 1, `reported ${stub.requests.length} times, expected 1`)
  })
})

test('session-title without the latch reports every time, for a retitle', async () => {
  await withStub(async (stub) => {
    const scratch = mkdtempSync(path.join(TMP, 'unlatched-'))
    const first = claudeTranscript('Fix the replay ring overflow', 'retitle-first.jsonl')
    const second = claudeTranscript('Rewrite the replay ring', 'retitle-second.jsonl')
    const run = (file) =>
      runHook(`"${ROOT}/hooks/report-title.sh"`, {
        env: lichEnv(stub.port),
        stdin: JSON.stringify({ session_id: 's', transcript_path: file }),
        tmpdir: scratch,
      })

    assertHookSucceeded(await run(first))
    assertHookSucceeded(await run(second))
    assert.equal(stub.requests.length, 2, `reported ${stub.requests.length} times, expected 2`)
    assert.equal(assertHookHonoured('/session-title', stub.requests[1]).body.title, 'Rewrite the replay ring')
  })
})

// A refusal must not latch: a title lich did not take is one to look for again
// on the next tool call, where latching on it would wait for Stop instead.
test('session-title does not latch on a report lich refused', async () => {
  await withStub(
    async (stub) => {
      const scratch = mkdtempSync(path.join(TMP, 'refused-'))
      const file = claudeTranscript('Fix the replay ring overflow', 'refused.jsonl')
      const stdin = JSON.stringify({ session_id: 's', transcript_path: file })
      const run = () =>
        runHook(`"${ROOT}/hooks/report-title.sh" once`, {
          env: lichEnv(stub.port),
          stdin,
          tmpdir: scratch,
        })

      assertHookSucceeded(await run())
      assertHookSucceeded(await run())
      assert.equal(stub.requests.length, 2, `reported ${stub.requests.length} times, expected 2`)
    },
    { status: 500 },
  )
})

test('session-title escapes a title that would break the JSON body', async () => {
  await withStub(async (stub) => {
    const file = claudeTranscript('Fix "quoted" \\ and \ttabbed', 'quoted-title.jsonl')
    const result = await runHook(`"${ROOT}/hooks/report-title.sh"`, {
      env: lichEnv(stub.port),
      stdin: JSON.stringify({ session_id: 's', transcript_path: file }),
    })
    assertHookSucceeded(result)
    const { body } = assertHookHonoured('/session-title', stub.requests[0])
    assert.equal(body.title, 'Fix "quoted" \\ and \ttabbed')
  })
})

test('session-title no-ops when the transcript is missing', async () => {
  await withStub(async (stub) => {
    const result = await runHook(`"${ROOT}/hooks/report-title.sh"`, {
      env: lichEnv(stub.port),
      stdin: JSON.stringify({ session_id: 's', transcript_path: path.join(TMP, 'absent.jsonl') }),
    })
    assertHookSucceeded(result)
    assert.equal(stub.requests.length, 0)
  })
})

// ---------------------------------------------------------- the tool report --

/** Runs report-tool.sh against a PreToolUse payload and returns the stub's view. */
async function runToolHook(payload, { env = {} } = {}) {
  return withStub(async (stub) => {
    const result = await runHook(`"${ROOT}/hooks/report-tool.sh"`, {
      env: { ...lichEnv(stub.port), ...env },
      stdin: JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', ...payload }),
    })
    assertHookSucceeded(result)
    return { requests: stub.requests }
  })
}

test('report-tool no-ops when the payload names no tool', async () => {
  const { requests } = await runToolHook({ tool_input: { command: 'pnpm test' } })
  assert.equal(requests.length, 0, `reported a tool it was never given: ${requests[0]?.raw}`)
})

test('report-tool no-ops when the tool name is empty', async () => {
  const { requests } = await runToolHook({ tool_name: '', tool_input: {} })
  assert.equal(requests.length, 0, `reported an empty tool: ${requests[0]?.raw}`)
})

// The detail is optional in the contract: absent, not blank. A blank one is a
// shape no accept case carries, which assertHookHonoured would catch.
test('report-tool omits the detail when the call carries nothing to say', async () => {
  const { requests } = await runToolHook({ tool_name: 'Read', tool_input: {} })
  const { body, match } = assertHookHonoured('/hook', requests[0])
  assert.equal(match, 'a tool with nothing to say about it')
  assert.equal(body.tool, 'Read')
  assert.ok(!('detail' in body), `sent a detail anyway: ${requests[0].raw}`)
})

// The field, not the tool name, is what one rule can cover for both harnesses.
// The payloads here are the ones a real run produces — the Codex shapes were
// taken off `codex exec` against a stub listener.
const DETAILS = [
  ['a command line', { tool_name: 'Bash', tool_input: { command: 'pnpm test' } }, 'pnpm test'],
  [
    'the file a codex patch adds',
    {
      tool_name: 'apply_patch',
      tool_input: { command: '*** Begin Patch\n*** Add File: probe.txt\n+hello\n*** End Patch' },
    },
    'probe.txt',
  ],
  [
    'the file a codex patch updates',
    {
      tool_name: 'apply_patch',
      tool_input: {
        command: '*** Begin Patch\n*** Update File: internal/terminal/usage.go\n@@\n-a\n+b\n',
      },
    },
    'internal/terminal/usage.go',
  ],
  [
    'the file an edit acts on, against the session directory',
    { cwd: '/w', tool_name: 'Edit', tool_input: { file_path: '/w/internal/terminal/usage.go' } },
    'internal/terminal/usage.go',
  ],
  [
    'a file outside the session directory by its name alone',
    { cwd: '/w', tool_name: 'Read', tool_input: { file_path: '/etc/hosts' } },
    'hosts',
  ],
  [
    'a command that starts with a path, uncut',
    { cwd: '/w', tool_name: 'Bash', tool_input: { command: '/usr/bin/env node build.mjs' } },
    '/usr/bin/env node build.mjs',
  ],
  ['a search pattern', { tool_name: 'Grep', tool_input: { pattern: 'statusEvent' } }, 'statusEvent'],
  [
    'a fetched url',
    { tool_name: 'WebFetch', tool_input: { url: 'https://example.com/a' } },
    'https://example.com/a',
  ],
  [
    'an antigravity run_command',
    { toolCall: { name: 'run_command', args: { CommandLine: 'pnpm test' } } },
    'pnpm test',
  ],
  [
    'an antigravity write_to_file',
    {
      workspacePaths: ['/w'],
      toolCall: {
        name: 'write_to_file',
        args: { TargetFile: '/w/internal/terminal/usage.go', CodeContent: 'package terminal' },
      },
    },
    'internal/terminal/usage.go',
  ],
  [
    'an antigravity view_file outside workspace',
    {
      workspacePaths: ['/w'],
      toolCall: { name: 'view_file', args: { AbsolutePath: '/etc/hosts' } },
    },
    'hosts',
  ],
  [
    'an antigravity grep_search',
    { toolCall: { name: 'grep_search', args: { Query: 'statusEvent' } } },
    'statusEvent',
  ],
  // Every MCP server's tools reach a hook as the one tool `call_mcp_tool`, so
  // the detail is the only thing telling two of them apart — including lich's
  // own, which is what a card is most likely to be showing.
  [
    'an antigravity MCP call',
    {
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: 'lich', ToolName: 'open_session', Arguments: {} },
      },
    },
    'lich/open_session',
  ],
  [
    'an antigravity read_url_content',
    { toolCall: { name: 'read_url_content', args: { Url: 'https://example.com/a' } } },
    'https://example.com/a',
  ],
]

for (const [label, payload, want] of DETAILS) {
  test(`report-tool names ${label}`, async () => {
    const { requests } = await runToolHook(payload)
    const { body } = assertHookHonoured('/hook', requests[0])
    assert.equal(body.state, 'busy')
    assert.equal(body.tool, payload.tool_name ?? payload.toolCall?.name)
    assert.equal(body.detail, want)
  })
}

// The whole patch is what Codex passes as the command, so the plain rule would
// put its envelope on the card. A patch naming no file leaves nothing readable,
// and the tool name goes alone rather than "*** Begin Patch".
test('report-tool sends the tool alone when a patch names no file', async () => {
  const { requests } = await runToolHook({
    tool_name: 'apply_patch',
    tool_input: { command: '*** Begin Patch\nmalformed' },
  })
  const { body, match } = assertHookHonoured('/hook', requests[0])
  assert.equal(match, 'a tool with nothing to say about it')
  assert.equal(body.tool, 'apply_patch')
  assert.ok(!('detail' in body), `put a patch envelope on the card: ${requests[0].raw}`)
})

test('report-tool escapes a detail that would break the JSON body', async () => {
  const command = 'grep -n "state" internal/*.go | sed \'s/\\t/ /g\''
  const { requests } = await runToolHook({ tool_name: 'Bash', tool_input: { command } })
  const { body } = assertHookHonoured('/hook', requests[0])
  assert.equal(body.detail, command)
})

// A card is one line high; the rest of a heredoc has nowhere to go.
test('report-tool sends one line of a multi-line command', async () => {
  const { requests } = await runToolHook({
    tool_name: 'Bash',
    tool_input: { command: 'cat <<EOF\nfirst\nsecond\nEOF' },
  })
  const { body } = assertHookHonoured('/hook', requests[0])
  assert.equal(body.detail, 'cat <<EOF')
})

// Windows ships sed (Git Bash) but rarely jq. The name still gets through; the
// detail does not, because a hand-built body cannot escape arbitrary text.
test('report-tool reports the tool alone without jq', async () => {
  const { requests } = await runToolHook(
    { tool_name: 'Bash', tool_input: { command: 'pnpm test' } },
    { env: { PATH: binWithout('jq') } },
  )
  const { body, match } = assertHookHonoured('/hook', requests[0])
  assert.equal(match, 'a tool with nothing to say about it')
  assert.equal(body.tool, 'Bash')
  assert.ok(!('detail' in body), `built a detail without jq: ${requests[0].raw}`)
})

// 5: the client rules — a hook must never block or fail the user's turn.
// `event` is the payload the script is fed: only report-tool.sh reads fields
// that a SessionStart payload does not carry.
const EVERY_SCRIPT = [
  { script: 'report-state.sh', argument: 'busy', event: 'SessionStart' },
  { script: 'report-tool.sh', argument: '', event: 'PreToolUse' },
  { script: 'report-session-start.sh', argument: 'claude', event: 'SessionStart' },
  { script: 'report-title.sh', argument: '', event: 'SessionStart' },
  { script: 'report-touched.sh', argument: '', event: 'SessionStart' },
]

const PARTIAL_ENVS = {
  'no lich variables at all': {},
  'only LICH_PORT': { LICH_PORT: '1' },
  'no LICH_TOKEN': { LICH_PORT: '1', LICH_SESSION_ID },
  'no LICH_SESSION_ID': { LICH_PORT: '1', LICH_TOKEN: TOKEN },
  'blank LICH_SESSION_ID': { LICH_PORT: '1', LICH_TOKEN: TOKEN, LICH_SESSION_ID: '' },
}

for (const { script, argument, event } of EVERY_SCRIPT) {
  for (const [label, env] of Object.entries(PARTIAL_ENVS)) {
    test(`${script} no-ops outside lich: ${label}`, async () => {
      await withStub(async (stub) => {
        const result = await runHook(`"${ROOT}/hooks/${script}" ${argument}`.trim(), {
          // LICH_PORT points at the stub so a leak would be caught, not refused.
          env: { ...env, ...(('LICH_PORT' in env) ? { LICH_PORT: String(stub.port) } : {}) },
          stdin: stdinFor({ provider: 'claude', event }),
        })
        assertHookSucceeded(result)
        assert.equal(stub.requests.length, 0, 'reported without a full lich environment')
      })
    })
  }

  test(`${script} exits 0 when lich answers 500`, async () => {
    await withStub(
      async (stub) => {
        const result = await runHook(`"${ROOT}/hooks/${script}" ${argument}`.trim(), {
          env: lichEnv(stub.port),
          stdin: stdinFor({ provider: 'claude', event }),
        })
        assertHookSucceeded(result)
        assert.equal(stub.requests.length, 1)
      },
      { status: 500 },
    )
  })

  test(`${script} exits 0 when the connection is refused`, async () => {
    const stub = await startStub()
    const { port } = stub
    await stub.close() // nothing listens on that port any more
    const result = await runHook(`"${ROOT}/hooks/${script}" ${argument}`.trim(), {
      env: lichEnv(port),
      stdin: stdinFor({ provider: 'claude', event }),
    })
    assertHookSucceeded(result)
  })
}

/**
 * A PATH whose curl and printf record the arguments they were run with, one
 * line a run, in the file returned. printf is there because the token reaches
 * curl through it: a shell that ran one from PATH instead of its builtin would
 * put the token in that process's arguments.
 */
function recordingBin() {
  const dir = mkdtempSync(path.join(TMP, 'bin-recording-'))
  const argv = path.join(dir, 'argv')
  writeFileSync(argv, '')
  for (const tool of ['curl', 'printf']) {
    const real = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim()
    writeFileSync(
      path.join(dir, tool),
      `#!/bin/sh\necho "${tool} $*" >>"${argv}"\nexec "${real}" "$@"\n`,
      { mode: 0o755 },
    )
  }
  return { PATH: `${dir}${path.delimiter}${process.env.PATH}`, argv }
}

// Releases of lich before the Bearer header answer 401 to a report that carries
// its token nowhere else.
const olderLich = { status: (req) => (req.url.includes('?token=') ? 204 : 401) }

for (const { script, argument, event } of EVERY_SCRIPT) {
  const command = `"${ROOT}/hooks/${script}" ${argument}`.trim()
  const stdin = stdinFor({ provider: 'claude', event })

  test(`${script} keeps the token out of every command line`, async () => {
    await withStub(async (stub) => {
      const { PATH, argv } = recordingBin()
      assertHookSucceeded(await runHook(command, { env: { ...lichEnv(stub.port), PATH }, stdin }))
      assert.equal(stub.requests.length, 1, `sent ${stub.requests.length} requests, expected 1`)
      assertHookHonoured(SCRIPTS[script], stub.requests[0])
      const ran = readFileSync(argv, 'utf8')
      assert.match(ran, /^curl /m, 'the recording curl never ran')
      assert.ok(!ran.includes(TOKEN), `the token was an argument of a process:\n${ran}`)
    })
  })

  test(`${script} reports to a lich that refuses the header, the old way`, async () => {
    await withStub(async (stub) => {
      assertHookSucceeded(await runHook(command, { env: lichEnv(stub.port), stdin }))
      assert.equal(stub.requests.length, 2, `sent ${stub.requests.length} requests, expected 2`)
      const [refused, taken] = stub.requests
      assertHookHonoured(SCRIPTS[script], refused)
      assertContractHonoured(SCRIPTS[script], taken)
      assert.equal(taken.raw, refused.raw)
    }, olderLich)
  })
}

// The latch is what stops the transcript scan, so a title an older lich took
// the old way has to set it like any other.
test('session-title latches on a title an older lich took', async () => {
  await withStub(async (stub) => {
    const scratch = mkdtempSync(path.join(TMP, 'latch-older-'))
    const file = claudeTranscript('Fix the replay ring overflow', 'latched-older.jsonl')
    const run = () =>
      runHook(`"${ROOT}/hooks/report-title.sh" once`, {
        env: lichEnv(stub.port),
        stdin: JSON.stringify({ session_id: 's', transcript_path: file }),
        tmpdir: scratch,
      })

    assertHookSucceeded(await run())
    assertHookSucceeded(await run())
    assert.equal(stub.requests.length, 2, `sent ${stub.requests.length} requests, expected 2`)
  }, olderLich)
})

// The header every report sends is checked against the Claude Code manifest;
// this is what holds the Codex one to the same release.
test('both plugin manifests name the same release', () => {
  const version = (dir) =>
    JSON.parse(readFileSync(path.join(ROOT, dir, 'plugin.json'), 'utf8')).version
  assert.equal(version('.codex-plugin'), version('.claude-plugin'))
})
