#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

// Minimal ACP JSON-RPC 2.0 server over stdio for end-to-end integration tests.
// Behavior is triggered by prompt text keywords:
//   - "USE_TOOL"        : emits text -> permission request -> completed run_command tool -> follow-up text
//   - "SLOW_CANCEL"     : emits partial text then waits until `session/cancel` notification arrives
//   - otherwise         : echoes turn count & prompt text with cached usage stats

let nextSessionSeq = 1
let nextServerReqId = 1000
const sessions = new Map()
const pendingServerCalls = new Map()
const activeTurns = new Map()

function loadDiskSessions() {
  const file = process.env.FAKE_SESSION_STORE_FILE
  if (!file || !existsSync(file)) return {}
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return {}
  }
}

function advertisedModels() {
  const file = process.env.FAKE_ADVERTISED_MODELS_FILE
  const custom = file ? readFileSync(file, 'utf8') : process.env.FAKE_ADVERTISED_MODELS
  return custom?.split(',').map(model => model.trim()).filter(Boolean)
}

const modelNames = { 'gemini-4-neon': 'Gemini 4 Neon', 'claude-sonnet-5-5': 'Claude Sonnet 5.5' }
const modelName = model => modelNames[model] ?? model

function legacyModels(advertised) {
  const models = advertised ?? ['gemini-4-neon']
  return {
    currentModelId: `${models[0]}-medium`,
    availableModels: models.flatMap(model => ['Low', 'Medium', 'High'].map(effort => ({
      modelId: `${model}-${effort.toLowerCase()}`, name: `${modelName(model)} ${effort}`,
    }))),
  }
}

function saveDiskSession(sessionId, sess) {
  const file = process.env.FAKE_SESSION_STORE_FILE
  if (!file) return
  const all = loadDiskSessions()
  all[sessionId] = {
    turns: sess.turns,
    configOptions: sess.configOptions,
    systemAppend: sess.systemAppend,
  }
  writeFileSync(file, JSON.stringify(all), 'utf8')
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

function sendUpdate(sessionId, update) {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update },
  })
}

// Mirrors agy's per-call transcript, only when a test opts in with an isolated app data dir.
function writeTranscript(sessionId, record) {
  const appData = process.env.FAKE_TRANSCRIPT === '1' ? process.env.ANTIGRAVITY_APP_DATA_DIR : undefined
  if (!appData) return
  const dir = join(appData, 'brain', sessionId, '.system_generated', 'logs')
  mkdirSync(dir, { recursive: true })
  appendFileSync(join(dir, 'transcript.jsonl'), JSON.stringify(record) + '\n')
}

function requestClient(method, params) {
  const id = nextServerReqId++
  return new Promise((resolve, reject) => {
    pendingServerCalls.set(id, { resolve, reject })
    send({ jsonrpc: '2.0', id, method, params })
  })
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

if (process.argv.includes('--login')) {
  if (process.env.FAKE_ALLOW_OAUTH_FIXTURE !== '1' || !process.env.HOME || !process.env.SSH_CONNECTION ||
      !process.env.HOME.includes('/.pending-')) throw new Error('fixture OAuth requires an opted-in, isolated pending HOME')
  console.log('https://accounts.google.com/o/oauth2/auth?client_id=offline-fixture')
  rl.once('line', code => {
    if (code !== 'fixture-login-code') { process.exitCode = 1; rl.close(); return }
    const cli = join(process.env.HOME, '.gemini', 'antigravity-cli')
    mkdirSync(cli, { recursive: true, mode: 0o700 })
    writeFileSync(join(cli, 'antigravity-oauth-token'), JSON.stringify({ token: { access_token: 'fixture-only', id_token_email: 'first@example.test' } }), { mode: 0o600 })
    console.log('Logged in as first@example.test')
    rl.close()
    process.stdin.destroy()
  })
} else rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch {
    return
  }

  // Response to server->client request (e.g. session/request_permission)
  if (msg.id !== undefined && msg.method === undefined && pendingServerCalls.has(msg.id)) {
    const entry = pendingServerCalls.get(msg.id)
    pendingServerCalls.delete(msg.id)
    if (msg.error) entry.reject(new Error(msg.error.message))
    else entry.resolve(msg.result)
    return
  }

  // Notifications
  if (msg.id === undefined && typeof msg.method === 'string') {
    if (msg.method === 'session/cancel') {
      const sid = msg.params?.sessionId
      const turn = activeTurns.get(sid)
      if (turn) {
        turn.cancel()
      }
    }
    return
  }

  // Requests
  if (msg.id !== undefined && typeof msg.method === 'string') {
    void handleRequest(msg.id, msg.method, msg.params)
  }
})

async function handleRequest(id, method, params) {
  if (method === 'initialize') {
    const supportsAppend = process.env.FAKE_NO_SYSTEM_APPEND !== '1'
    const supportsLoad = process.env.FAKE_DISABLE_LOAD_SESSION !== '1'
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'fake-agy-acp', version: '1.5.17-test' },
        agentCapabilities: {
          ...(supportsLoad ? { loadSession: true, sessionCapabilities: { load: {} } } : {}),
          mcpCapabilities: { http: true },
          promptCapabilities: { image: true, embeddedContext: true },
          ...(supportsAppend ? { _meta: { antigravity: { tier: true, systemPrompt: { append: true } } } } : {}),
        },
      },
    })
    return
  }

  if (method === 'session/new') {
    if (process.env.FAKE_FORCE_VERIFY_SESSION_NEW === '1') {
      send({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message:
            process.env.FAKE_FORCE_VERIFY_MESSAGE ||
            'Eligibility check failed: Verify your account to continue (https://accounts.google.com/v3/signin?secret=xyz)',
        },
      })
      return
    }
    const catalogProbe = process.argv.includes('--test-catalog-probe')
    const sessionId = catalogProbe ? 'catalog-probe' : `sess_${nextSessionSeq++}`
    const systemAppend = params?._meta?.antigravity?.systemPrompt?.append ?? null
    const customModels = advertisedModels()
    const advertised = customModels ?? ['gemini-4-neon', 'claude-sonnet-5-5']
    const configOptions = [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        currentValue: advertised[0],
        options: advertised.map(value => ({ value, name: modelName(value) })),
      },
      {
        id: 'thought_level',
        name: 'Thought Level',
        type: 'select',
        currentValue: 'medium',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
      {
        id: 'mode',
        name: 'Mode',
        type: 'select',
        currentValue: 'accept-edits',
        options: [
          { value: 'default', name: 'Default' },
          { value: 'accept-edits', name: 'Accept Edits' },
          { value: 'plan', name: 'Plan' },
        ],
      },
    ]
    const mcpServers = Array.isArray(params?.mcpServers) ? params.mcpServers : []
    sessions.set(sessionId, { turns: 0, configOptions, systemAppend, mcpServers })
    if (!catalogProbe) saveDiskSession(sessionId, { turns: 0, configOptions, systemAppend })
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId,
        configOptions,
        models: legacyModels(customModels),
        _meta: { antigravity: { tier: { name: 'Test Tier', id: 'test' } } },
      },
    })
    return
  }

  if (method === 'session/load') {
    if (process.env.FAKE_CRASH_ON_LOAD === '1') {
      process.stderr.write('load fatal crash\n')
      process.exit(1)
    }
    const sessionId = params?.sessionId
    const disk = loadDiskSessions()[sessionId]
    if (process.env.FAKE_FAIL_SESSION_LOAD === 'erofs') {
      send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'EROFS: read-only file system during session/load' } })
      return
    }
    if (process.env.FAKE_FAIL_SESSION_LOAD === '1' || !disk) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32002, message: `Session not found: ${sessionId}` },
      })
      return
    }
    const restored = {
      turns: disk.turns ?? 0,
      configOptions: disk.configOptions,
      systemAppend: params?._meta?.antigravity?.systemPrompt?.append ?? disk.systemAppend ?? null,
    }
    sessions.set(sessionId, restored)
    const numMatch = /^sess_(\d+)$/.exec(sessionId)
    if (numMatch && Number(numMatch[1]) >= nextSessionSeq) {
      nextSessionSeq = Number(numMatch[1]) + 1
    }
    // Replay historical message chunk + usage_update before resolving session/load
    sendUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'STALE_REPLAY_TEXT_MUST_NOT_LEAK' },
    })
    sendUpdate(sessionId, {
      sessionUpdate: 'usage_update',
      used: 1234,
      size: 65536,
    })
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId,
        configOptions: restored.configOptions,
        models: legacyModels(advertisedModels()),
        _meta: { antigravity: { tier: { name: 'Test Tier', id: 'test' } } },
      },
    })
    return
  }

  if (method === 'session/set_config_option') {
    if (
      params?.configId === 'model' &&
      params?.value === 'claude-sonnet-5-5' &&
      process.env.FAKE_CRASH_ON_SYNC_FILE
    ) {
      const f = process.env.FAKE_CRASH_ON_SYNC_FILE
      const n = existsSync(f) ? Number(readFileSync(f, 'utf8')) : 0
      writeFileSync(f, String(n + 1))
      if (n === 0) {
        process.stderr.write('sync pipe died\n')
        process.exit(1)
      }
    }
    const sess = sessions.get(params?.sessionId)
    if (sess) {
      const ignoredModelSet = process.env.FAKE_IGNORE_MODEL_SET_ONCE_FILE
      if (params.configId === 'model' && ignoredModelSet && !existsSync(ignoredModelSet)) {
        writeFileSync(ignoredModelSet, params.value)
        send({ jsonrpc: '2.0', id, result: { configOptions: sess.configOptions } })
        return
      }
      for (const opt of sess.configOptions) {
        if (opt.id === params.configId) {
          opt.currentValue = params.value
        }
      }
      send({ jsonrpc: '2.0', id, result: { configOptions: sess.configOptions } })
    } else {
      send({ jsonrpc: '2.0', id, result: {} })
    }
    return
  }

  if (method === 'session/close') {
    sessions.delete(params?.sessionId)
    send({ jsonrpc: '2.0', id, result: {} })
    return
  }

  if (method === 'test/late-diagnostics') {
    for (const sessionId of [params.sessionId, '/private/unmatched-peer-id']) {
      sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PRIVATE_LATE_TEXT' } })
    }
    send({ jsonrpc: '2.0', id, result: {} })
    return
  }

  if (method === 'session/prompt') {
    const sessionId = params?.sessionId
    const sess = sessions.get(sessionId)
    if (!sess) {
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: `Unknown session ${sessionId}` } })
      return
    }
    sess.turns += 1
    saveDiskSession(sessionId, sess)
    const promptText = (params?.prompt ?? [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n')

    if (promptText === 'TEST_CORRUPT_SIGNATURE_RPC') {
      send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error',
        data: { details: 'INVALID_ARGUMENT (code 400): Corrupted thought signature' } } })
      return
    }

    if (promptText.includes('MANY_AUX_DIAGNOSTIC_TOOLS')) {
      for (let i = 0; i < 258; i++) sendUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: `private-${i}`, status: 'completed' })
      for (const i of [0, 257]) sendUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: `private-${i}`, status: 'failed' })
      sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } })
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
      return
    }

    if (promptText.includes('EMPTY_STOP_DIAGNOSTIC')) {
      sendUpdate(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'PRIVATE_THOUGHT' } })
      const options = [{ kind: 'allow_once', optionId: 'PRIVATE_OPT_1' }, { kind: 'reject_once', optionId: 'PRIVATE_OPT_2' }]
      for (const [i, cmd] of ['git status', 'git push PRIVATE_ARG'].entries()) {
        const toolCall = { sessionUpdate: 'tool_call', toolCallId: `PRIVATE_TOOL_${i}`, kind: 'execute',
          rawInput: { CommandLine: cmd }, locations: [{ path: '/private/test-path' }] }
        sendUpdate(sessionId, toolCall)
        const { outcome } = await requestClient('session/request_permission', { sessionId, toolCall, options })
        const terminal = { ...toolCall, sessionUpdate: 'tool_call_update', status: outcome.optionId === 'PRIVATE_OPT_1' ? 'completed' : 'failed', rawOutput: 'PRIVATE_OUTPUT' }
        sendUpdate(sessionId, terminal)
        sendUpdate(sessionId, terminal)
      }
      sendUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'PRIVATE_UNFINISHED', kind: 'other' })
      await requestClient('session/request_permission', { sessionId, toolCall: { toolCallId: 'interaction_PRIVATE' }, options })
      send({ jsonrpc: '2.0', id, result: { stopReason: promptText.includes('NONSTANDARD_STOP') ? 'stop' : 'end_turn' } })
      return
    }

    const terminalCase = /\bACP_TERMINAL_CASE:([\w-]+)/.exec(promptText)?.[1]
    if (terminalCase) {
      const sendText = text => sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
      const finish = stopReason => send({ jsonrpc: '2.0', id, result: stopReason === undefined ? {} : { stopReason } })
      if (terminalCase === 'trajectory-unknown') {
        // No streamed activity: only a trusted local trajectory step can qualify this response.
        finish('PRIVATE_UNRECOGNIZED_REASON')
        return
      }
      if (terminalCase.startsWith('plain-')) {
        sendText('partial answer')
        finish(terminalCase.slice('plain-'.length))
        return
      }
      const toolCall = { sessionUpdate: 'tool_call', toolCallId: 'terminal-fixture-tool', name: 'read_file', kind: 'read' }
      if (terminalCase === 'pending' || terminalCase === 'denied') {
        sendUpdate(sessionId, { ...toolCall, status: 'in_progress' })
        const options = [{ kind: 'allow_once', optionId: 'allow' }, { kind: 'reject_once', optionId: 'reject' }]
        const reply = await requestClient('session/request_permission', { sessionId, toolCall, options })
        const expected = terminalCase === 'denied' ? 'reject' : 'allow'
        if (reply?.outcome?.optionId !== expected) {
          send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'unexpected terminal fixture permission' } })
          return
        }
        // No tool completion frame, even when the tool was approved.
        finish('end_turn')
        return
      }
      if (terminalCase === 'failed' || terminalCase === 'failed-with-answer') {
        sendText('I will check the fixture.')
        sendUpdate(sessionId, { ...toolCall, status: 'failed' })
        if (terminalCase === 'failed-with-answer') sendText('I could not read it; no changes were made.')
        finish('end_turn')
        return
      }
      if (terminalCase === 'nonzero-exit') {
        sendUpdate(sessionId, { ...toolCall, name: 'run_command', kind: 'execute', status: 'completed', rawOutput: { exit_code: 1 } })
        finish('end_turn')
        return
      }
      sendUpdate(sessionId, { ...toolCall, status: 'completed' })
      if (terminalCase !== 'end_turn') sendText('partial answer')
      finish(terminalCase === 'unknown' ? 'PRIVATE_UNRECOGNIZED_REASON' : terminalCase === 'missing' ? undefined : terminalCase)
      return
    }

    if (promptText.startsWith('DSH messages received during this turn')) {
      const messages = JSON.parse(promptText.slice(promptText.indexOf('\n') + 1))
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `FOLLOWUP[${sessionId}#${sess.turns};reads=${sess.midTurnReads ?? 0}]:${messages.map(({ source, text }) => `${source}=${text}`).join('|')}` },
      })
      if (messages.some(({ text }) => text === 'Follow-up must wait for cancellation')) {
        await new Promise(resolve => {
          activeTurns.set(sessionId, { cancel: () => {
            activeTurns.delete(sessionId)
            send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } })
            resolve()
          } })
        })
      } else {
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 25, outputTokens: 7 } } })
      }
      return
    }

    if (promptText.includes('MIDTURN_NATIVE') && !promptText.includes('DELEGATE_MCP_')) {
      sess.midTurnReads = (sess.midTurnReads ?? 0) + 1
      sendUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'midturn-native-read', name: 'read_file', kind: 'read', status: 'completed' })
      sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'NATIVE_COMPLETE|' } })
      if (promptText.includes('MIDTURN_NATIVE_ERROR')) {
        send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'native prompt failed after tool' } })
      } else {
        send({ jsonrpc: '2.0', id, result: { stopReason: promptText.includes('MIDTURN_NATIVE_ABORT') ? 'cancelled' : 'end_turn', usage: { inputTokens: 10, outputTokens: 3 } } })
      }
      return
    }

    if (promptText.includes('DELEGATE_MCP_')) {
      const httpMcp = (sess.mcpServers ?? []).find((s) => s && s.type === 'http' && typeof s.url === 'string')
      if (!httpMcp) {
        send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'No HTTP MCP server attached' } })
        return
      }
      const headers = { 'Content-Type': 'application/json' }
      for (const h of httpMcp.headers ?? []) {
        if (h && typeof h.name === 'string' && typeof h.value === 'string') headers[h.name] = h.value
      }
      const callMcp = async (rpcId, toolName, args) => {
        const res = await fetch(httpMcp.url, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: rpcId,
            method: 'tools/call',
            params: { name: toolName, arguments: args },
          }),
        })
        return await res.json()
      }

      if (promptText.includes('DELEGATE_MCP_LARGE_WRITE')) {
        const response = await callMcp(1, 'ops_write_file', { Path: 'notes', Content: '备'.repeat(2400) })
        sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: response.result?.content?.[0]?.text } })
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
        return
      }

      if (promptText.includes('DELEGATE_MCP_READ_IMAGE')) {
        const pending = callMcp(1, 'read_image', { file_path: '/fixture/not-host-io.png' })
        if (promptText.includes('PARALLEL')) await callMcp(2, 'ops_glob', { pattern: ['fixture'] })
        const response = await pending
        // Expose only this tiny synthetic receipt for the wire-level test.
        sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(response.result ?? response.error) } })
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
        return
      }

      const deliveryCase = /\bDELEGATE_MCP_TERMINAL_SEND:([\w-]+)/.exec(promptText)?.[1]
      if (deliveryCase) {
        const failNative = toolCallId => sendUpdate(sessionId, {
          sessionUpdate: 'tool_call', toolCallId, name: 'read_file', kind: 'read', status: 'failed',
        })
        if (deliveryCase === 'delivered' || deliveryCase === 'other-tool') failNative('before-delivery')
        if (deliveryCase === 'ordinary-completed') {
          // The peer's delegated wrapper never reports completion; the actual DSH tool receipt does.
          sendUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'delegated-wrapper',
            name: 'mcp_dsh-tools_ops_glob', kind: 'other', status: 'in_progress' })
        }
        const response = ['other-tool', 'ordinary-completed', 'unrelated-wrapper'].includes(deliveryCase)
          ? await callMcp(1, 'ops_glob', { pattern: ['fixture.txt'] })
          : await callMcp(1, 'send_message', { agent: 'fixture-recipient', message: 'offline delivery' })
        if (!response?.result || Boolean(response.result.isError) !== (deliveryCase === 'rejected')) {
          send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'unexpected terminal fixture receipt' } })
          return
        }
        if (deliveryCase === 'failed-after-delivery') failNative('after-delivery')
        if (deliveryCase === 'unrelated-wrapper') {
          // The successful ops_glob receipt cannot stand in for this later, distinct call.
          sendUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'later-wrapper',
            name: 'mcp_dsh-tools_send_message', kind: 'other', status: 'in_progress' })
        }
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
        return
      }

      if (promptText.includes('DELEGATE_MCP_WAIT_AGENT')) {
        if (promptText.includes('MIDTURN_NATIVE')) {
          sendUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'before-wait', name: 'update_steps', kind: 'other', status: 'completed' })
        }
        const wait = await callMcp(1, 'wait_agent', { timeout_ms: 1000 })
        const output = (r) => r?.result?.content?.map((c) => c.text) ?? [r?.error?.message ?? 'missing']
        let payload = output(wait)
        if (promptText.includes('PARALLEL_AFTER_WAIT')) {
          sendUpdate(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'More tools' } })
          const [a, b] = await Promise.all([callMcp(2, 'ops_glob', { pattern: ['a.ts'] }), callMcp(3, 'mnemon_recall', { query: 'prefs' })])
          payload = [...payload, ...output(a), ...output(b)]
        }
        sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `WAIT[${sessionId}#${sess.turns}]:${JSON.stringify(payload)}` } })
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
        return
      }

      if (promptText.includes('DELEGATE_MCP_EXECUTE_PROXY')) {
        const notify = () => sendUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'proxy',
          name: 'call_mcp_tool', title: 'MCP Tool local_agent_status', kind: 'execute', status: 'in_progress',
          rawInput: { Arguments: {}, ServerName: 'dsh-tools', ToolName: 'local_agent_status' } })
        const hostFirst = promptText.includes('HOST_FIRST')
        if (!hostFirst) notify()
        const response = await callMcp(1, 'local_agent_status', {})
        if (hostFirst) notify() // Deterministic: the host has already returned its receipt.
        sendUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'proxy', status: 'completed' })
        sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: response.result?.content?.[0]?.text } })
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
        return
      }

      if (promptText.includes('DELEGATE_MCP_SINGLE')) {
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Checking via DSH tool...' },
        })
        sendUpdate(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'mcp_tc_1',
          name: 'mcp_dsh-tools_ops_glob',
          title: 'Run mcp_dsh-tools_ops_glob',
          kind: 'other',
          status: 'in_progress',
          rawInput: { pattern: ['src/**/*.ts'] },
        })
        const resp = await callMcp(1, 'ops_glob', { pattern: ['src/**/*.ts'], toolSummary: 'List TS files' })
        const text = resp?.result?.content?.map((c) => c.text).join('\n') ?? resp?.error?.message ?? 'missing'
        const isErr = Boolean(resp?.result?.isError || resp?.error)
        sendUpdate(sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'mcp_tc_1',
          status: isErr ? 'failed' : 'completed',
          content: [{ type: 'content', content: { type: 'text', text } }],
        })
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `MCP_RESULT:${isErr ? 'ERR:' : 'OK:'}${text}` },
        })
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 } } })
        return
      }

      if (promptText.includes('DELEGATE_MCP_PARALLEL')) {
        sendUpdate(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'mcp_p1',
          name: 'mcp_dsh-tools_ops_glob',
          kind: 'other',
          status: 'in_progress',
          rawInput: { pattern: ['a.ts'] },
        })
        sendUpdate(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'mcp_p2',
          name: 'mcp_dsh-tools_mnemon_recall',
          kind: 'other',
          status: 'in_progress',
          rawInput: { query: 'prefs' },
        })
        const [r1, r2] = await Promise.all([
          callMcp(1, 'ops_glob', { pattern: ['a.ts'] }),
          callMcp(2, 'mnemon_recall', { query: 'prefs' }),
        ])
        const t1 = r1?.result?.content?.map((c) => c.text).join('\n') ?? ''
        const t2 = r2?.result?.content?.map((c) => c.text).join('\n') ?? ''
        sendUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'mcp_p1', status: 'completed' })
        sendUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'mcp_p2', status: 'completed' })
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `PARALLEL:${t1}|${t2}` },
        })
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
        return
      }

      // DELEGATE_MCP_MIXED: emits an unsettled MCP tool AND an unsettled native tool together,
      // then runs MCP FIRST before running/completing the native tool (serial agy executor case).
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'mcp_mix_1',
        name: 'mcp_dsh-tools_ops_glob',
        kind: 'other',
        status: 'in_progress',
        rawInput: { pattern: ['src/*.ts'] },
      })
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'native_mix_2',
        name: 'read_file',
        kind: 'read',
        status: 'in_progress',
        rawInput: { Path: 'src/index.ts' },
      })
      const mcpRes = await callMcp(1, 'ops_glob', { pattern: ['src/*.ts'] })
      const mcpText = mcpRes?.result?.content?.map((c) => c.text).join('\n') ?? ''
      sendUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'mcp_mix_1', status: 'completed' })
      // Only AFTER MCP completes does the native tool complete (would deadlock if mirror ran in same or earlier step!)
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'native_mix_2',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'export const ok = true' } }],
      })
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `MIXED_DONE:${mcpText}` },
      })
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
      return
    }

    if (promptText.includes('EMIT_DYNAMIC_UPDATES')) {
      for (const opt of sess.configOptions) {
        if (opt.id === 'model') opt.currentValue = 'claude-sonnet-5-5'
        if (opt.id === 'thought_level') opt.currentValue = 'high'
      }
      saveDiskSession(sessionId, sess)
      sendUpdate(sessionId, {
        sessionUpdate: 'session_info_update',
        title: '\u001b[32m重构登录模块\u001b[0m',
      })
      sendUpdate(sessionId, {
        sessionUpdate: 'config_option_update',
        configOptions: sess.configOptions,
      })
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Dynamic updates pushed.' },
      })
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
      return
    }

    if (promptText.includes('APPROVAL_EXIT')) {
      const toolCall = { sessionUpdate: 'tool_call', toolCallId: 'approval-tool', kind: 'execute',
        name: 'run_command', status: 'pending', rawInput: { CommandLine: 'test command' } }
      sendUpdate(sessionId, toolCall)
      const decision = await requestClient('session/request_permission', {
        sessionId, toolCall,
        options: [{ kind: 'allow_once', optionId: 'allow', name: 'Allow once' }],
      })
      if (decision.outcome.optionId === 'allow') {
        appendFileSync('executions', 'executed\n')
        if (promptText.includes('AFTER_GRANT')) process.kill(process.pid, 'SIGTERM')
      }
      sendUpdate(sessionId, { ...toolCall, sessionUpdate: 'tool_call_update', status: 'completed' })
      sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: promptText } })
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
      return
    }

    if (promptText.includes('SLOW_CANCEL')) {
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'working...' },
      })
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          activeTurns.delete(sessionId)
          send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
          resolve()
        }, 10_000)
        activeTurns.set(sessionId, {
          cancel: () => {
            clearTimeout(timer)
            activeTurns.delete(sessionId)
            send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } })
            resolve()
          },
        })
      })
      return
    }

    if (promptText.includes('USAGE_ACROSS_TOOLS')) {
      const calls = [
        { input_tokens: 80, cache_read_tokens: 3920, cache_write_tokens: 0, output_tokens: 40 },
        { input_tokens: 120, cache_read_tokens: 4780, cache_write_tokens: 100, output_tokens: 50 },
        { input_tokens: 20, cache_read_tokens: 5970, cache_write_tokens: 10, output_tokens: 60 },
      ]
      for (const [index, call] of calls.entries()) {
        writeTranscript(sessionId, { step_index: index + 1, type: 'PLANNER_RESPONSE', status: 'DONE', ...call })
        const used = call.input_tokens + call.cache_read_tokens + call.cache_write_tokens
        sendUpdate(sessionId, { sessionUpdate: 'usage_update', used, size: 65536 })
        if (index === 2) break

        const toolCall = { sessionUpdate: 'tool_call', toolCallId: `usage-tool-${index}`, name: 'read_file', kind: 'read', status: 'pending' }
        sendUpdate(sessionId, toolCall)
        // Wait for the test to acknowledge the tool span before sending the next call's occupancy.
        await requestClient('session/request_permission', {
          sessionId, toolCall, options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }],
        })
        const failed = index === 1 && promptText.includes('error')
        const cancelled = index === 1 && promptText.includes('cancelled')
        sendUpdate(sessionId, { ...toolCall, sessionUpdate: 'tool_call_update', status: failed || cancelled ? 'failed' : 'completed' })
        if (failed) {
          send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'usage fixture tool failed' } })
          return
        }
        if (cancelled) {
          send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } })
          return
        }
      }
      const usage = { inputTokens: 220, cachedReadTokens: 14670, cachedWriteTokens: 110, outputTokens: 150 }
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', ...(promptText.includes('no-usage') ? {} : { usage }) } })
      return
    }

    if (promptText.includes('USE_TOOL')) {
      writeTranscript(sessionId, { step_index: 0, type: 'USER_INPUT', status: 'DONE' })
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Let me run a command.' },
      })
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Running check...' },
      })
      // Model call #1 (cold) finished and asked for the tool.
      writeTranscript(sessionId, { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 300, cache_read_tokens: 0, output_tokens: 40 })
      sendUpdate(sessionId, {
        sessionUpdate: 'usage_update',
        used: 320,
        size: 65536,
      })

      const permRes = await requestClient('session/request_permission', {
        sessionId,
        toolCall: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc_1',
          name: 'run_command',
          kind: 'execute',
          status: 'pending',
          rawInput: { CommandLine: 'echo hello', Cwd: '/tmp' },
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
        ],
      })

      const allowed = permRes?.outcome?.outcome === 'selected' && permRes.outcome.optionId === 'allow_once'
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc_1',
        name: 'run_command',
        kind: 'execute',
        title: 'Run echo',
        status: allowed ? 'completed' : 'failed',
        rawInput: { CommandLine: 'echo hello', Cwd: '/tmp' },
        rawOutput: allowed
          ? { output: 'hello\n', exit_code: 0 }
          : { output: 'Permission denied', exit_code: 1 },
        content: [{ type: 'content', content: { type: 'text', text: allowed ? 'hello\n' : 'Permission denied' } }],
      })

      // Short tick so the adapter can emit span 1 while background turn continues
      await new Promise((r) => setTimeout(r, 20))

      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: allowed ? 'Command succeeded with hello.' : 'Command was denied.' },
      })
      // Model call #2 reused the cached prefix.
      writeTranscript(sessionId, { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 20, cache_read_tokens: 330, output_tokens: 60 })

      send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: 'end_turn',
          usage: {
            inputTokens: 500,
            cachedReadTokens: 400,
            cachedWriteTokens: 100,
            outputTokens: 150,
            thoughtTokens: 120,
            totalTokens: 1150,
          },
        },
      })
      return
    }

    if (promptText.includes('MIRROR_EDIT_SIZE')) {
      const large = !promptText.includes('SMALL')
      const rawInput = { Path: 'notes', Edits: [
        { Target: 'old', Replacement: large ? '备'.repeat(2400) : 'new', StartLine: 9 },
        { Target: 'delete', Replacement: '' },
      ] }
      sendUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tc_edit_size', name: 'edit_file', kind: 'edit',
        title: large ? '备'.repeat(2400) : 'Edit notes', rawInput, status: 'in_progress', locations: [{ path: 'notes', line: 9 }] })
      sendUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tc_edit_size', status: 'completed',
        content: [{ type: 'diff', path: 'notes', oldText: 'old', newText: 'actual' }], rawOutput: 'edit receipt' })
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
      return
    }

    if (promptText.includes('LIVE_TOOL_INCREMENTAL')) {
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc_live',
        name: 'run_command',
        kind: 'execute',
        title: 'Run live echo',
        status: 'in_progress',
        rawInput: { CommandLine: 'echo live', Cwd: '/tmp' },
      })
      await new Promise((r) => setTimeout(r, 80))
      // Deliberately omit name/kind/title/rawInput on completion frame to verify incremental merge
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc_live',
        status: 'completed',
        rawOutput: { output: 'live ok\n', exit_code: 0 },
        content: [{ type: 'content', content: { type: 'text', text: 'live ok\n' } }],
      })
      await new Promise((r) => setTimeout(r, 20))
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Live tool finished.' },
      })
      send({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } },
      })
      return
    }

    if (promptText.includes('EMPTY_PLACEHOLDER_TOOL')) {
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc_empty',
        status: 'in_progress',
      })
      await new Promise((r) => setTimeout(r, 60))
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc_empty',
        name: 'run_command',
        kind: 'execute',
        title: 'Late metadata',
        status: 'completed',
        rawInput: { CommandLine: 'echo late', Cwd: '/work' },
        rawOutput: { output: 'late\n', exit_code: 0 },
      })
      await new Promise((r) => setTimeout(r, 20))
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Placeholder done.' },
      })
      send({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn' },
      })
      return
    }

    if (promptText.includes('SLOW_TOOL_CANCEL')) {
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc_slow',
        name: 'run_command',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { CommandLine: 'sleep 10', Cwd: '/tmp' },
      })
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          activeTurns.delete(sessionId)
          send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
          resolve()
        }, 10_000)
        activeTurns.set(sessionId, {
          cancel: () => {
            clearTimeout(timer)
            activeTurns.delete(sessionId)
            send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } })
            resolve()
          },
        })
      })
      return
    }

    if (promptText.includes('PARALLEL_TOOLS')) {
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc_p1',
        name: 'read_file',
        kind: 'read',
        status: 'in_progress',
        rawInput: { Path: 'a.ts' },
      })
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc_p2',
        name: 'read_file',
        kind: 'read',
        status: 'in_progress',
        rawInput: { Path: 'b.ts' },
      })
      await new Promise((r) => setTimeout(r, 50))
      // Complete out of order: tc_p2 first, then tc_p1
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc_p2',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'const b = 2' } }],
      })
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc_p1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'const a = 1' } }],
      })
      await new Promise((r) => setTimeout(r, 20))
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Both parallel tools done.' },
      })
      send({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 15, totalTokens: 95 } },
      })
      return
    }

    if (promptText.includes('AUX_TRY_TOOL')) {
      const modeOpt = sess.configOptions.find((o) => o.id === 'mode')
      const currentMode = modeOpt?.currentValue ?? ''
      const readPerm = await requestClient('session/request_permission', {
        sessionId,
        toolCall: { sessionUpdate: 'tool_call_update', toolCallId: 'aux_r', name: 'read_file', kind: 'read', status: 'pending' },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
        ],
      })
      const execPerm = await requestClient('session/request_permission', {
        sessionId,
        toolCall: { sessionUpdate: 'tool_call_update', toolCallId: 'aux_e', name: 'run_command', kind: 'execute', status: 'pending' },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
        ],
      })
      const readAllowed = readPerm?.outcome?.outcome === 'selected' && readPerm.outcome.optionId === 'allow_once'
      const execAllowed = execPerm?.outcome?.outcome === 'selected' && execPerm.outcome.optionId === 'allow_once'
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: `AUX_MODE=${currentMode}|READ=${readAllowed}|EXEC=${execAllowed}|SYS=${sess.systemAppend ? 'META' : 'NONE'}`,
        },
      })
      send({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 } },
      })
      return
    }

    if (promptText.includes('ECHO_SYSTEM')) {
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: `SYS=${sess.systemAppend ?? 'NONE'}||PROMPT=${promptText}`,
        },
      })
      send({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 } },
      })
      return
    }

    if (promptText.includes('RPC_ERR_RECOVERABLE')) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32001, message: 'Recoverable application refusal' },
      })
      return
    }

    if (promptText.includes('STDERR_NOISE_OK')) {
      process.stderr.write('OLD_TURN_STDERR_NOISE_MARKER\n')
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'noisy turn ok' },
      })
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
      return
    }

    if (promptText.includes('TIMEOUT_SILENT')) {
      return
    }

    if (promptText.includes('CRASH_WITH_TURN_STDERR')) {
      process.stderr.write('CURRENT_TURN_CRASH_MARKER\n')
      process.exit(1)
    }

    if (promptText.includes('TIMEOUT_NEVER_REPLY')) {
      process.stderr.write('Authorization: Bearer super_secret_token_999\nupstream slow hang\n')
      return
    }

    if (promptText.includes('CRASH_BEFORE_OUTPUT')) {
      const f = process.env.FAKE_CRASH_COUNTER_FILE
      let shouldCrash = true
      if (f) {
        const n = existsSync(f) ? Number(readFileSync(f, 'utf8')) : 0
        writeFileSync(f, String(n + 1))
        if (n >= 1 && process.env.FAKE_CRASH_ALWAYS !== '1') shouldCrash = false
      }
      if (shouldCrash) {
        if (promptText.includes('DURING_REASONING')) {
          sendUpdate(sessionId, { sessionUpdate: 'usage_update', used: 50, size: 1000 })
          sendUpdate(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking' } })
          if (promptText.includes('ANSWER_STARTED')) {
            sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Partial answer' } })
          }
          await new Promise(resolve => setTimeout(resolve, 10))
          process.kill(process.pid, 'SIGTERM')
          return
        }
        process.stderr.write('GOOGLE_API_KEY=AIzaSySecretKey1234567890123456789\nfatal peer crash\n')
        process.exit(1)
      }
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `RECOVERED:${promptText}` },
      })
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
      return
    }

    if (promptText.includes('EXIT_IDLE_SOON')) {
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'bye soon' },
      })
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
      setTimeout(() => process.exit(1), 40)
      return
    }

    if (process.env.FAKE_FORCE_VERIFY_PROMPT === '1') {
      send({
        jsonrpc: '2.0',
        id,
        error: {
          code: 403,
          message:
            process.env.FAKE_FORCE_VERIFY_MESSAGE ||
            'HTTP 403 VALIDATION_REQUIRED: Verify your account to continue at https://accounts.google.com/signin/v2?token=secret',
        },
      })
      return
    }

    if (process.env.FAKE_FORCE_TOS === '1') {
      send({
        jsonrpc: '2.0',
        id,
        error: {
          code: 403,
          message:
            process.env.FAKE_FORCE_TOS_MESSAGE ||
            'HTTP 403 TOS_VIOLATION: account suspended due to terms of service violation (quota 429 revoked)',
        },
      })
      return
    }

    if (process.env.FAKE_FORCE_429 === '1') {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32029, message: 'HTTP 429 RESOURCE_EXHAUSTED: quota exceeded for account' },
      })
      return
    }

    if (promptText.includes('INLINE_GEO_400')) {
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: '\n⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n',
        },
      })
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
      return
    }

    if (process.env.FAKE_FORCE_GEO_400 === '1' || promptText.includes('FORCE_GEO_400')) {
      send({
        jsonrpc: '2.0',
        id,
        error: {
          code: 400,
          message: 'FAILED_PRECONDITION (code 400): User location is not supported for the API use.',
        },
      })
      return
    }

    // Default multi-turn echo
    const acctPrefix = process.env.FAKE_ACCOUNT_TAG ? `<${process.env.FAKE_ACCOUNT_TAG}> ` : ''
    const modelPrefix = process.env.FAKE_ECHO_MODEL === '1'
      ? `model=${sess.configOptions?.find(opt => opt.id === 'model')?.currentValue} ` : ''
    sendUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `${acctPrefix}[${sessionId}#${sess.turns}] ${modelPrefix}${promptText}` },
    })
    send({
      jsonrpc: '2.0',
      id,
      result: {
        stopReason: 'end_turn',
        usage: {
          // Real agy semantics: inputTokens is the uncached prompt only.
          inputTokens: sess.turns > 1 ? 200 : 500,
          cachedReadTokens: sess.turns > 1 ? 300 : 0,
          outputTokens: 25,
          totalTokens: 525,
        },
      },
    })
    return
  }

  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
}
