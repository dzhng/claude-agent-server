import {
  type AgentDefinition,
  type McpHttpServerConfig,
  type McpSSEServerConfig,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'

// Re-export e2b types
export {
  FilesystemEventType,
  type FilesystemEvent,
  type WatchHandle,
} from 'e2b'

// WebSocket message types
export type WSInputMessage =
  | {
      type: 'user_message'
      data: SDKUserMessage
    }
  | { type: 'interrupt' }

export type WSOutputMessage =
  | { type: 'connected' }
  | { type: 'sdk_message'; data: SDKMessage }
  | { type: 'error'; error: string }
  | { type: 'info'; data: string }

export type McpRemoteServerConfig = McpHttpServerConfig | McpSSEServerConfig

// Configuration type for the query options
export type QueryConfig = {
  agents?: Record<string, AgentDefinition>
  allowedTools?: string[]
  systemPrompt?:
    | string
    | {
        type: 'preset'
        preset: 'claude_code'
        append?: string
      }
  model?: string
  mcpServers?: Record<string, McpRemoteServerConfig>
  anthropicApiKey?: string
}

/**
 * Configuration options for the Claude Agent Client
 */
export interface ClientOptions extends Partial<QueryConfig> {
  /**
   * Sandbox provider that runs the server. Defaults to 'e2b'; set to
   * 'floo' to run it in a Floo sandbox instead (no template build step:
   * Floo builds the sandbox image from a Dockerfile on first use).
   */
  provider?: 'e2b' | 'floo'
  /** E2B API key */
  e2bApiKey?: string
  /** E2B template name. Defaults to 'claude-agent-server' */
  template?: string
  /** Floo API key (or set FLOO_API_KEY / FLOO_KEY in the environment) */
  flooApiKey?: string
  /** Floo org id, only needed with a personal API key (or FLOO_ORG_ID) */
  flooOrgId?: string
  /** Floo app sandboxes are grouped under. Defaults to 'claude-agent-server' */
  flooAppName?: string
  /** Dockerfile for the Floo sandbox image, e.g. to run a forked server */
  flooDockerfile?: string
  /** Timeout in milliseconds. Defaults to 5 minutes */
  timeoutMs?: number
  /** Enable debug logging */
  debug?: boolean
}
