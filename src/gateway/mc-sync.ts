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
  /** Map of agent name → MC numeric ID (populated after first sync) */
  getAgentIds: () => Map<string, number>
  /** Get cached session token data per agent */
  getSessionTokens: () => Map<string, { inputTokens: number; outputTokens: number; model: string; cost: number }>
}

interface AgentState {
  status: 'online' | 'offline' | 'busy' | 'idle'
  lastActivity?: string
  model?: string
  inputTokens?: number
  outputTokens?: number
}

// ── Agent ID cache (name → MC numeric ID) ──────────────────────────────────

const agentIdMap = new Map<string, number>()
const sessionTokenCache = new Map<string, { inputTokens: number; outputTokens: number; model: string; cost: number }>()

// ── Helpers ─────────────────────────────────────────────────────────────────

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

async function mcPut(mcUrl: string, apiKey: string, path: string, body: any): Promise<boolean> {
  try {
    const res = await fetch(`${mcUrl}${path}`, {
      method: 'PUT',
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

function isRunningHeartbeat(line: string): boolean {
  return /Running:\s*heartbeat/i.test(line)
}

function isDoneHeartbeat(line: string): boolean {
  return /Done:\s*heartbeat/i.test(line)
}

// ── Agent State Detection ──────────────────────────────────────────────────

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

// ── Initial Setup (runs once at startup) ───────────────────────────────────

let initialSetupDone = false

async function initialSetup(config: MCSyncConfig): Promise<void> {
  if (initialSetupDone) return
  initialSetupDone = true

  // 1. Fetch all agents from MC to get numeric IDs
  const data = await mcGet(config.mcUrl, config.mcApiKey, '/api/agents')
  if (data?.agents) {
    for (const a of data.agents) {
      agentIdMap.set(a.name, a.id)
    }
    console.log(`[MC-SYNC] Resolved agent IDs: ${[...agentIdMap.entries()].map(([n, id]) => `${n}=${id}`).join(', ')}`)
  }

  // 2. Ensure workspace config is set for each agent
  for (const agent of config.agents) {
    const agentData = await mcGet(config.mcUrl, config.mcApiKey, `/api/agents/${agent.name}`)
    if (agentData?.agent) {
      const currentConfig = agentData.agent.config || {}
      if (!currentConfig.workspace) {
        console.log(`[MC-SYNC] Setting workspace for ${agent.name}`)
        await mcPut(config.mcUrl, config.mcApiKey, `/api/agents/${agent.name}`, {
          gateway_config: { workspace: `/home/user/workspace/agents/${agent.name}` },
          write_to_gateway: false,
        })
      }
    }
  }
}

// ── Session Token Enrichment ───────────────────────────────────────────────

async function enrichTokenData(config: MCSyncConfig): Promise<void> {
  // Fetch active sessions from MC's session scanner
  const sessionsData = await mcGet(config.mcUrl, config.mcApiKey, '/api/sessions')
  if (!sessionsData?.sessions) return

  for (const agent of config.agents) {
    // Find the session for this agent by matching workingDir
    const agentSession = sessionsData.sessions.find((s: any) =>
      s.workingDir?.includes(`/agents/${agent.name}`) ||
      s.agent?.includes(agent.name) ||
      s.key?.includes(agent.name)
    )

    if (agentSession) {
      // Parse tokens from format like "37.2m/66k" or raw numbers
      let inputTokens = 0
      let outputTokens = 0
      let cost = agentSession.estimatedCost || 0

      if (typeof agentSession.tokens === 'string') {
        const parts = agentSession.tokens.split('/')
        inputTokens = parseTokenString(parts[0] || '0')
        outputTokens = parseTokenString(parts[1] || '0')
      }

      // Also check direct fields
      if (agentSession.userMessages || agentSession.assistantMessages) {
        // Sessions from claude-sessions scanner have these
      }

      sessionTokenCache.set(agent.name, {
        inputTokens,
        outputTokens,
        model: agentSession.model || 'claude-sonnet-4-5',
        cost,
      })
    }
  }
}

function parseTokenString(s: string): number {
  s = s.trim().replace(/[()%]/g, '')
  if (s.endsWith('m')) return Math.round(parseFloat(s) * 1_000_000)
  if (s.endsWith('k')) return Math.round(parseFloat(s) * 1_000)
  return parseInt(s, 10) || 0
}

// ── Task Auto-Assignment ───────────────────────────────────────────────────

let lastTaskSyncAt = 0
const TASK_SYNC_INTERVAL_MS = 60_000 // Check every 60s

async function syncTasks(config: MCSyncConfig): Promise<void> {
  const now = Date.now()
  if (now - lastTaskSyncAt < TASK_SYNC_INTERVAL_MS) return
  lastTaskSyncAt = now

  const tasksData = await mcGet(config.mcUrl, config.mcApiKey, '/api/tasks')
  if (!tasksData?.tasks) return

  // Find unassigned tasks and assign them to the appropriate agent
  const unassigned = tasksData.tasks.filter((t: any) => !t.assigned_to && t.status !== 'done')
  if (unassigned.length === 0) return

  // Default assignment: zeus for build tasks, chronicle for doc tasks
  for (const task of unassigned) {
    const title = (task.title || '').toLowerCase()
    const desc = (task.description || '').toLowerCase()
    let assignTo = 'zeus' // default

    if (title.includes('document') || title.includes('chronicle') || desc.includes('documentation')) {
      assignTo = 'chronicle'
    } else if (title.includes('monitor') || title.includes('jade') || desc.includes('monitoring') || desc.includes('health')) {
      assignTo = 'jade'
    }

    const ok = await mcPut(config.mcUrl, config.mcApiKey, `/api/tasks/${task.id}`, {
      assigned_to: assignTo,
    })
    if (ok) {
      console.log(`[MC-SYNC] Auto-assigned task ${task.id} "${task.title}" to ${assignTo}`)
    }
  }
}

// ── Main Sync Loop ─────────────────────────────────────────────────────────

async function syncAgents(config: MCSyncConfig): Promise<void> {
  // Run initial setup on first sync
  await initialSetup(config)

  // Enrich token data periodically
  await enrichTokenData(config)

  // Auto-assign unassigned tasks
  await syncTasks(config)

  for (const agent of config.agents) {
    const state = await getAgentState(agent.port)
    const cached = sessionTokenCache.get(agent.name)

    // Send heartbeat to MC — this updates last_seen and status
    const heartbeatBody: any = {
      status: state.status,
      last_activity: state.lastActivity || `Agent ${agent.name} ${state.status}`,
    }

    // Add enriched token usage
    if (cached && (cached.inputTokens > 0 || cached.outputTokens > 0)) {
      heartbeatBody.token_usage = {
        model: cached.model,
        inputTokens: cached.inputTokens,
        outputTokens: cached.outputTokens,
      }
    } else if (state.model) {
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

// ── Public API ──────────────────────────────────────────────────────────────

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
    getAgentIds() {
      return agentIdMap
    },
    getSessionTokens() {
      return sessionTokenCache
    },
  }
}
