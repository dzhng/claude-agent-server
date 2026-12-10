import { Sandbox, type FilesystemEvent } from 'e2b'

import { DEFAULT_TEMPLATE, SERVER_PORT, WORKSPACE_DIR_NAME } from './const'
import { FlooSandbox } from './floo'
import type {
  ClientOptions,
  WatchHandle,
  WSInputMessage,
  WSOutputMessage,
} from './types'

export class ClaudeAgentClient {
  private sandbox?: Sandbox
  private flooSandbox?: FlooSandbox
  private ws?: WebSocket
  private options: ClientOptions
  private messageHandlers: ((message: WSOutputMessage) => void)[] = []

  constructor(options: ClientOptions = {}) {
    this.options = {
      template: DEFAULT_TEMPLATE,
      timeoutMs: 5 * 60 * 1000,
      ...options,
    }
  }

  async start() {
    const anthropicApiKey =
      this.options.anthropicApiKey || process.env.ANTHROPIC_API_KEY

    if (!anthropicApiKey) {
      throw new Error('ANTHROPIC_API_KEY is required')
    }

    const sandboxHost =
      this.options.provider === 'floo'
        ? await this.startFlooSandbox()
        : await this.startE2BSandbox()
    const configUrl = `https://${sandboxHost}/config`
    const wsUrl = `wss://${sandboxHost}/ws`

    if (this.options.debug) {
      console.log(`📡 Configuring server at ${configUrl}...`)
    }

    // A Floo sandbox's main command starts asynchronously (the E2B
    // template instead waits for the port during sandbox creation), so
    // poll until the server answers before configuring it.
    await this.waitForServer(configUrl)

    const { agents, allowedTools, systemPrompt, model, mcpServers } =
      this.options
    const configResponse = await fetch(configUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        anthropicApiKey,
        agents,
        allowedTools,
        systemPrompt,
        model,
        mcpServers,
      }),
    })

    if (!configResponse.ok) {
      const error = await configResponse.text()
      await this.killSandbox()
      throw new Error(`Failed to configure server: ${error}`)
    }

    if (this.options.debug) {
      console.log('🔌 Connecting to WebSocket...')
    }

    return new Promise<void>((resolve, reject) => {
      this.ws = new WebSocket(wsUrl)

      this.ws.onopen = () => {
        if (this.options.debug) console.log('✅ Connected to Claude Agent SDK')
        resolve()
      }

      this.ws.onmessage = event => {
        try {
          const message = JSON.parse(event.data.toString()) as WSOutputMessage
          this.handleMessage(message)
        } catch (error) {
          console.error('Failed to parse message:', error)
        }
      }

      this.ws.onerror = error => {
        console.error('WebSocket error:', error)
        reject(error)
      }

      this.ws.onclose = () => {
        if (this.options.debug) console.log('👋 Disconnected')
      }
    })
  }

  private async startE2BSandbox(): Promise<string> {
    const apiKey = this.options.e2bApiKey || process.env.E2B_API_KEY
    if (!apiKey) {
      throw new Error('E2B_API_KEY is required')
    }

    if (this.options.debug) {
      console.log(`🚀 Creating sandbox from ${this.options.template}...`)
    }

    this.sandbox = await Sandbox.create(this.options.template!, {
      apiKey,
      timeoutMs: this.options.timeoutMs,
    })

    if (this.options.debug) {
      console.log(`✅ Sandbox created: ${this.sandbox.sandboxId}`)
    }

    return this.sandbox.getHost(SERVER_PORT)
  }

  private async startFlooSandbox(): Promise<string> {
    const apiKey =
      this.options.flooApiKey ||
      process.env.FLOO_API_KEY ||
      process.env.FLOO_KEY
    if (!apiKey) {
      throw new Error('FLOO_API_KEY is required for the Floo provider')
    }

    if (this.options.debug) {
      console.log('🚀 Creating Floo sandbox...')
    }

    this.flooSandbox = await FlooSandbox.create({
      apiKey,
      orgId: this.options.flooOrgId || process.env.FLOO_ORG_ID,
      appName: this.options.flooAppName,
      dockerfile: this.options.flooDockerfile,
      timeoutMs: this.options.timeoutMs,
      debug: this.options.debug,
    })

    if (this.options.debug) {
      console.log(`✅ Sandbox created: ${this.flooSandbox.sandboxId}`)
    }

    return this.flooSandbox.host
  }

  private async waitForServer(configUrl: string) {
    const deadline = Date.now() + 2 * 60 * 1000
    for (;;) {
      try {
        const response = await fetch(configUrl)
        if (response.ok) return
      } catch {
        // Server not up yet.
      }
      if (Date.now() > deadline) {
        await this.killSandbox()
        throw new Error(`Server did not start at ${configUrl}`)
      }
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
  }

  private async killSandbox() {
    if (this.sandbox) {
      await this.sandbox.kill()
    }
    if (this.flooSandbox) {
      await this.flooSandbox.kill()
    }
  }

  private handleMessage(message: WSOutputMessage) {
    if (this.options.debug) {
      console.log('📨 Received message:', JSON.stringify(message, null, 2))
    }
    this.messageHandlers.forEach(handler => handler(message))
  }

  onMessage(handler: (message: WSOutputMessage) => void) {
    this.messageHandlers.push(handler)
    return () => {
      this.messageHandlers = this.messageHandlers.filter(h => h !== handler)
    }
  }

  send(message: WSInputMessage) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket is not connected')
    }
    this.ws.send(JSON.stringify(message))
  }

  private resolvePath(path: string): string {
    // If path starts with /, it's absolute, otherwise make it relative to workspace
    if (path.startsWith('/')) {
      return path
    }
    if (path === '.') {
      return `/home/user/${WORKSPACE_DIR_NAME}`
    }
    return `/home/user/${WORKSPACE_DIR_NAME}/${path}`
  }

  async writeFile(path: string, content: string | Blob) {
    if (this.flooSandbox) {
      return this.flooSandbox.writeFile(this.resolvePath(path), content)
    }
    if (!this.sandbox) {
      throw new Error('Sandbox not initialized')
    }
    return this.sandbox.files.write(this.resolvePath(path), content)
  }

  async readFile(
    path: string,
    format: 'text' | 'blob',
  ): Promise<string | Blob> {
    const resolvedPath = this.resolvePath(path)
    if (this.flooSandbox) {
      const data = await this.flooSandbox.readFile(resolvedPath)
      return format === 'blob'
        ? new Blob([data as BlobPart])
        : new TextDecoder().decode(data)
    }
    if (!this.sandbox) {
      throw new Error('Sandbox not initialized')
    }
    if (format === 'blob') {
      return this.sandbox.files.read(resolvedPath, { format })
    }
    return this.sandbox.files.read(resolvedPath)
  }

  async removeFile(path: string) {
    if (this.flooSandbox) {
      return this.flooSandbox.removeFile(this.resolvePath(path))
    }
    if (!this.sandbox) {
      throw new Error('Sandbox not initialized')
    }
    return this.sandbox.files.remove(this.resolvePath(path))
  }

  async listFiles(path = '.') {
    if (this.flooSandbox) {
      return this.flooSandbox.listFiles(this.resolvePath(path))
    }
    if (!this.sandbox) {
      throw new Error('Sandbox not initialized')
    }
    return this.sandbox.files.list(this.resolvePath(path))
  }

  async watchDir(
    path: string,
    onEvent: (event: FilesystemEvent) => void | Promise<void>,
    opts?: {
      recursive?: boolean
      onExit?: (err?: Error) => void | Promise<void>
    },
  ): Promise<WatchHandle> {
    if (this.flooSandbox) {
      throw new Error(
        'watchDir is not supported on Floo sandboxes yet; poll listFiles instead',
      )
    }
    if (!this.sandbox) {
      throw new Error('Sandbox not initialized')
    }
    return this.sandbox.files.watchDir(this.resolvePath(path), onEvent, opts)
  }

  async stop() {
    if (this.ws) {
      this.ws.close()
    }
    await this.killSandbox()
  }
}
