import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const CURATED_TOOLS = [
  'inspect_android_package',
  'search_android_classes',
  'inspect_android_class',
  'inspect_android_method',
  'trace_android_references',
  'decode_android_resources',
  'inspect_apktool_client',
  'inspect_adb_client',
  'list_adb_devices',
  'inspect_adb_package',
  'read_adb_logcat',
  'capture_adb_screen',
  'list_adb_processes',
  'inspect_native_load_image',
  'inspect_native_instruction',
  'resolve_native_call_targets',
  'binary_overview',
  'analyze_function',
  'get_evidence_bundle',
]

const HOME = homedir()

// Defaults are home-relative, never a specific user's absolute path; every value is
// overridable through the environment.
const DEFAULT_ENV = {
  JAVA_HOME: process.env.JAVA_HOME || '/opt/homebrew/opt/openjdk',
  REA_JADX_MCP_JAR:
    process.env.REA_JADX_MCP_JAR || join(HOME, 'tools/rea/jadx-headless-mcp-0.7.1-all.jar'),
  REA_ADB_PATH: process.env.REA_ADB_PATH || '/opt/homebrew/bin/adb',
}

function requireEnv(name, value, hint) {
  if (!value) {
    throw new Error(`${name} is required: ${hint}`)
  }
  return value
}

function mcpResultError(result) {
  const text = (result.content || [])
    .filter((item) => item.type === 'text')
    .map((item) => item.text)
    .join('\n')
  return new Error(`REA MCP returned an error: ${text || JSON.stringify(result)}`)
}

export class ReaBridge {
  constructor({
    command,
    args = ['mcp'],
    env = {},
    requestTimeoutMs = 120000,
    spawn: spawnProcess = spawn,
  } = {}) {
    this.command = command || process.env.REA_COMMAND || join(HOME, '.local/bin/rea')
    this.args = args
    this.env = { ...process.env, ...DEFAULT_ENV, ...env }
    this.requestTimeoutMs = requestTimeoutMs
    this.spawn = spawnProcess
    this.process = null
    this.starting = null
    this.pending = new Map()
    this.nextId = 1
    this.buffer = ''
    this.initialized = false
    this.tools = []
  }

  start() {
    if (this.initialized && this.process && !this.process.killed) return Promise.resolve()
    if (this.starting) return this.starting
    this.starting = this.#start()
    return this.starting
  }

  async #start() {
    try {
      const command = requireEnv(
        'REA_COMMAND',
        this.command,
        'set REA_COMMAND to the `rea` executable path',
      )
      const child = this.spawn(command, this.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: this.env,
        windowsHide: true,
      })
      this.process = child
      this.buffer = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        if (this.process === child) this.#onData(chunk)
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', () => {})
      child.on('close', (code) => {
        if (this.process !== child) return
        this.#reset(new Error(`REA MCP exited with code ${code}`))
      })
      child.on('error', (error) => {
        if (this.process === child) this.#reset(error)
      })

      await this.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'dsh-rea-curated', version: '0.1.0' },
      })
      this.#notify('notifications/initialized', {})
      const listed = await this.request('tools/list', {})
      this.tools = listed.tools || []
      this.initialized = true
    } catch (error) {
      this.#reset(error)
      throw error
    } finally {
      this.starting = null
    }
  }

  #onData(chunk) {
    this.buffer += chunk
    const lines = this.buffer.split('\n')
    this.buffer = lines.pop() || ''
    for (const line of lines) {
      if (!line.trim()) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      if (message.id === undefined) continue
      const pending = this.pending.get(message.id)
      if (!pending) continue
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      pending.signal?.removeEventListener('abort', pending.abort)
      if (message.error) pending.reject(new Error(message.error.message || 'REA error'))
      else if (message.result?.isError) pending.reject(mcpResultError(message.result))
      else pending.resolve(message.result)
    }
  }

  #write(payload) {
    if (!this.process || !this.process.stdin.writable) {
      throw new Error('REA MCP process is not running')
    }
    this.process.stdin.write(JSON.stringify(payload) + '\n')
  }

  #notify(method, params) {
    this.#write({ jsonrpc: '2.0', method, params })
  }

  request(method, params, signal, timeoutMs = this.requestTimeoutMs) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason || new Error('aborted'))
        return
      }
      const id = this.nextId++
      const abort = () => {
        const pending = this.pending.get(id)
        if (!pending) return
        this.pending.delete(id)
        clearTimeout(pending.timer)
        try {
          this.#notify('notifications/cancelled', { requestId: id, reason: 'aborted' })
        } catch {
          // The process may already be gone.
        }
        reject(signal.reason || new Error('aborted'))
      }
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        signal?.removeEventListener('abort', abort)
        reject(new Error(`REA request timed out: ${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, signal, abort })
      signal?.addEventListener('abort', abort, { once: true })
      try {
        this.#write({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        signal?.removeEventListener('abort', abort)
        reject(error)
      }
    })
  }

  async callTool(name, args, signal) {
    if (!this.initialized) await this.start()
    const result = await this.request('tools/call', { name, arguments: args }, signal)
    if (result?.isError) throw mcpResultError(result)
    const text = (result?.content || [])
      .filter((item) => item.type === 'text')
      .map((item) => item.text)
      .join('\n')
    return text || JSON.stringify(result, null, 2)
  }

  curated(explicit = CURATED_TOOLS) {
    const allowed = new Set(explicit)
    return this.tools.filter((tool) => allowed.has(tool.name))
  }

  #failAll(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.signal?.removeEventListener('abort', pending.abort)
      pending.reject(error)
    }
    this.pending.clear()
  }

  #reset(error) {
    const child = this.process
    this.process = null
    this.buffer = ''
    this.initialized = false
    this.tools = []
    this.#failAll(error)
    if (child && !child.killed) {
      try {
        child.kill()
      } catch {
        // Best-effort process cleanup.
      }
    }
  }

  dispose() {
    this.#reset(new Error('REA bridge disposed'))
  }
}
