/**
 * Minimal Floo sandbox client.
 *
 * Floo sandboxes are isolated code-execution environments. The public
 * Python SDK (`floo-sandbox` on PyPI) speaks to Floo's API with one POST
 * per call to `/v1/sandbox/<call>`: the body is one line of JSON (the
 * call's arguments), a newline, then any raw bytes the call carries, and
 * the answer comes back in the same shape. This module implements just
 * the calls this client needs (app lookup, image build, sandbox create,
 * tunnels, file operations, terminate) in TypeScript, mirroring that
 * SDK's wire format (version 1) so no extra dependency is required.
 *
 * Docs: https://getfloo.com
 */

import { SERVER_PORT, WORKSPACE_DIR_NAME } from './const'

const FLOO_API_URL = 'https://api.getfloo.com'
const WIRE_VERSION = '1'

/**
 * Image the Floo sandbox runs: the same recipe the E2B template builds
 * in `packages/e2b-build/build.prod.ts` (Bun 1.3, git, clone this repo,
 * `bun install`), expressed as a Dockerfile because Floo builds sandbox
 * images from one. The server itself is the sandbox's main command (see
 * `command` in `create` below), and its port is exposed through a Floo
 * tunnel, the equivalent of E2B's `getHost(port)`.
 */
export const DEFAULT_FLOO_DOCKERFILE = [
  'FROM oven/bun:1.3',
  'RUN apt-get update && apt-get install -y git ca-certificates && rm -rf /var/lib/apt/lists/*',
  'RUN git clone --depth 1 --branch main https://github.com/dzhng/claude-agent-server /app',
  'WORKDIR /app',
  'RUN bun install',
  // The server runs the agent with cwd $HOME/agent-workspace; pin HOME
  // to /home/user so the workspace path matches the E2B sandbox layout.
  `RUN mkdir -p /home/user/${WORKSPACE_DIR_NAME} && chmod -R a+rwX /home/user`,
  'ENV HOME=/home/user',
].join('\n')

export interface FlooSandboxOptions {
  apiKey: string
  /** Org the calls act in; only needed for a personal (non-org) API key. */
  orgId?: string
  /** Floo app sandboxes are grouped under. Defaults to 'claude-agent-server'. */
  appName?: string
  /** Dockerfile for the sandbox image. Defaults to DEFAULT_FLOO_DOCKERFILE. */
  dockerfile?: string
  timeoutMs?: number
  debug?: boolean
}

interface FlooEntry {
  kind: string
  size: number
  mode: number
  is_dir: boolean
  link: string | null
}

export class FlooSandbox {
  readonly sandboxId: string
  /** Public host forwarding to the server port inside the sandbox. */
  readonly host: string
  private options: FlooSandboxOptions

  private constructor(
    sandboxId: string,
    host: string,
    options: FlooSandboxOptions,
  ) {
    this.sandboxId = sandboxId
    this.host = host
    this.options = options
  }

  static async create(options: FlooSandboxOptions): Promise<FlooSandbox> {
    const app = await FlooSandbox.call(options, 'app', {
      name: options.appName ?? 'claude-agent-server',
      create_if_missing: true,
    })

    // Ask for the image until Floo has built it; the first build can
    // take minutes, so no single call waits for the whole thing.
    const dockerfile = options.dockerfile ?? DEFAULT_FLOO_DOCKERFILE
    for (;;) {
      const image = await FlooSandbox.call(options, 'image', {
        dockerfile,
        seconds: 20,
      })
      if (image.fields.built) break
      if (options.debug) console.log('⏳ Building Floo sandbox image...')
    }

    const created = await FlooSandbox.call(options, 'create', {
      app_id: app.fields.app_id,
      dockerfile,
      timeout: Math.ceil((options.timeoutMs ?? 5 * 60 * 1000) / 1000),
      // Expose the WebSocket server port on a public HTTPS tunnel.
      ports: [SERVER_PORT],
      // The sandbox's own command: start the server, as the E2B
      // template's start command does.
      command: [
        'sh',
        '-c',
        `mkdir -p "$HOME/${WORKSPACE_DIR_NAME}" && cd /app && bun packages/server/index.ts`,
      ],
    })
    const sandboxId = created.fields.sandbox_id as string

    const tunnels = await FlooSandbox.call(options, 'tunnels', {
      sandbox_id: sandboxId,
    })
    const tunnel = (
      tunnels.fields.tunnels as Record<string, { host: string; port: number }>
    )[String(SERVER_PORT)]
    if (!tunnel) {
      throw new Error(
        `Floo sandbox ${sandboxId} has no tunnel for port ${SERVER_PORT}`,
      )
    }
    const host =
      tunnel.port === 443 ? tunnel.host : `${tunnel.host}:${tunnel.port}`

    return new FlooSandbox(sandboxId, host, options)
  }

  private static async call(
    options: FlooSandboxOptions,
    name: string,
    args: Record<string, unknown>,
    payload?: Uint8Array,
  ): Promise<{ fields: Record<string, any>; data: Uint8Array }> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${options.apiKey}`,
      'Content-Type': 'application/octet-stream',
      'Floo-Sandbox-Wire': WIRE_VERSION,
    }
    if (options.orgId) headers['X-Floo-Org-Id'] = options.orgId

    const head = new TextEncoder().encode(JSON.stringify(args) + '\n')
    const body = payload ? new Uint8Array([...head, ...payload]) : head
    const response = await fetch(`${FLOO_API_URL}/v1/sandbox/${name}`, {
      method: 'POST',
      headers,
      body,
    })
    const bytes = new Uint8Array(await response.arrayBuffer())
    const newline = bytes.indexOf(0x0a)
    if (newline === -1) {
      throw new Error(
        `Floo sandbox call ${name} failed (${response.status}): ${new TextDecoder().decode(bytes)}`,
      )
    }
    const fields = JSON.parse(
      new TextDecoder().decode(bytes.slice(0, newline)),
    ) as Record<string, any>
    if (fields.error) {
      const message = fields.error.message ?? JSON.stringify(fields.error)
      throw new Error(`Floo sandbox call ${name} failed: ${message}`)
    }
    if (!response.ok) {
      throw new Error(`Floo sandbox call ${name} failed (${response.status})`)
    }
    return { fields, data: bytes.slice(newline + 1) }
  }

  private call(
    name: string,
    args: Record<string, unknown>,
    payload?: Uint8Array,
  ) {
    return FlooSandbox.call(
      this.options,
      name,
      { sandbox_id: this.sandboxId, ...args },
      payload,
    )
  }

  async writeFile(path: string, content: string | Blob) {
    const data =
      typeof content === 'string'
        ? new TextEncoder().encode(content)
        : new Uint8Array(await content.arrayBuffer())
    await this.call('write', { path, mode: null }, data)
  }

  async readFile(path: string): Promise<Uint8Array> {
    const { data } = await this.call('read', { path })
    return data
  }

  async removeFile(path: string) {
    await this.call('remove', { path, recursive: true })
  }

  async listFiles(path: string) {
    const { fields } = await this.call('children', { path })
    const children = fields.children as Record<string, FlooEntry>
    return Object.entries(children).map(([name, entry]) => ({
      name,
      path: path === '/' ? `/${name}` : `${path}/${name}`,
      type:
        entry.kind === 'dir' || (entry.kind === 'machine' && entry.is_dir)
          ? ('dir' as const)
          : ('file' as const),
    }))
  }

  async kill() {
    await this.call('terminate', {})
  }
}
