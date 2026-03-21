/**
 * ClaudeClaw Gateway — Entry point.
 * Parses configuration and starts the WebSocket gateway server.
 */

export { startGatewayServer, type GatewayConfig, type GatewayHandle } from './server'
export { startPoller, type PollerConfig, type AgentEndpoint } from './poller'
export { startMCSync, type MCSyncConfig, type MCSyncHandle } from './mc-sync'
export * from './protocol'
