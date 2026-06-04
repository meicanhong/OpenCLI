import type { Command, Result } from './protocol';
import {
  type CloudConfig,
  type CloudOutboxEntry,
  type CloudResultMessage,
  loadCloudConfig,
  loadOutbox,
  markTaskCompleted,
  removeOutboxEntry,
  saveCloudConfig,
  upsertOutboxEntry,
  clearCloudConfig,
  getCompletedTask,
} from './cloud-storage';

const CLOUD_RECONNECT_BASE_DELAY = 2000;
const CLOUD_RECONNECT_MAX_DELAY = 30000;
const CLOUD_HEARTBEAT_INTERVAL = 25000;
const DEFAULT_COMMAND_TIMEOUT_MS = 120000;

type CloudConnectionState = 'disabled' | 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

type PairDeviceResponse = {
  device_id?: unknown;
  deviceId?: unknown;
  device_token?: unknown;
  deviceToken?: unknown;
  ws_url?: unknown;
  wsUrl?: unknown;
  device_name?: unknown;
  deviceName?: unknown;
  user_label?: unknown;
  userLabel?: unknown;
};

type CloudCommandMessage = {
  type: 'command';
  task_id: string;
  trace_id?: string;
  timeout_ms?: number;
  command: Command;
};

type CloudInboundMessage =
  | CloudCommandMessage
  | { type: 'result_ack'; task_id?: string }
  | { type: 'pong' }
  | { type: 'reconnect' };

export type CloudConnectorStatus = {
  enabled: boolean;
  state: CloudConnectionState;
  deviceId?: string;
  deviceName?: string;
  userLabel?: string;
  cloudUrl?: string;
  lastConnectedAt?: number;
  lastError?: string;
  pendingResults: number;
  inFlightTasks: number;
};

export type CloudConnectorOptions = {
  contextId: () => Promise<string>;
  extensionVersion: () => string;
  runCommand: (command: Command) => Promise<Result>;
  log?: Pick<Console, 'log' | 'warn' | 'error'>;
};

export class CloudConnector {
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectAttempts = 0;
  private config: CloudConfig | null = null;
  private state: CloudConnectionState = 'disabled';
  private lastConnectedAt: number | undefined;
  private lastError: string | undefined;
  private pendingResults = 0;
  private readonly inFlight = new Set<string>();
  private readonly log: Pick<Console, 'log' | 'warn' | 'error'>;

  constructor(private readonly options: CloudConnectorOptions) {
    this.log = options.log ?? console;
  }

  async start(): Promise<void> {
    this.config = await loadCloudConfig();
    await this.refreshPendingCount();
    if (!this.config) {
      this.setState('disabled');
      return;
    }
    this.connect();
  }

  stop(): void {
    this.clearReconnectTimer();
    this.clearHeartbeatTimer();
    const current = this.ws;
    this.ws = null;
    if (current && current.readyState !== WebSocket.CLOSED) current.close();
    this.setState(this.config ? 'disconnected' : 'disabled');
  }

  async disconnectAndClear(): Promise<void> {
    this.stop();
    this.config = null;
    await clearCloudConfig();
    this.setState('disabled');
  }

  async configure(config: CloudConfig): Promise<void> {
    await saveCloudConfig(config);
    this.config = config;
    this.stop();
    this.connect();
  }

  getStatus(): CloudConnectorStatus {
    return {
      enabled: !!this.config,
      state: this.state,
      deviceId: this.config?.deviceId,
      deviceName: this.config?.deviceName,
      userLabel: this.config?.userLabel,
      cloudUrl: this.config?.cloudUrl,
      lastConnectedAt: this.lastConnectedAt,
      lastError: this.lastError,
      pendingResults: this.pendingResults,
      inFlightTasks: this.inFlight.size,
    };
  }

  reconnectNow(): void {
    this.clearReconnectTimer();
    this.stop();
    if (this.config) this.connect();
  }

  private connect(): void {
    if (!this.config) {
      this.setState('disabled');
      return;
    }
    if (this.isSocketActive()) return;

    this.setState(this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting');
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.buildWsUrl(this.config));
    } catch (err) {
      this.recordConnectionFailure(err);
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;

    socket.onopen = () => {
      if (this.ws !== socket) return;
      this.reconnectAttempts = 0;
      this.lastConnectedAt = Date.now();
      this.lastError = undefined;
      this.setState('connected');
      this.sendHello(socket);
      this.startHeartbeat(socket);
      void this.flushOutbox();
    };

    socket.onmessage = (event) => {
      if (this.ws !== socket) return;
      void this.handleMessage(String(event.data));
    };

    socket.onclose = () => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.clearHeartbeatTimer();
      this.setState(this.config ? 'disconnected' : 'disabled');
      this.scheduleReconnect();
    };

    socket.onerror = () => {
      this.lastError = 'Cloud WebSocket error';
      socket.close();
    };
  }

  private isSocketActive(socket: WebSocket | null = this.ws): boolean {
    return socket?.readyState === WebSocket.OPEN || socket?.readyState === WebSocket.CONNECTING;
  }

  private buildWsUrl(config: CloudConfig): string {
    const url = new URL(config.wsUrl);
    if (!url.searchParams.has('device_id')) url.searchParams.set('device_id', config.deviceId);
    if (!url.searchParams.has('token')) url.searchParams.set('token', config.deviceToken);
    return url.toString();
  }

  private sendHello(socket: WebSocket): void {
    if (!this.config) return;
    void this.options.contextId().then((contextId) => {
      this.safeSend(socket, {
        type: 'hello',
        device_id: this.config?.deviceId,
        context_id: contextId,
        extension_version: this.options.extensionVersion(),
        protocol_version: 'opencli-cloud-v1',
      });
    });
  }

  private startHeartbeat(socket: WebSocket): void {
    this.clearHeartbeatTimer();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
      this.safeSend(socket, { type: 'ping', ts: Date.now() });
    }, CLOUD_HEARTBEAT_INTERVAL);
  }

  private async handleMessage(raw: string): Promise<void> {
    let msg: CloudInboundMessage;
    try {
      msg = JSON.parse(raw) as CloudInboundMessage;
    } catch {
      this.log.warn('[opencli-cloud] Ignoring malformed cloud message');
      return;
    }

    if (msg.type === 'result_ack') {
      if (msg.task_id) {
        await removeOutboxEntry(msg.task_id);
        await this.refreshPendingCount();
      }
      return;
    }

    if (msg.type === 'pong') return;
    if (msg.type === 'reconnect') {
      this.reconnectNow();
      return;
    }

    if (msg.type === 'command') {
      await this.handleCommandMessage(msg);
    }
  }

  private async handleCommandMessage(msg: CloudCommandMessage): Promise<void> {
    if (!isCloudCommandMessage(msg)) {
      this.sendCloudError('unknown', undefined, 'invalid_command_message', 'Invalid cloud command message');
      return;
    }

    await this.safeSendCurrent({ type: 'ack', task_id: msg.task_id, trace_id: msg.trace_id, status: 'received' });

    const existing = (await loadOutbox()).find((entry) => entry.taskId === msg.task_id);
    if (existing) {
      await this.sendOutboxEntry(existing);
      return;
    }

    if (this.inFlight.has(msg.task_id)) {
      await this.safeSendCurrent({ type: 'ack', task_id: msg.task_id, trace_id: msg.trace_id, status: 'running' });
      return;
    }

    const completed = await getCompletedTask(msg.task_id);
    if (completed?.payload) {
      await this.safeSendCurrent(completed.payload);
      return;
    }
    if (completed) {
      await this.safeSendCurrent({ type: 'ack', task_id: msg.task_id, trace_id: msg.trace_id, status: 'completed' });
      return;
    }

    this.inFlight.add(msg.task_id);
    await this.safeSendCurrent({ type: 'ack', task_id: msg.task_id, trace_id: msg.trace_id, status: 'running' });
    const startedAt = Date.now();

    try {
      const result = await withTimeout(
        this.options.runCommand(msg.command),
        normalizeTimeoutMs(msg.timeout_ms),
      );
      const payload: CloudResultMessage = {
        type: 'result',
        task_id: msg.task_id,
        trace_id: msg.trace_id,
        ok: result.ok,
        result,
        finished_at: Date.now(),
      };
      await this.persistAndSendResult(msg.task_id, msg.trace_id, payload);
      await markTaskCompleted(msg.task_id, payload);
      this.log.log(`[opencli-cloud] Command ${msg.command.id} completed in ${Date.now() - startedAt}ms`);
    } catch (err) {
      const payload: CloudResultMessage = {
        type: 'result',
        task_id: msg.task_id,
        trace_id: msg.trace_id,
        ok: false,
        error_code: err instanceof TimeoutError ? 'command_timeout' : 'command_failed',
        error: err instanceof Error ? err.message : String(err),
        finished_at: Date.now(),
      };
      await this.persistAndSendResult(msg.task_id, msg.trace_id, payload);
      await markTaskCompleted(msg.task_id, payload);
    } finally {
      this.inFlight.delete(msg.task_id);
    }
  }

  private async persistAndSendResult(taskId: string, traceId: string | undefined, payload: CloudResultMessage): Promise<void> {
    await upsertOutboxEntry({
      taskId,
      traceId,
      payload,
      createdAt: Date.now(),
      attempts: 0,
    });
    await this.refreshPendingCount();
    await this.sendOutboxEntry({ taskId, traceId, payload, createdAt: Date.now(), attempts: 0 });
  }

  private async flushOutbox(): Promise<void> {
    for (const entry of await loadOutbox()) {
      await this.sendOutboxEntry(entry);
    }
    await this.refreshPendingCount();
  }

  private async sendOutboxEntry(entry: CloudOutboxEntry): Promise<void> {
    const next = { ...entry, attempts: entry.attempts + 1 };
    await upsertOutboxEntry(next);
    await this.refreshPendingCount();
    await this.safeSendCurrent(next.payload);
  }

  private sendCloudError(taskId: string, traceId: string | undefined, errorCode: string, error: string): void {
    void this.safeSendCurrent({
      type: 'result',
      task_id: taskId,
      trace_id: traceId,
      ok: false,
      error_code: errorCode,
      error,
      finished_at: Date.now(),
    });
  }

  private async safeSendCurrent(payload: unknown): Promise<boolean> {
    return this.safeSend(this.ws, payload);
  }

  private safeSend(socket: WebSocket | null, payload: unknown): boolean {
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(payload));
      return true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return false;
    }
  }

  private scheduleReconnect(): void {
    if (!this.config || this.reconnectTimer) return;
    this.reconnectAttempts += 1;
    const delay = Math.min(
      CLOUD_RECONNECT_BASE_DELAY * Math.pow(2, this.reconnectAttempts - 1),
      CLOUD_RECONNECT_MAX_DELAY,
    );
    this.setState('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (!this.reconnectTimer) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private clearHeartbeatTimer(): void {
    if (!this.heartbeatTimer) return;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  private recordConnectionFailure(err: unknown): void {
    this.lastError = err instanceof Error ? err.message : String(err);
    this.setState('disconnected');
  }

  private setState(state: CloudConnectionState): void {
    this.state = state;
  }

  private async refreshPendingCount(): Promise<void> {
    this.pendingResults = (await loadOutbox()).length;
  }
}

export async function pairCloudDevice(input: {
  cloudUrl: string;
  pairingCode: string;
  contextId: string;
  extensionVersion: string;
}): Promise<CloudConfig> {
  const cloudUrl = normalizeCloudUrl(input.cloudUrl);
  const res = await fetch(`${cloudUrl}/api/browser-devices/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      pairing_code: input.pairingCode.trim(),
      context_id: input.contextId,
      extension_version: input.extensionVersion,
    }),
  });
  if (!res.ok) {
    throw new Error(`Pairing failed (${res.status})`);
  }
  const body = await res.json() as PairDeviceResponse;
  const deviceId = getString(body.device_id ?? body.deviceId);
  const deviceToken = getString(body.device_token ?? body.deviceToken);
  const wsUrl = getString(body.ws_url ?? body.wsUrl);
  if (!deviceId || !deviceToken || !wsUrl) {
    throw new Error('Pairing response missing device credentials');
  }
  return {
    cloudUrl,
    wsUrl,
    deviceId,
    deviceToken,
    deviceName: getString(body.device_name ?? body.deviceName) ?? undefined,
    userLabel: getString(body.user_label ?? body.userLabel) ?? undefined,
  };
}

function normalizeCloudUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('Cloud URL is required');
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Cloud URL must use http or https');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function getString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function isCloudCommandMessage(msg: CloudCommandMessage): boolean {
  return msg.type === 'command'
    && typeof msg.task_id === 'string'
    && !!msg.task_id.trim()
    && typeof msg.command === 'object'
    && msg.command !== null
    && typeof msg.command.id === 'string'
    && typeof msg.command.action === 'string';
}

function normalizeTimeoutMs(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_COMMAND_TIMEOUT_MS;
}

class TimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Command timeout after ${timeoutMs}ms`);
    this.name = 'TimeoutError';
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError(timeoutMs)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
