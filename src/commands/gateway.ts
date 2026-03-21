/**
 * ClaudeClaw CLI command: gateway
 *
 * Starts a centralized WebSocket gateway that polls multiple ClaudeClaw
 * daemon instances and speaks the Mission Control (OpenClaw v3) protocol.
 *
 * Usage:
 *   claudeclaw gateway --port 18789 --agents zeus:4632,chronicle:4633,jade:4634
 */

import { startGatewayServer } from '../gateway/server'

interface GatewayArgs {
  port?: string
  agents?: string
  claudeMemUrl?: string
  mcUrl?: string
  mcApiKey?: string
}

function parseAgents(raw: string): Array<{ name: string; port: number; heartbeatMinutes: number }> {
  return raw.split(',').map((entry) => {
    const [name, portStr] = entry.trim().split(':')
    if (!name || !portStr) {
      throw new Error(`Invalid agent format: "${entry}". Expected "name:port"`)
    }
    return {
      name,
      port: parseInt(portStr, 10),
      heartbeatMinutes: 30, // Default, could be configurable
    }
  })
}

export async function runGateway(args: GatewayArgs): Promise<void> {
  const port = parseInt(args.port || process.env.GATEWAY_PORT || '18789', 10)
  const agentsRaw = args.agents || process.env.GATEWAY_AGENTS || ''
  const claudeMemUrl = args.claudeMemUrl || process.env.CLAUDE_MEM_URL || undefined
  const mcUrl = args.mcUrl || process.env.MC_URL || undefined
  const mcApiKey = args.mcApiKey || process.env.MC_API_KEY || undefined

  if (!agentsRaw) {
    console.error('Error: --agents required (e.g., zeus:4632,chronicle:4633,jade:4634)')
    console.error('  Or set GATEWAY_AGENTS environment variable')
    process.exit(1)
  }

  const agents = parseAgents(agentsRaw)

  const handle = startGatewayServer({
    port,
    agents,
    claudeMemUrl,
    mcUrl,
    mcApiKey,
  })

  // Graceful shutdown
  const shutdown = () => {
    handle.stop()
    process.exit(0)
  }

  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)

  // Keep alive
  console.log(`[GATEWAY] Press Ctrl+C to stop`)
}
