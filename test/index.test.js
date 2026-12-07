import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'

const reaCommand = process.env.REA_COMMAND || join(homedir(), '.local/bin/rea')
const hasRea = existsSync(reaCommand)

async function composition() {
  const tools = new Map()
  const disposers = []
  const ctx = {
    logger: { warn() {}, info() {} },
    effect(factory) {
      const disposer = factory()
      disposers.push(disposer)
      return disposer
    },
    tools: {
      register(tool) {
        assert.equal(tools.has(tool.name), false, `duplicate ${tool.name}`)
        tools.set(tool.name, tool)
      },
    },
  }
  await apply(ctx)
  return { tools, disposers }
}

test('registers the curated REA surface and starts the MCP provider', { skip: !hasRea }, async () => {
  const { tools, disposers } = await composition()
  assert.ok(tools.has('rea_inspect_capabilities'))
  assert.ok(tools.has('rea_inspect_android_package'), [...tools.keys()].join('\n'))
  assert.ok(tools.has('rea_inspect_android_method'))
  assert.ok(tools.has('rea_list_adb_devices'))
  assert.ok(tools.size >= 15)
  for (const dispose of disposers) dispose()
})

test('capability probe reports the live curated set', { skip: !hasRea }, async () => {
  const { tools, disposers } = await composition()
  const signal = new AbortController().signal
  const result = await tools.get('rea_inspect_capabilities').execute({}, { signal })
  assert.equal(result.ready, true)
  assert.ok(result.curated.includes('inspect_android_package'))
  assert.ok(result.adb_probe)
  for (const dispose of disposers) dispose()
})
