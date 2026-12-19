// Pins the bot-access check to lich's bot-access contract: the body each
// harness's client sends /bot-access for a shell command or an MCP tool, the
// veto each turns lich's deny into with the reason untouched, the lock file
// each answer leaves, and what a client decides alone when lich does not
// answer. The script harnesses run hooks/bot-access.sh as their own
// registration spells it; opencode and omp run their modules in process.
//
// The answers are lich's own, replayed from bot-access.jsonl. The payloads are
// the providers', measured on 2026-12-19 against a stub (docs/bot-access.md,
// Measured), the long fields cut.
//
// Run: node --test tests/

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { CASES, LICH_SESSION_ID, ROOT, TOKEN, assertContractHonoured, assertReportHonoured, lichEnv, settleStubs, startStub, withStub } from './contract.mjs'
import { LichPlugin } from '../opencode/lich.js'
import lichPlugin from '../omp/lich.js'

const ENDPOINT = '/bot-access'
const FIXTURES = CASES[ENDPOINT]

// ----------------------------------------------------------------- clients --

// The lock's directory comes from TMPDIR, or XDG_RUNTIME_DIR when set: each
// test names the one it means.
const LOCK_ENV = new Set(['TMPDIR', 'XDG_RUNTIME_DIR'])
const BASE_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LICH_') && !LOCK_ENV.has(k)))
const TMP = mkdtempSync(path.join(tmpdir(), 'lich-plugin-bot-access-'))
const SPACED_ROOT = path.join(TMP, 'Application Support')
symlinkSync(ROOT, SPACED_ROOT)

const read = (file) => JSON.parse(readFileSync(path.join(ROOT, file), 'utf8'))
const groupsOf = (json, event) => (json.hooks ?? json.lich)[event]
const hooksIn = (group) => (Array.isArray(group.hooks) ? group.hooks : [group])

/** The registered bot-access entry of a hook file, with its matcher. */
function accessEntry(file) {
  for (const group of groupsOf(read(file), 'PreToolUse')) {
    for (const hook of hooksIn(group)) {
      if (hook.command.includes('bot-access.sh')) return { matcher: group.matcher, ...hook }
    }
  }
  assert.fail(`${file} registers no bot-access check`)
}

// Kiro's and Crush's hooks are written by lich, so the suite runs the line lich
// is told to register (docs/bot-access.md, Registration lich writes).
const COMMANDS = {
  claude: accessEntry('hooks/hooks.json').command,
  codex: accessEntry('hooks/codex-hooks.json').command,
  antigravity: accessEntry('hooks.json').command,
  kiro: `"${SPACED_ROOT}/hooks/bot-access.sh" kiro`,
  crush: `"${SPACED_ROOT}/hooks/bot-access.sh" crush`,
}

/** A fresh TMPDIR, so each run starts with no lock but the one a test puts there. */
const freshTmp = () => mkdtempSync(path.join(TMP, 'tmp-'))
const lockIn = (dir) => path.join(dir, `lich-bot-access-${process.getuid()}`, LICH_SESSION_ID)
function lock(dir, offlineReason = '') {
  mkdirSync(path.dirname(lockIn(dir)), { recursive: true, mode: 0o700 })
  writeFileSync(lockIn(dir), offlineReason)
}

/** Antigravity runs a hook with the plugin root as its working directory. */
function runScript(harness, payload, env) {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', COMMANDS[harness]], {
      cwd: SPACED_ROOT,
      env: { ...BASE_ENV, ...(harness === 'antigravity' ? {} : { CLAUDE_PLUGIN_ROOT: SPACED_ROOT }), ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => (stdout += c))
    child.stderr.on('data', (c) => (stderr += c))
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(payload))
    child.on('close', (code) => settleStubs().then(() => resolve({ code, stdout, stderr })))
  })
}

/**
 * Runs one harness's client on its own payload and says what the call became:
 * `{ veto: reason }` when it was refused, `{ allow: true }` when it runs.
 * Anything else (a veto in the wrong shape, output on allow, a crash) fails here.
 */
async function outcome(harness, payload, env) {
  if (harness === 'opencode') return opencodeOutcome(payload, env)
  if (harness === 'omp') return ompOutcome(payload, env)
  const result = await runScript(harness, payload, env)
  if (harness === 'kiro' || harness === 'crush') {
    assert.equal(result.stdout, '', 'a veto by exit code says nothing on stdout')
    if (result.code === 2) return { veto: result.stderr }
    assert.equal(result.code, 0, `exited ${result.code}: ${result.stderr}`)
    assert.equal(result.stderr, '', 'an allowed call writes nothing')
    return { allow: true }
  }
  assert.equal(result.code, 0, `exited ${result.code}: ${result.stderr}`)
  if (harness === 'antigravity') {
    const verdict = JSON.parse(result.stdout)
    if (verdict.decision === 'allow') {
      assert.deepEqual(verdict, { decision: 'allow' })
      return { allow: true }
    }
    assert.deepEqual(Object.keys(verdict).sort(), ['decision', 'reason'])
    assert.equal(verdict.decision, 'deny')
    return { veto: verdict.reason }
  }
  if (result.stdout === '') return { allow: true }
  const out = JSON.parse(result.stdout)
  assert.deepEqual(Object.keys(out), ['hookSpecificOutput'])
  assert.deepEqual(Object.keys(out.hookSpecificOutput).sort(), ['hookEventName', 'permissionDecision', 'permissionDecisionReason'])
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse')
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny')
  return { veto: out.hookSpecificOutput.permissionDecisionReason }
}

async function withEnv(env, fn) {
  const saved = { ...process.env }
  for (const key of Object.keys(process.env)) if (key.startsWith('LICH_') || LOCK_ENV.has(key)) delete process.env[key]
  Object.assign(process.env, env)
  try {
    return await fn()
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  }
}

/** opencode refuses a call by the hook throwing; the model reads the message. */
async function opencodeOutcome({ input, args }, env) {
  return withEnv(env, async () => {
    const hooks = await LichPlugin({ directory: '/w' })
    try {
      await hooks['tool.execute.before'](input, { args })
      return { allow: true }
    } catch (error) {
      assert.ok(error instanceof Error)
      return { veto: error.message }
    }
  })
}

/** omp refuses a call by the tool_call handler returning `{block, reason}`. */
async function ompOutcome({ event, sessionId }, env) {
  return withEnv(env, async () => {
    const handlers = new Map()
    lichPlugin({ on: (name, handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]) })
    const ctx = { sessionManager: { getSessionId: () => sessionId } }
    const answers = await Promise.all((handlers.get('tool_call') ?? []).map((h) => h(event, ctx)))
    const blocks = answers.filter((a) => a !== undefined)
    if (blocks.length === 0) return { allow: true }
    assert.equal(blocks.length, 1)
    assert.deepEqual(Object.keys(blocks[0]).sort(), ['block', 'reason'])
    assert.equal(blocks[0].block, true)
    return { veto: blocks[0].reason }
  })
}

const IN_PROCESS = new Set(['opencode', 'omp'])

/** The /bot-access requests among a stub's requests, each held to the contract. */
function accessBodies(harness, stub) {
  return stub.requests
    .filter((r) => r.url.split('?')[0] === ENDPOINT)
    .map((request) => {
      // A script's token rides a header; a module keeps `?token=`, as for every
      // other report it sends.
      if (IN_PROCESS.has(harness)) return assertContractHonoured(ENDPOINT, request).body
      assert.equal(request.url, ENDPOINT)
      assert.equal(request.headers.authorization, `Bearer ${TOKEN}`)
      return assertReportHonoured(ENDPOINT, request).body
    })
}

/** A stub answering /bot-access with `answer` and every other report with 204. */
const answering = (answer, status = 200) => ({
  status: (req) => (req.url.split('?')[0] === ENDPOINT ? status : 204),
  body: JSON.stringify(answer),
})

// --------------------------------------------------------------- payloads --

const body = (fields) => ({
  session_id: LICH_SESSION_ID,
  provider_session_id: 'p1',
  command: '',
  mcp_tool: '',
  cwd: '/w',
  ...fields,
})

const PUSH = 'git push origin main'

/** One shell call and one MCP call per harness, as each was measured. */
const CALLS = [
  {
    name: 'a Claude Code Bash call',
    harness: 'claude',
    payload: { session_id: 'p1', cwd: '/w', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: PUSH } },
    body: body({ tool: 'Bash', command: PUSH }),
  },
  {
    // Measured on 2.1.353: Monitor runs its command and reaches the hook.
    name: 'a Claude Code Monitor call',
    harness: 'claude',
    payload: { session_id: 'p1', cwd: '/w', hook_event_name: 'PreToolUse', tool_name: 'Monitor', tool_input: { command: PUSH, description: 'watch' } },
    body: body({ tool: 'Monitor', command: PUSH }),
  },
  {
    // Served on Windows only, unmeasured: the contract reads it as Bash.
    name: 'a Claude Code PowerShell call',
    harness: 'claude',
    payload: { session_id: 'p1', cwd: '/w', hook_event_name: 'PreToolUse', tool_name: 'PowerShell', tool_input: { command: PUSH } },
    body: body({ tool: 'PowerShell', command: PUSH }),
  },
  {
    name: 'a Claude Code MCP call',
    harness: 'claude',
    payload: { session_id: 'p1', cwd: '/w', tool_name: 'mcp__github__merge_pull_request', tool_input: { number: 1 } },
    body: body({ tool: 'mcp__github__merge_pull_request', mcp_tool: 'mcp__github__merge_pull_request' }),
  },
  {
    // Cursor names no cwd at the top level; the hook's own directory stands in.
    name: "a Cursor CLI Shell call, through the Claude Code install's hook",
    harness: 'claude',
    payload: {
      conversation_id: 'p1',
      session_id: 'p1',
      hook_event_name: 'preToolUse',
      tool_name: 'Shell',
      tool_input: { command: PUSH, cwd: '', timeout: 30000 },
      workspace_roots: ['/w'],
    },
    body: body({ tool: 'Shell', command: PUSH, cwd: SPACED_ROOT }),
  },
  {
    name: 'a Cursor CLI MCP call',
    harness: 'claude',
    payload: { conversation_id: 'p1', session_id: 'p1', cwd: '/w', hook_event_name: 'preToolUse', tool_name: 'MCP:merge_pull_request', tool_input: {} },
    body: body({ tool: 'MCP:merge_pull_request', mcp_tool: 'MCP:merge_pull_request' }),
  },
  {
    name: 'a Codex Bash call',
    harness: 'codex',
    payload: { session_id: 'p1', cwd: '/w', tool_name: 'Bash', tool_input: { command: PUSH } },
    body: body({ tool: 'Bash', command: PUSH }),
  },
  {
    name: 'a Codex MCP call',
    harness: 'codex',
    payload: { session_id: 'p1', cwd: '/w', tool_name: 'mcp__github__merge_pull_request', tool_input: { number: 1 } },
    body: body({ tool: 'mcp__github__merge_pull_request', mcp_tool: 'mcp__github__merge_pull_request' }),
  },
  {
    name: 'an Antigravity run_command call',
    harness: 'antigravity',
    payload: {
      conversationId: 'p1',
      cwd: '/w',
      hookEventName: 'PreToolUse',
      toolCall: { id: 'c', name: 'run_command', args: { CommandLine: PUSH, WaitMsBeforeAsync: 5000 } },
      workspacePaths: ['/w'],
    },
    body: body({ tool: 'run_command', command: PUSH }),
  },
  {
    // The workspace stands in for a missing cwd: the hook's own directory is
    // the plugin root there.
    name: 'an Antigravity MCP call',
    harness: 'antigravity',
    payload: {
      conversationId: 'p1',
      hookEventName: 'PreToolUse',
      toolCall: { id: 'c', name: 'call_mcp_tool', args: { Arguments: { number: 1 }, ServerName: 'github', ToolName: 'merge_pull_request' } },
      workspacePaths: ['/w'],
    },
    body: body({ tool: 'call_mcp_tool', mcp_tool: 'merge_pull_request' }),
  },
  {
    name: 'a Kiro CLI shell call (the TUI)',
    harness: 'kiro',
    payload: { hook_event_name: 'preToolUse', cwd: '/w', session_id: 'p1', tool_name: 'shell', tool_input: { command: PUSH } },
    body: body({ tool: 'shell', command: PUSH }),
  },
  {
    name: 'a Kiro CLI execute_bash call (--no-interactive)',
    harness: 'kiro',
    payload: { hook_event_name: 'preToolUse', cwd: '/w', tool_name: 'execute_bash', tool_input: { command: PUSH, working_dir: '/w' } },
    body: body({ provider_session_id: '', tool: 'execute_bash', command: PUSH }),
  },
  {
    name: 'a Kiro CLI MCP call',
    harness: 'kiro',
    payload: { hook_event_name: 'preToolUse', cwd: '/w', session_id: 'p1', tool_name: '@github/merge_pull_request', tool_input: { number: 1 } },
    body: body({ tool: '@github/merge_pull_request', mcp_tool: '@github/merge_pull_request' }),
  },
  {
    name: 'a Crush bash call',
    harness: 'crush',
    payload: { session_id: 'p1', cwd: '/w', tool_name: 'bash', tool_input: { command: PUSH, description: 'push' } },
    body: body({ tool: 'bash', command: PUSH }),
  },
  {
    name: 'a Crush MCP call',
    harness: 'crush',
    payload: { session_id: 'p1', cwd: '/w', tool_name: 'mcp_github_merge_pull_request', tool_input: { number: 1 } },
    body: body({ tool: 'mcp_github_merge_pull_request', mcp_tool: 'mcp_github_merge_pull_request' }),
  },
  {
    name: 'an opencode bash call',
    harness: 'opencode',
    payload: { input: { tool: 'bash', sessionID: 'p1', callID: 'c' }, args: { command: PUSH } },
    body: body({ tool: 'bash', command: PUSH }),
  },
  {
    name: 'an opencode MCP call',
    harness: 'opencode',
    payload: { input: { tool: 'github_merge_pull_request', sessionID: 'p1', callID: 'c' }, args: { number: 1 } },
    body: body({ tool: 'github_merge_pull_request', mcp_tool: 'github_merge_pull_request' }),
  },
  {
    name: 'an oh-my-pi bash call',
    harness: 'omp',
    payload: { sessionId: 'p1', event: { type: 'tool_call', toolCallId: 'c', toolName: 'bash', input: { command: PUSH, cwd: '/w' } } },
    body: body({ tool: 'bash', command: PUSH }),
  },
  {
    name: 'an oh-my-pi MCP call',
    harness: 'omp',
    payload: { sessionId: 'p1', event: { type: 'tool_call', toolCallId: 'c', toolName: 'mcp__github_merge_pull_request', input: { number: 1 } } },
    body: body({ tool: 'mcp__github_merge_pull_request', mcp_tool: 'mcp__github_merge_pull_request', cwd: process.cwd() }),
  },
]

const HARNESSES = [...new Set(CALLS.map((c) => c.harness))]
const shellCallOf = (harness) => CALLS.find((c) => c.harness === harness && c.body.command !== '')
const mcpCallOf = (harness) => CALLS.find((c) => c.harness === harness && c.body.mcp_tool !== '')

/** The payload of a harness's shell call, running `command` instead. */
function running(harness, command) {
  const payload = structuredClone(shellCallOf(harness).payload)
  if (payload.toolCall) payload.toolCall.args.CommandLine = command
  else if (payload.tool_input) payload.tool_input.command = command
  else if (payload.args) payload.args.command = command
  else payload.event.input.command = command
  return payload
}

// ---------------------------------------------------------------- requests --

for (const call of CALLS) {
  test(`${call.name}: asks lich with the contract's body`, async () => {
    await withStub(async (stub) => {
      await outcome(call.harness, call.payload, { ...lichEnv(stub.port), TMPDIR: freshTmp() })
      const bodies = accessBodies(call.harness, stub)
      assert.equal(bodies.length, 1, `${call.harness} asked lich ${bodies.length} times`)
      const [sent] = bodies
      if (sent.cwd !== call.body.cwd) assert.equal(realpathSync(sent.cwd), realpathSync(call.body.cwd))
      assert.deepEqual({ ...sent, cwd: call.body.cwd }, call.body)
    }, answering({ decision: 'allow', locked: false }))
  })
}

// Every other tool runs without a request (Client rules).
const NOT_ASKED = [
  ['claude', { session_id: 'p1', tool_name: 'Edit', tool_input: { file_path: '/w/a' } }],
  ['claude', { session_id: 'p1', tool_name: 'Bash', tool_input: { command: '  ' } }],
  ['claude', { session_id: 'p1', tool_name: 'Monitor', tool_input: { url: 'wss://example.test/feed', description: 'a WebSocket' } }],
  ['codex', { session_id: 'p1', tool_name: 'apply_patch', tool_input: { command: 'git push' } }],
  ['antigravity', { conversationId: 'p1', toolCall: { name: 'view_file', args: { AbsolutePath: '/w/a' } } }],
  ['kiro', { session_id: 'p1', tool_name: 'fs_read', tool_input: { path: '/w/a' } }],
  ['crush', { session_id: 'p1', tool_name: 'edit', tool_input: { file_path: '/w/a' } }],
  ['opencode', { input: { tool: 'read', sessionID: 'p1', callID: 'c' }, args: { filePath: '/w/a' } }],
  ['opencode', { input: { tool: 'apply_patch', sessionID: 'p1', callID: 'c' }, args: {} }],
  ['omp', { sessionId: 'p1', event: { type: 'tool_call', toolCallId: 'c', toolName: 'read', input: { path: '/w/a' } } }],
]

for (const [harness, payload] of NOT_ASKED) {
  const tool = payload.tool_name ?? payload.toolCall?.name ?? payload.input?.tool ?? payload.event?.toolName
  test(`${harness}: a ${tool} call is not asked about`, async () => {
    await withStub(async (stub) => {
      assert.deepEqual(await outcome(harness, payload, { ...lichEnv(stub.port), TMPDIR: freshTmp() }), { allow: true })
      assert.deepEqual(accessBodies(harness, stub), [])
    }, answering(FIXTURES.find((c) => c.answer?.decision === 'deny').answer))
  })
}

// ------------------------------------------------------------------ answers --

// What lich hands for when it does not answer, in the session's prompt
// language, with a newline and a quote to survive.
const OFFLINE_PT = 'o lich não está respondendo, então o acesso git deste bot não pode ser conferido.\nNão rode "git", gh nem glab; avise a pessoa.'

// Every answer lich's fixture gives, plus a reason in another language with a
// newline, since lich writes it in the session's prompt language: a deny
// reaches the model as the harness's own veto with the reason byte for byte, an
// allow lets the call run, and `locked` leaves the lock file holding the
// answer's `offline_reason`, or removes it.
const ANSWERS = [
  ...new Map(FIXTURES.filter((c) => c.answer).map((c) => [JSON.stringify(c.answer), c.answer])).values(),
  { decision: 'deny', reason: 'o lich bloqueou isto: a pessoa desligou "push" para este bot.\nNão tente outro caminho.', locked: true, offline_reason: OFFLINE_PT },
]

for (const harness of HARNESSES) {
  test(`${harness}: every answer lich gives becomes the harness's own veto or an allow, and sets the lock`, async () => {
    for (const answer of ANSWERS) {
      for (const lockedBefore of [false, true]) {
        const tmp = freshTmp()
        if (lockedBefore) lock(tmp)
        await withStub(async (stub) => {
          const got = await outcome(harness, shellCallOf(harness).payload, { ...lichEnv(stub.port), TMPDIR: tmp })
          assert.deepEqual(got, answer.decision === 'deny' ? { veto: answer.reason } : { allow: true }, JSON.stringify(answer))
          assert.equal(existsSync(lockIn(tmp)), answer.locked === true, `lock after ${JSON.stringify(answer)}`)
          if (answer.locked) assert.equal(readFileSync(lockIn(tmp), 'utf8'), answer.offline_reason, 'the lock holds the offline reason')
        }, answering(answer))
      }
    }
  })
}

// -------------------------------------------------------- lich not answering --

const UNANSWERED = [
  ['a refused connection', null],
  ['a status other than 200', { status: 500 }],
  ['a body that is not a decision', { status: 200, answer: { error: 'x' } }],
]

/** Runs `payload` against a lich that does not answer, the lock as given. */
async function unanswered(harness, payload, how, locked, offlineReason = OFFLINE_PT) {
  const tmp = freshTmp()
  if (locked) lock(tmp, offlineReason)
  if (how === null) {
    const stub = await startStub()
    const env = { ...lichEnv(stub.port), TMPDIR: tmp }
    await stub.close()
    return outcome(harness, payload, env)
  }
  return withStub(
    (stub) => outcome(harness, payload, { ...lichEnv(stub.port), TMPDIR: tmp }),
    answering(how.answer ?? { decision: 'deny', reason: 'not read', locked: true }, how.status),
  )
}

// The lines lich's reader finds git in (bot-access.md, What counts as each action).
const HELD = [
  PUSH,
  'gh pr merge 12 --auto',
  'make && GIT_DIR=x sudo glab mr merge 3',
  "bash -c 'git push --tags'",
  "bash -lc 'git push'",
  'echo $(git tag v1)',
  'echo `git push`',
  '/usr/bin/git status',
  'timeout 60 git push',
  'timeout -s KILL -k 5 60 git push',
  'nice git push',
  'nice -n 5 git push',
  'if true; then git push; fi',
  'for b in a; do git push origin $b; done',
  '! git push',
  '{ git push; }',
  'sudo -u x git push',
  'doas git push',
  'env -i git push',
  'env -u HOME -C /w git push',
  'stdbuf -o0 git push',
  'xargs -I{} git push origin {}',
  'exec -a name git push',
  'command git push',
  'nohup git push',
  'time git push',
  'g""it push',
  "gi't' push",
  '\\git push',
  'sh -c git\\ push',
  'GIT push',
  'git.exe push',
  '/usr/bin/GIT push',
  'timeout --signal=KILL 5 git push',
]
// lich allows a `$(` inside double quotes, and reads `sudo -u git` as an option.
const NOT_HELD = ['make test', 'ls | grep gitignore', 'gitk', 'echo git push', 'nice make', 'echo "$(git push)"', 'sudo -u git ls']

for (const harness of HARNESSES) {
  test(`${harness}: lich not answering on a locked session refuses git, gh, glab and MCP merges with the reason the lock holds`, async () => {
    for (const [what, how] of UNANSWERED) {
      for (const command of HELD) {
        assert.deepEqual(await unanswered(harness, running(harness, command), how, true), { veto: OFFLINE_PT }, `${what}: ${command}`)
      }
      for (const command of NOT_HELD) {
        assert.deepEqual(await unanswered(harness, running(harness, command), how, true), { allow: true }, `${what}: ${command}`)
      }
      assert.ok((await unanswered(harness, mcpCallOf(harness).payload, how, true)).veto, `${what}: the MCP merge ran`)
    }
  })

  // A lock left by a lich that sent no offline_reason is empty.
  test(`${harness}: an empty lock refuses with the plugin's own English reason`, async () => {
    const got = await unanswered(harness, shellCallOf(harness).payload, null, true, '')
    assert.ok(got.veto, 'the push ran')
    assert.match(got.veto, /^lich is not answering, so this bot's git access cannot be checked, and the person has turned some of it off\./)
  })

  test(`${harness}: lich not answering on a session never locked lets everything run`, async () => {
    for (const [what, how] of UNANSWERED) {
      assert.deepEqual(await unanswered(harness, shellCallOf(harness).payload, how, false), { allow: true }, what)
      assert.deepEqual(await unanswered(harness, mcpCallOf(harness).payload, how, false), { allow: true }, what)
    }
  })

  test(`${harness}: outside lich the call runs and nothing is asked, lock or not`, async () => {
    const tmp = freshTmp()
    lock(tmp)
    await withStub(async (stub) => {
      assert.deepEqual(await outcome(harness, shellCallOf(harness).payload, { TMPDIR: tmp }), { allow: true })
      assert.equal(stub.requests.length, 0)
    })
  })
}

// 5 seconds is the contract's wait. One client of each kind waits it out.
test('a lich that never answers is given the 5 seconds the contract waits', async () => {
  const stub = await startStub({ hang: true })
  const env = { ...lichEnv(stub.port), TMPDIR: freshTmp() }
  try {
    const waited = await withEnv(env, () =>
      Promise.all(
        ['claude', 'opencode', 'omp'].map(async (harness) => {
          const started = Date.now()
          assert.deepEqual(await outcome(harness, shellCallOf(harness).payload, env), { allow: true })
          return [harness, Date.now() - started]
        }),
      ),
    )
    for (const [harness, ms] of waited) assert.ok(ms >= 4500 && ms < 12000, `${harness} gave up after ${ms} ms`)
  } finally {
    await stub.close()
  }
})

// ----------------------------------------------------------- registrations --

// The matchers name the measured tools: Claude Code's shells (Monitor runs a
// command too, PowerShell on Windows) and Cursor CLI's, both MCP spellings, and
// Codex's, anchored so no other tool whose name merely holds one matches
// (measured on Claude Code 2.1.353 and Cursor CLI 2026.11.19). Antigravity's
// matches every tool, its check sharing one command with the tool report and
// the subagent veto.
test("each registration's matcher names the shell and MCP tools measured", () => {
  assert.equal(accessEntry('hooks/hooks.json').matcher, '^(Bash|Monitor|PowerShell|Shell|mcp__.*|MCP:.*)$')
  assert.equal(accessEntry('hooks/codex-hooks.json').matcher, 'Bash|mcp__.*')
  assert.equal(accessEntry('hooks.json').matcher, '')
})

test('every registration gives the check longer than the 5 seconds it waits', () => {
  for (const file of ['hooks/hooks.json', 'hooks/codex-hooks.json', 'hooks.json']) {
    assert.ok(accessEntry(file).timeout > 5, `${file} kills the check at ${accessEntry(file).timeout}s`)
  }
})

// ---------------------------------------------------------------- fixtures --

test('every body lich accepts passes the contract helper, and no rejected one does', () => {
  for (const c of FIXTURES) {
    if (c.accept) assertReportHonoured(ENDPOINT, fakeRequest(JSON.stringify(c.body)))
    if (c.reject) {
      assert.throws(() => assertReportHonoured(ENDPOINT, fakeRequest(c.raw ?? JSON.stringify(c.body))), undefined, c.name)
    }
  }
})

function fakeRequest(raw) {
  return {
    method: 'POST',
    url: ENDPOINT,
    headers: { 'content-type': 'application/json', 'x-lich-plugin': read('.claude-plugin/plugin.json').version },
    raw,
  }
}

// ------------------------------------------------------------ Monitor, deny --

const PUSH_OFF = FIXTURES.find((c) => c.answer?.decision === 'deny' && c.bot?.push === false).answer
const MONITOR = CALLS.find((c) => c.body.tool === 'Monitor').payload

test('a Claude Code Monitor running git push is refused while push is off, and offline with the lock', async () => {
  await withStub(async (stub) => {
    assert.deepEqual(await outcome('claude', MONITOR, { ...lichEnv(stub.port), TMPDIR: freshTmp() }), { veto: PUSH_OFF.reason })
  }, answering(PUSH_OFF))
  assert.deepEqual(await unanswered('claude', MONITOR, null, true), { veto: OFFLINE_PT })
})

// A deny is a refusal even when lich gives no reason with it.
for (const harness of HARNESSES) {
  test(`${harness}: a deny with no reason refuses with offline_reason, or text of the plugin's own`, async () => {
    for (const [answer, expected] of [
      [{ decision: 'deny', reason: '', locked: true, offline_reason: OFFLINE_PT }, OFFLINE_PT],
      [{ decision: 'deny', locked: true }, null],
    ]) {
      await withStub(async (stub) => {
        const got = await outcome(harness, shellCallOf(harness).payload, { ...lichEnv(stub.port), TMPDIR: freshTmp() })
        if (expected) assert.deepEqual(got, { veto: expected })
        else assert.match(got.veto ?? '', /^lich blocked this/)
      }, answering(answer))
    }
  })
}

// ---------------------------------------------------------- lock directory --

test('with XDG_RUNTIME_DIR set, the lock lives in its lich-bot-access', async () => {
  for (const harness of HARNESSES) {
    const runtime = freshTmp()
    await withStub(async (stub) => {
      await outcome(harness, shellCallOf(harness).payload, { ...lichEnv(stub.port), TMPDIR: freshTmp(), XDG_RUNTIME_DIR: runtime })
    }, answering({ decision: 'allow', locked: true, offline_reason: OFFLINE_PT }))
    const file = path.join(runtime, 'lich-bot-access', LICH_SESSION_ID)
    assert.equal(readFileSync(file, 'utf8'), OFFLINE_PT, harness)
    assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700, harness)
  }
})

// Group or others could rewrite a lock there, so it is neither read nor written.
test('a lock directory others can write is no lock', async () => {
  for (const harness of HARNESSES) {
    const tmp = freshTmp()
    lock(tmp, OFFLINE_PT)
    chmodSync(path.dirname(lockIn(tmp)), 0o777)
    const env = { TMPDIR: tmp }
    const stub = await startStub()
    await stub.close()
    assert.deepEqual(await outcome(harness, shellCallOf(harness).payload, { ...lichEnv(stub.port), ...env }), { allow: true }, harness)
    await withStub(async (live) => {
      await outcome(harness, shellCallOf(harness).payload, { ...lichEnv(live.port), ...env })
    }, answering({ decision: 'allow', locked: false }))
    assert.equal(readFileSync(lockIn(tmp), 'utf8'), OFFLINE_PT, `${harness} touched a lock in a directory it does not own`)
  }
})

test('a lock directory that is a symlink is no lock', async () => {
  for (const harness of HARNESSES) {
    const tmp = freshTmp()
    const real = freshTmp()
    writeFileSync(path.join(real, LICH_SESSION_ID), OFFLINE_PT)
    symlinkSync(real, path.join(tmp, `lich-bot-access-${process.getuid()}`))
    const stub = await startStub()
    await stub.close()
    assert.deepEqual(await outcome(harness, shellCallOf(harness).payload, { ...lichEnv(stub.port), TMPDIR: tmp }), { allow: true }, harness)
  }
})

// A symlink at the lock's own path is replaced, never written through, and
// never read as a lock.
test('a symlink planted at the lock path is not followed', async () => {
  for (const harness of HARNESSES) {
    const tmp = freshTmp()
    lock(tmp)
    const target = path.join(freshTmp(), 'victim')
    writeFileSync(target, 'untouched')
    rmSync(lockIn(tmp))
    symlinkSync(target, lockIn(tmp))
    const stub = await startStub()
    await stub.close()
    assert.deepEqual(await outcome(harness, shellCallOf(harness).payload, { ...lichEnv(stub.port), TMPDIR: tmp }), { allow: true }, harness)
    await withStub(async (live) => {
      await outcome(harness, shellCallOf(harness).payload, { ...lichEnv(live.port), TMPDIR: tmp })
    }, answering({ decision: 'allow', locked: true, offline_reason: OFFLINE_PT }))
    assert.equal(readFileSync(target, 'utf8'), 'untouched', harness)
    assert.ok(lstatSync(lockIn(tmp)).isFile(), `${harness} left the symlink in place`)
    assert.equal(readFileSync(lockIn(tmp), 'utf8'), OFFLINE_PT, harness)
  }
})

// win-veto.cmd runs the script as `bash <script> codex`, outside POSIX mode:
// with lich down and the session locked, Codex on Windows must still refuse.
test('through plain bash, as win-veto.cmd runs it, a locked session still refuses offline', async () => {
  const tmp = freshTmp()
  lock(tmp, OFFLINE_PT)
  const stub = await startStub()
  const env = { ...lichEnv(stub.port), TMPDIR: tmp }
  await stub.close()
  const result = await new Promise((resolve) => {
    const child = spawn('bash', [path.join(SPACED_ROOT, 'hooks', 'bot-access.sh'), 'codex'], {
      cwd: SPACED_ROOT,
      env: { ...BASE_ENV, CLAUDE_PLUGIN_ROOT: SPACED_ROOT, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => (stdout += c))
    child.stderr.on('data', (c) => (stderr += c))
    child.stdin.end(JSON.stringify(shellCallOf('codex').payload))
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
  assert.equal(result.code, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason, OFFLINE_PT)
})
