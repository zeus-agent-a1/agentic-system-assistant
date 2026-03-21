/**
 * ClaudeClaw Agent Poller — Polls multiple ClaudeClaw daemon REST APIs
 * and emits Mission Control-compatible events.
 */

import { randomUUID } from 'node:crypto'
import type { SessionSnapshot, AgentStatus, LogEntry, Notification } from './protocol'

// ── Configuration ───────────────────────────────────────────────────────────

export interface AgentEndpoint {
  name: string
  port: number
  heartbeatMinutes: number
}

export interface PollerConfig {
  agents: AgentEndpoint[]
  claudeMemUrl?: string
  stateIntervalMs?: number
  logIntervalMs?: number
}

export interface PollerEvents {
  onTick: (sessions: SessionSnapshot[]) => void
  onAgentStatus: (status: AgentStatus) => void
  onLog: (entry: LogEntry) => void
  onNotification: (notif: Notification) => void
}

// ── External data sources (injected by server.ts) ──────────────────────────

/** Resolve agent name → MC numeric ID. Set by server after MC sync starts. */
let resolveAgentId: (name: string) => number | string = (name) => name

export function setAgentIdResolver(resolver: (name: string) => number | string): void {
  resolveAgentId = resolver
}

/** Get cached session tokens for enrichment */
let getSessionTokens: () => Map<string, { inputTokens: number; outputTokens: number; model: string; cost: number }> = () => new Map()

export function setSessionTokenProvider(provider: typeof getSessionTokens): void {
  getSessionTokens = provider
}

// ── State ───────────────────────────────────────────────────────────────────

const agentPrevStatus = new Map<string, string>()
const agentLastSeen = new Map<string, number>()
const lastLogHashes = new Map<string, Set<number>>()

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

function hashLine(line: string): number {
  let h = 0
  for (let i = 0; i < line.length; i++) {
    h = ((h << 5) - h + line.charCodeAt(i)) | 0
  }
  return h
}

function detectLogLevel(line: string): 'info' | 'warn' | 'error' {
  if (/error|fail|abort/i.test(line)) return 'error'
  if (/warn/i.test(line)) return 'warn'
  return 'info'
}

function isRateLimitError(line: string): boolean {
  return /hit your limit|rate.limit|out of extra usage/i.test(line)
}

function isRunningHeartbeat(line: string): boolean {
  return /Running:\s*heartbeat/i.test(line)
}

function isDoneHeartbeat(line: string): boolean {
  return /Done:\s*heartbeat/i.test(line)
}

// ── Polling Logic ───────────────────────────────────────────────────────────

async function pollAgentStates(
  agents: AgentEndpoint[],
  events: PollerEvents
): Promise<void> {
  const sessions: SessionSnapshot[] = []
  const now = Date.now()
  const tokenData = getSessionTokens()

  for (const agent of agents) {
    try {
      const state = await fetchJson(`http://127.0.0.1:${agent.port}/api/state`)
      const isRunning = state.daemon?.running === true

      // Determine activity status from daemon log
      let status: 'busy' | 'idle' | 'online' | 'offline' = 'online'
      if (!isRunning) {
        status = 'offline'
      } else {
        try {
          const { daemonLog } = await fetchJson(`http://127.0.0.1:${agent.port}/api/logs?tail=5`)
          if (Array.isArray(daemonLog)) {
            // Find the last Running/Done heartbeat entries
            let lastRunning = -1
            let lastDone = -1
            for (let i = 0; i < daemonLog.length; i++) {
              if (isRunningHeartbeat(daemonLog[i])) lastRunning = i
              if (isDoneHeartbeat(daemonLog[i])) lastDone = i
            }
            if (lastRunning > lastDone) {
              status = 'busy' // Running without Done = currently executing
            } else if (lastDone >= 0) {
              // Check how recent the Done was
              const lastUsed = state.session?.lastUsedAt
                ? new Date(state.session.lastUsedAt).getTime()
                : 0
              status = (now - lastUsed) < 5 * 60 * 1000 ? 'idle' : 'online'
            }
          }
        } catch {
          // If logs fail, just use online
        }
      }

      if (isRunning) {
        agentLastSeen.set(agent.name, now)
      }

      // Emit status change — use MC numeric ID
      const prevStatus = agentPrevStatus.get(agent.name)
      if (prevStatus !== status) {
        agentPrevStatus.set(agent.name, status)
        events.onAgentStatus({
          id: resolveAgentId(agent.name),
          status,
          last_seen: now,
          last_activity: state.session?.lastUsedAt
            ? new Date(state.session.lastUsedAt).getTime()
            : now,
        })
      }

      // Build session snapshot — enrich with real token data
      const cached = tokenData.get(agent.name)
      sessions.push({
        key: `claudeclaw-${agent.name}`,
        kind: 'agent',
        model: cached?.model || 'claude-sonnet-4-5',
        updatedAt: state.session?.lastUsedAt
          ? new Date(state.session.lastUsedAt).getTime()
          : now,
        totalTokens: cached ? (cached.inputTokens + cached.outputTokens) : 0,
        contextTokens: 1_000_000,
        messageCount: 0,
        cost: cached?.cost || 0,
      })

      // Detect stuck agent
      if (state.heartbeat?.nextAt) {
        const overdueMs = now - state.heartbeat.nextAt
        if (overdueMs > agent.heartbeatMinutes * 60 * 1000) {
          events.onNotification({
            id: randomUUID(),
            recipient: 'operator',
            type: 'warning',
            title: `Agent ${agent.name} potentiellement stuck`,
            message: `Heartbeat en retard de ${Math.round(overdueMs / 60000)} minutes`,
            source_type: 'agent',
            source_id: agent.name,
            created_at: now / 1000,
          })
        }
      }
    } catch {
      const prevStatus = agentPrevStatus.get(agent.name)
      if (prevStatus !== 'offline') {
        agentPrevStatus.set(agent.name, 'offline')
        events.onAgentStatus({
          id: resolveAgentId(agent.name),
          status: 'offline',
          last_seen: agentLastSeen.get(agent.name) || now,
        })
      }
    }
  }

  if (sessions.length > 0) {
    events.onTick(sessions)
  }
}

async function pollAgentLogs(
  agents: AgentEndpoint[],
  events: PollerEvents
): Promise<void> {
  for (const agent of agents) {
    try {
      const { daemonLog } = await fetchJson(`http://127.0.0.1:${agent.port}/api/logs?tail=20`)
      if (!Array.isArray(daemonLog)) continue

      let prevHashes = lastLogHashes.get(agent.name)
      if (!prevHashes) {
        prevHashes = new Set<number>()
        lastLogHashes.set(agent.name, prevHashes)
      }

      const currentHashes = new Set<number>()
      for (const line of daemonLog) {
        const h = hashLine(line)
        currentHashes.add(h)

        if (!prevHashes.has(h) && line.trim()) {
          events.onLog({
            id: randomUUID(),
            timestamp: Date.now(),
            level: detectLogLevel(line),
            source: agent.name,
            session: `claudeclaw-${agent.name}`,
            message: line.trim(),
          })

          if (isRateLimitError(line)) {
            events.onNotification({
              id: randomUUID(),
              recipient: 'operator',
              type: 'error',
              title: `${agent.name} — Rate limit`,
              message: line.trim(),
              source_type: 'agent',
              source_id: agent.name,
              created_at: Date.now() / 1000,
            })
          }
        }
      }

      lastLogHashes.set(agent.name, currentHashes)
    } catch {
      // Silently skip unreachable agents
    }
  }
}

async function pollClaudeMem(
  url: string,
  events: PollerEvents
): Promise<void> {
  try {
    const health = await fetchJson(`${url}/health`)
    if (health.status === 'ok') {
      const prev = agentPrevStatus.get('claude-mem')
      if (prev !== 'online') {
        agentPrevStatus.set('claude-mem', 'online')
        events.onAgentStatus({
          id: 'claude-mem',
          status: 'online',
          last_seen: Date.now(),
        })
      }
    }
  } catch {
    const prev = agentPrevStatus.get('claude-mem')
    if (prev !== 'offline') {
      agentPrevStatus.set('claude-mem', 'offline')
      events.onAgentStatus({
        id: 'claude-mem',
        status: 'offline',
        last_seen: agentLastSeen.get('claude-mem') || Date.now(),
      })
      events.onNotification({
        id: randomUUID(),
        recipient: 'operator',
        type: 'error',
        title: 'claude-mem down',
        message: 'Le worker claude-mem ne repond plus',
        source_type: 'system',
        source_id: 'claude-mem',
        created_at: Date.now() / 1000,
      })
    }
  }
}

// ── Start Polling ───────────────────────────────────────────────────────────

export interface PollerHandle {
  stop: () => void
}

export function startPoller(config: PollerConfig, events: PollerEvents): PollerHandle {
  const stateMs = config.stateIntervalMs ?? 5000
  const logMs = config.logIntervalMs ?? 10000

  // Initial poll
  setTimeout(() => pollAgentStates(config.agents, events), 1000)
  setTimeout(() => pollAgentLogs(config.agents, events), 2000)
  if (config.claudeMemUrl) {
    setTimeout(() => pollClaudeMem(config.claudeMemUrl!, events), 3000)
  }

  // Recurring
  const stateTimer = setInterval(() => pollAgentStates(config.agents, events), stateMs)
  const logTimer = setInterval(() => pollAgentLogs(config.agents, events), logMs)
  const memTimer = config.claudeMemUrl
    ? setInterval(() => pollClaudeMem(config.claudeMemUrl!, events), 15000)
    : null

  return {
    stop() {
      clearInterval(stateTimer)
      clearInterval(logTimer)
      if (memTimer) clearInterval(memTimer)
    },
  }
}
