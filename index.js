import { defineTool } from '@deepseek-ai/dsh-tools'

import { CURATED_TOOLS, ReaBridge } from './bridge.js'

export const name = 'rea-curated'
export const inject = ['tools']

export async function apply(ctx, config = {}) {
  const bridge = new ReaBridge({
    requestTimeoutMs: config.requestTimeoutMs,
  })
  ctx.effect(() => () => bridge.dispose())

  try {
    await bridge.start()
  } catch (error) {
    ctx.logger?.warn?.(`REA bridge did not start: ${error.message}`)
  }

  ctx.tools.register(defineTool({
    name: 'rea_inspect_capabilities',
    description:
      'Start or inspect the local REA MCP bridge and list which curated reverse-engineering tools ' +
      'and providers are actually available. Call this before assuming a capability is missing.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(_args, exec) {
      if (!bridge.initialized) await bridge.start()
      const tools = bridge.curated(config.tools || CURATED_TOOLS)
      let doctor = null
      try {
        doctor = await bridge.callTool('inspect_adb_client', {}, exec.signal)
      } catch (error) {
        doctor = String(error.message || error)
      }
      return {
        ready: bridge.initialized,
        curated: tools.map((tool) => tool.name),
        requested: config.tools || CURATED_TOOLS,
        count: tools.length,
        adb_probe: doctor,
      }
    },
  }))

  if (!bridge.initialized) return
  for (const tool of bridge.curated(config.tools || CURATED_TOOLS)) {
    ctx.tools.register({
      name: `rea_${tool.name}`,
      description: `[REA] ${tool.description || tool.name}`,
      parameters: tool.inputSchema || {
        type: 'object',
        properties: {},
        additionalProperties: true,
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        return bridge.callTool(tool.name, args, exec.signal)
      },
    })
  }
}
