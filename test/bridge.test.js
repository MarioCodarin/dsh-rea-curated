import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'

import { ReaBridge } from '../bridge.js'

const tools = [{ name: 'inspect_adb_client', description: 'fake ADB inspection' }]

function deferred() {
  let resolve
  const promise = new Promise((res) => {
    resolve = res
  })
  return { promise, resolve }
}

class FakeProcess extends EventEmitter {
  constructor(onWrite) {
    super()
    this.killed = false
    this.messages = []
    this.stdout = new EventEmitter()
    this.stdout.setEncoding = () => {}
    this.stderr = new EventEmitter()
    this.stderr.setEncoding = () => {}
    this.stdin = {
      writable: true,
      write: (line) => {
        const message = JSON.parse(line)
        this.messages.push(message)
        onWrite(this, message)
      },
    }
  }

  respond(id, result) {
    this.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
  }

  fail(id, message) {
    this.stdout.emit('data', `${JSON.stringify({
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message },
    })}\n`)
  }

  kill() {
    this.killed = true
    this.stdin.writable = false
    return true
  }
}

function fakeBridge(onWrite) {
  const processes = []
  const bridge = new ReaBridge({
    command: 'fake-rea',
    requestTimeoutMs: 1000,
    spawn: () => {
      const child = new FakeProcess(onWrite)
      processes.push(child)
      return child
    },
  })
  return { bridge, processes }
}

function readyResponse(child, message) {
  if (message.id === undefined) return
  if (message.method === 'initialize') {
    child.respond(message.id, { protocolVersion: '2024-11-05', capabilities: {} })
  } else if (message.method === 'tools/list') {
    child.respond(message.id, { tools })
  } else if (message.method === 'tools/call') {
    child.respond(message.id, {
      content: [{ type: 'text', text: 'fake tool result' }],
    })
  }
}

test('initialize failure cleans up and a later start retries successfully', async (t) => {
  let failInitialization = true
  const { bridge, processes } = fakeBridge((child, message) => {
    if (failInitialization && message.method === 'initialize') {
      child.fail(message.id, 'initialize failed')
      return
    }
    readyResponse(child, message)
  })
  t.after(() => bridge.dispose())

  await assert.rejects(bridge.start(), /initialize failed/)
  assert.equal(bridge.initialized, false)
  assert.equal(bridge.process, null)
  assert.deepEqual(bridge.tools, [])
  assert.equal(bridge.pending.size, 0)
  assert.equal(processes[0].killed, true)

  failInitialization = false
  await bridge.start()
  assert.equal(bridge.initialized, true)
  assert.equal(processes.length, 2)
  assert.equal(bridge.curated().length, 1)
})

test('tools/list failure is not ready, cleans up, and can be retried', async (t) => {
  let failList = true
  let initializedAtList
  const { bridge, processes } = fakeBridge((child, message) => {
    if (message.method === 'tools/list') initializedAtList = bridge.initialized
    if (failList && message.method === 'tools/list') {
      child.fail(message.id, 'tools/list failed')
      return
    }
    readyResponse(child, message)
  })
  t.after(() => bridge.dispose())

  await assert.rejects(bridge.start(), /tools\/list failed/)
  assert.equal(initializedAtList, false)
  assert.equal(bridge.initialized, false)
  assert.equal(bridge.process, null)
  assert.deepEqual(bridge.tools, [])
  assert.equal(bridge.pending.size, 0)
  assert.equal(processes[0].killed, true)

  failList = false
  await bridge.start()
  assert.equal(bridge.initialized, true)
  assert.equal(processes.length, 2)
  assert.equal(bridge.curated().length, 1)
})

test('concurrent start and tool calls share one initialization', async (t) => {
  const initializeSeen = deferred()
  const requests = []
  let initializeRequest
  const { bridge, processes } = fakeBridge((child, message) => {
    requests.push(message)
    if (message.method === 'initialize') {
      initializeRequest = message
      initializeSeen.resolve()
      return
    }
    readyResponse(child, message)
  })
  t.after(() => bridge.dispose())

  const first = bridge.start()
  const second = bridge.start()
  const toolCall = bridge.callTool('inspect_adb_client', {})
  assert.strictEqual(second, first)

  await initializeSeen.promise
  assert.equal(processes.length, 1)
  assert.equal(bridge.initialized, false)
  assert.equal(requests.filter((message) => message.method === 'initialize').length, 1)

  processes[0].respond(initializeRequest.id, {
    protocolVersion: '2024-11-05',
    capabilities: {},
  })
  await Promise.all([first, second])
  assert.equal(await toolCall, 'fake tool result')
  assert.equal(bridge.initialized, true)
  assert.equal(processes.length, 1)
  assert.equal(requests.filter((message) => message.method === 'tools/list').length, 1)
})

test('MCP result.isError rejects the tool call with the server detail', async (t) => {
  const { bridge } = fakeBridge((child, message) => {
    if (message.method === 'tools/call') {
      child.respond(message.id, {
        isError: true,
        content: [{ type: 'text', text: 'simulated tool failure' }],
      })
      return
    }
    readyResponse(child, message)
  })
  t.after(() => bridge.dispose())

  await bridge.start()
  await assert.rejects(
    bridge.callTool('inspect_adb_client', {}),
    /REA MCP returned an error: simulated tool failure/,
  )
  assert.equal(bridge.pending.size, 0)
})

test('cancellation still sends notifications/cancelled and cleanup kills the process', async (t) => {
  const callSeen = deferred()
  const { bridge, processes } = fakeBridge((child, message) => {
    if (message.method === 'tools/call') {
      callSeen.resolve()
      return
    }
    readyResponse(child, message)
  })
  t.after(() => bridge.dispose())

  await bridge.start()
  const controller = new AbortController()
  const pending = bridge.callTool('inspect_adb_client', {}, controller.signal)
  await callSeen.promise
  controller.abort(new Error('cancelled by test'))
  await assert.rejects(pending, /cancelled by test/)

  const child = processes[0]
  assert.ok(child.messages.some((message) =>
    message.method === 'notifications/cancelled' && message.params.reason === 'aborted'
  ))
  bridge.dispose()
  assert.equal(child.killed, true)
  assert.equal(bridge.initialized, false)
  assert.equal(bridge.pending.size, 0)
})
