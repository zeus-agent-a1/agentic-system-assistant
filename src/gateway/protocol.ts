/**
 * Mission Control Gateway Protocol — OpenClaw v3 compatible message types.
 * Defines frame structures and helper functions for the WebSocket protocol
 * that Mission Control expects.
 */

// ── Types ───────────────────────────────────────────────────────────────────

export interface GatewayFrame {
  type: 'event' | 'req' | 'res'
  event?: string
  method?: string
  id?: string
  payload?: unknown
  ok?: boolean
  result?: unknown
  error?: { message: string; code?: string }
  seq?: number
}

export interface SessionSnapshot {
  key: string
  kind: 'agent' | 'user' | 'system'
  model: string
  updatedAt: number
  totalTokens: number
  contextTokens: number
  messageCount: number
  cost: number
}

export interface AgentStatus {
  id: number | string
  status: 'online' | 'offline' | 'busy' | 'idle'
  last_seen: number
  last_activity?: number
}

export interface LogEntry {
  id: string
  timestamp: number
  level: 'info' | 'warn' | 'error' | 'debug'
  source: string
  session?: string
  message: string
  extra?: Record<string, unknown>
}

export interface Notification {
  id: string
  recipient: string
  type: 'info' | 'warning' | 'error'
  title: string
  message: string
  source_type?: string
  source_id?: string
  created_at: number
}

// ── Sequence counter ────────────────────────────────────────────────────────

let seq = 0

export function resetSeq(): void {
  seq = 0
}

export function nextSeq(): number {
  return ++seq
}

// ── Frame builders ──────────────────────────────────────────────────────────

export function createEvent(event: string, payload: unknown): string {
  return JSON.stringify({
    type: 'event',
    event,
    seq: nextSeq(),
    payload,
  })
}

export function createResponse(id: string, result?: unknown): string {
  return JSON.stringify({
    type: 'res',
    ok: true,
    id,
    result: result ?? {},
  })
}

export function createErrorResponse(id: string, message: string, code?: string): string {
  return JSON.stringify({
    type: 'res',
    ok: false,
    id,
    error: { message, code },
  })
}

export function createChallenge(nonce: string): string {
  return createEvent('connect.challenge', { nonce })
}

// ── Event helpers ───────────────────────────────────────────────────────────

export function tickEvent(sessions: SessionSnapshot[]): string {
  return createEvent('tick', { snapshot: { sessions } })
}

export function agentStatusEvent(status: AgentStatus): string {
  return createEvent('agent.status', status)
}

export function logEvent(entry: LogEntry): string {
  return createEvent('log', entry)
}

export function notificationEvent(notif: Notification): string {
  return createEvent('notification', notif)
}
