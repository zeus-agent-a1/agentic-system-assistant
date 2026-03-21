/**
 * Mission Control Sync — Synchronizes ClaudeClaw agent state with
 * Mission Control's REST API (heartbeats, status updates, token usage).
 *
 * This bridges the gap between gateway WebSocket events (which MC uses
 * for live feed) and the agent database (which MC uses for the Agents page).
 */

export interface MCSyncConfig {
  mcUrl: string
  mcApiKey: string
  agents: Array<{ name: string; port: number }>
  claudeMemUrl?: string
  intervalMs?: number
}

export interface MCSyncHandle {
  stop: () => void
}

interface AgentState {
  status: 'online' | 'offline' | 'busy' | 'idle'
  lastActivity?: string
  model?: string
  inputTokens?: number
  outputTokens?: number
}

async function fetchJson(url: string, timeoutMs = 3000): Promise<any> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: controller.signal })
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

async function mcPost(mcUrl: string, apiKey: string, path: string, body: any): Promise<boolean> {
  try {
    const res = await fetch(`${mcUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
      },
      body: JSON.stringify(body),
    })
    return res.ok
  } catch {
    return false
  }
}

async function mcGet(mcUrl: string, apiKey: string, path: string): Promise<any> {
  try {
    const res = await fetch(`${mcUrl}${path}`, {
      headers: { 'x-api-key': apiKey },
    })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

function isRunningHeartbeat(line: string): boolean {
  return /Running:\s*heartbeat/i.test(line)
}

function isDoneHeartbeat(line: string): boolean {
  return /Done:\s*heartbeat/i.test(line)
}

async function getAgentState(port: number): Promise<AgentState> {
  try {
    const state = await fetchJson(`http://127.0.0.1:${port}/api/state`)
    if (!state.daemon?.running) return { status: 'offline' }

    // Parse daemon log for activity detection
    let status: AgentState['status'] = 'online'
    try {
      const { daemonLog } = await fetchJson(`http://127.0.0.1:${port}/api/logs?tail=5`)
      if (Array.isArray(daemonLog)) {
        let lastRunning = -1
        let lastDone = -1
        for (let i = 0; i < daemonLog.length; i++) {
          if (isRunningHeartbeat(daemonLog[i])) lastRunning = i
          if (isDoneHeartbeat(daemonLog[i])) lastDone = i
        }
        if (lastRunning > lastDone) {
          status = 'busy'
        } else {
          const lastUsed = state.session?.lastUsedAt
            ? new Date(state.session.lastUsedAt).getTime()
            : 0
          status = (Date.now() - lastUsed) < 5 * 60 * 1000 ? 'idle' : 'online'
        }
      }
    } catch {}

    return {
      status,
      lastActivity: state.session?.lastUsedAt || new Date().toISOString(),
      model: 'claude-sonnet-4-5',
    }
  } catch {
    return { status: 'offline' }
  }
}

async function syncAgents(config: MCSyncConfig): Promise<void> {
  for (const agent of config.agents) {
    const state = await getAgentState(agent.port)

    // Send heartbeat to MC — this updates last_seen and status
    const heartbeatBody: any = {
      status: state.status,
      last_activity: state.lastActivity || `Agent ${agent.name} ${state.status}`,
    }

    // Add token usage if available
    if (state.model) {
      heartbeatBody.token_usage = {
        model: state.model,
        inputTokens: state.inputTokens || 0,
        outputTokens: state.outputTokens || 0,
      }
    }

    const ok = await mcPost(
      config.mcUrl,
      config.mcApiKey,
      `/api/agents/${agent.name}/heartbeat`,
      heartbeatBody
    )

    if (!ok) {
      // Agent might not be registered yet — try to check
      const existing = await mcGet(config.mcUrl, config.mcApiKey, `/api/agents`)
      if (existing?.agents) {
        const found = existing.agents.find((a: any) =>
          a.name === agent.name || a.name === agent.name.toLowerCase()
        )
        if (!found) {
          console.log(`[MC-SYNC] Agent ${agent.name} not found in MC, skipping heartbeat`)
        }
      }
    }
  }

  // Sync claude-mem status
  if (config.claudeMemUrl) {
    try {
      await fetchJson(`${config.claudeMemUrl}/health`)
      await mcPost(config.mcUrl, config.mcApiKey, `/api/agents/claude-mem/heartbeat`, {
        status: 'online',
        last_activity: 'claude-mem worker healthy',
      })
    } catch {}
  }
}

export function startMCSync(config: MCSyncConfig): MCSyncHandle {
  const intervalMs = config.intervalMs ?? 10000

  // Initial sync after 2s
  setTimeout(() => syncAgents(config), 2000)

  // Recurring
  const timer = setInterval(() => syncAgents(config), intervalMs)

  console.log(`[MC-SYNC] Syncing ${config.agents.length} agents to MC at ${config.mcUrl} every ${intervalMs / 1000}s`)

  return {
    stop() {
      clearInterval(timer)
    },
  }
}
