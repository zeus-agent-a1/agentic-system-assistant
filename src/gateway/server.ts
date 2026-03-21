/**
 * ClaudeClaw Gateway Server — WebSocket server that speaks the
 * Mission Control (OpenClaw v3) protocol.
 *
 * Accepts MC connections, handles handshake/ping, and broadcasts
 * events from the poller (tick, agent.status, log, notification).
 */

import { randomUUID } from 'node:crypto'
import {
  createChallenge,
  createResponse,
  createErrorResponse,
  tickEvent,
  agentStatusEvent,
  logEvent,
  notificationEvent,
  type SessionSnapshot,
  type AgentStatus,
  type LogEntry,
  type Notification,
} from './protocol'
import { startPoller, setAgentIdResolver, setSessionTokenProvider, type PollerConfig, type PollerHandle } from './poller'
import { startMCSync, type MCSyncConfig, type MCSyncHandle } from './mc-sync'

// ── Types ───────────────────────────────────────────────────────────────────

export interface GatewayConfig {
  port: number
  host?: string
  agents: Array<{ name: string; port: number; heartbeatMinutes: number }>
  claudeMemUrl?: string
  mcUrl?: string
  mcApiKey?: string
}

export interface GatewayHandle {
  stop: () => void
  port: number
}

// ── Server ──────────────────────────────────────────────────────────────────

export function startGatewayServer(config: GatewayConfig): GatewayHandle {
  const host = config.host || '0.0.0.0'
  const clients = new Set<any>() // Bun WebSocket instances
  let pollerHandle: PollerHandle | null = null

  // Cache last known state for initial batch on connect
  let lastSessions: SessionSnapshot[] = []
  let lastAgentStatuses: Map<string, AgentStatus> = new Map()

  // Broadcast a pre-serialized message to all connected clients
  function broadcast(message: string): void {
    for (const ws of clients) {
      try {
        ws.send(message)
      } catch {
        clients.delete(ws)
      }
    }
  }

  // Send initial state batch to a newly connected client
  function sendInitialState(ws: any): void {
    // Send current sessions
    if (lastSessions.length > 0) {
      try { ws.send(tickEvent(lastSessions)) } catch {}
    }
    // Send current agent statuses
    for (const status of lastAgentStatuses.values()) {
      try { ws.send(agentStatusEvent(status)) } catch {}
    }
  }

  // Bun.serve with WebSocket upgrade
  const server = Bun.serve({
    hostname: host,
    port: config.port,

    fetch(req, server) {
      const url = new URL(req.url)

      // Health endpoint
      if (url.pathname === '/health') {
        return new Response(
          JSON.stringify({
            ok: true,
            gateway: 'claudeclaw',
            version: '1.0.0',
            clients: clients.size,
            agents: config.agents.length,
            uptime: process.uptime(),
          }),
          { headers: { 'Content-Type': 'application/json' } }
        )
      }

      // WebSocket upgrade
      if (
        req.headers.get('upgrade')?.toLowerCase() === 'websocket' ||
        url.pathname === '/sessions' ||
        url.pathname === '/'
      ) {
        const upgraded = server.upgrade(req, {
          data: { origin: req.headers.get('origin') || 'unknown' },
        })
        if (upgraded) return undefined
        return new Response('WebSocket upgrade failed', { status: 400 })
      }

      return new Response('ClaudeClaw Gateway', { status: 200 })
    },

    websocket: {
      // Increase idle timeout to prevent premature disconnects
      idleTimeout: 120,

      open(ws) {
        const origin = (ws.data as any)?.origin || 'unknown'
        console.log(`[GATEWAY] Client connected from ${origin}`)
        clients.add(ws)

        // Send connect challenge
        ws.send(createChallenge(randomUUID()))
      },

      message(ws, raw) {
        let data: any
        try {
          data = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw as ArrayBuffer))
        } catch {
          return
        }

        if (data.type !== 'req') return

        switch (data.method) {
          case 'connect': {
            const clientName =
              data.params?.client?.displayName ||
              data.params?.client?.id ||
              'unknown'
            console.log(`[GATEWAY] Handshake from: ${clientName}`)
            ws.send(createResponse(data.id, { deviceToken: null }))

            // Send initial state after handshake
            setTimeout(() => sendInitialState(ws), 500)
            break
          }

          case 'ping':
            ws.send(createResponse(data.id))
            break

          // MC may call these via callOpenClawGateway — respond gracefully
          case 'session_setThinking':
          case 'session_setVerbose':
          case 'session_setReasoning':
          case 'session_setLabel':
          case 'session_delete':
            // These features aren't implemented in ClaudeClaw daemons
            ws.send(createErrorResponse(
              data.id || 'unknown',
              `Method ${data.method} not supported by ClaudeClaw gateway`,
              'NOT_IMPLEMENTED'
            ))
            break

          default:
            ws.send(
              createErrorResponse(
                data.id || 'unknown',
                `Unknown method: ${data.method}`,
                'UNKNOWN_METHOD'
              )
            )
            break
        }
      },

      close(ws) {
        clients.delete(ws)
        console.log(`[GATEWAY] Client disconnected`)
      },
    },
  })

  console.log(`[GATEWAY] ClaudeClaw Gateway v1.0.0 listening on ws://${host}:${server.port}`)
  console.log(
    `[GATEWAY] Polling ${config.agents.length} agents: ${config.agents.map((a) => `${a.name}(:${a.port})`).join(', ')}`
  )
  if (config.claudeMemUrl) {
    console.log(`[GATEWAY] claude-mem: ${config.claudeMemUrl}`)
  }

  // Start MC sync if configured (heartbeats via REST API)
  let mcSyncHandle: MCSyncHandle | null = null
  if (config.mcUrl && config.mcApiKey) {
    mcSyncHandle = startMCSync({
      mcUrl: config.mcUrl,
      mcApiKey: config.mcApiKey,
      agents: config.agents,
      claudeMemUrl: config.claudeMemUrl,
      intervalMs: 10000,
    })

    // Wire up agent ID resolver from MC sync to poller
    setAgentIdResolver((name: string) => {
      const id = mcSyncHandle!.getAgentIds().get(name)
      return id ?? name // fallback to name if not resolved yet
    })

    // Wire up session token provider
    setSessionTokenProvider(() => mcSyncHandle!.getSessionTokens())
  }

  // Start poller — events are broadcast to all WS clients
  pollerHandle = startPoller(
    {
      agents: config.agents,
      claudeMemUrl: config.claudeMemUrl,
      stateIntervalMs: 5000,
      logIntervalMs: 10000,
    },
    {
      onTick(sessions: SessionSnapshot[]) {
        lastSessions = sessions
        broadcast(tickEvent(sessions))
      },
      onAgentStatus(status: AgentStatus) {
        lastAgentStatuses.set(String(status.id), status)
        broadcast(agentStatusEvent(status))
        console.log(`[GATEWAY] Agent ${status.id}: ${status.status}`)
      },
      onLog(entry: LogEntry) {
        broadcast(logEvent(entry))
      },
      onNotification(notif: Notification) {
        broadcast(notificationEvent(notif))
        console.log(`[GATEWAY] Notification: ${notif.title}`)
      },
    }
  )

  return {
    port: server.port,
    stop() {
      console.log('[GATEWAY] Shutting down...')
      pollerHandle?.stop()
      mcSyncHandle?.stop()
      for (const ws of clients) {
        try { ws.close(1001, 'Gateway shutting down') } catch {}
      }
      server.stop()
    },
  }
}
