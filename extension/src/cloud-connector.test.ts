import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudConnector, pairCloudDevice } from './cloud-connector';
import {
  CLOUD_CONFIG_KEY,
  CLOUD_COMPLETED_TASKS_KEY,
  CLOUD_OUTBOX_KEY,
  type CloudConfig,
} from './cloud-storage';
import type { Command, Result } from './protocol';

class MockWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {
    MockWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  }

  open(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  receive(value: unknown): void {
    this.onmessage?.({ data: JSON.stringify(value) });
  }
}

function createChromeMock(seed: Record<string, unknown> = {}) {
  const storageState = { ...seed };
  return {
    chrome: {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: storageState[key] })),
          set: vi.fn(async (items: Record<string, unknown>) => {
            Object.assign(storageState, items);
          }),
          remove: vi.fn(async (key: string) => {
            delete storageState[key];
          }),
        },
      },
    },
    storageState,
  };
}

function baseConfig(): CloudConfig {
  return {
    cloudUrl: 'https://saas.example',
    wsUrl: 'wss://saas.example/ws/browser',
    deviceId: 'dev_123',
    deviceToken: 'token_123',
    deviceName: 'Work Chrome',
  };
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('CloudConnector', () => {
  beforeEach(() => {
    vi.useRealTimers();
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('connects with device credentials and sends hello', async () => {
    const { chrome } = createChromeMock({ [CLOUD_CONFIG_KEY]: baseConfig() });
    vi.stubGlobal('chrome', chrome);

    const connector = new CloudConnector({
      contextId: async () => 'ctx_1',
      extensionVersion: () => '1.0.18',
      runCommand: vi.fn(),
    });
    await connector.start();

    expect(MockWebSocket.instances).toHaveLength(1);
    expect(MockWebSocket.instances[0].url).toBe('wss://saas.example/ws/browser?device_id=dev_123&token=token_123');

    MockWebSocket.instances[0].open();
    await flushPromises();

    expect(JSON.parse(MockWebSocket.instances[0].sent[0])).toEqual({
      type: 'hello',
      device_id: 'dev_123',
      context_id: 'ctx_1',
      extension_version: '1.0.18',
      protocol_version: 'opencli-cloud-v1',
    });
    expect(connector.getStatus()).toEqual(expect.objectContaining({
      enabled: true,
      state: 'connected',
      deviceId: 'dev_123',
    }));
    connector.stop();
  });

  it('executes cloud command and stores result until acknowledged', async () => {
    const { chrome, storageState } = createChromeMock({ [CLOUD_CONFIG_KEY]: baseConfig() });
    vi.stubGlobal('chrome', chrome);
    const command: Command = { id: 'cmd_1', action: 'tabs', op: 'list' };
    const result: Result = { id: 'cmd_1', ok: true, data: [{ title: 'ok' }] };
    const runCommand = vi.fn(async () => result);

    const connector = new CloudConnector({
      contextId: async () => 'ctx_1',
      extensionVersion: () => '1.0.18',
      runCommand,
    });
    await connector.start();
    const socket = MockWebSocket.instances[0];
    socket.open();

    socket.receive({
      type: 'command',
      task_id: 'task_1',
      trace_id: 'trace_1',
      command,
    });
    await vi.waitFor(() => expect(runCommand).toHaveBeenCalledWith(command));

    expect(runCommand).toHaveBeenCalledWith(command);
    expect(socket.sent.map((raw) => JSON.parse(raw))).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'ack', task_id: 'task_1', status: 'received' }),
      expect.objectContaining({ type: 'ack', task_id: 'task_1', status: 'running' }),
      expect.objectContaining({ type: 'result', task_id: 'task_1', ok: true, result }),
    ]));
    expect(storageState[CLOUD_OUTBOX_KEY]).toEqual([
      expect.objectContaining({ taskId: 'task_1' }),
    ]);
    expect(storageState[CLOUD_COMPLETED_TASKS_KEY]).toEqual([
      expect.objectContaining({ taskId: 'task_1' }),
    ]);

    socket.receive({ type: 'result_ack', task_id: 'task_1' });
    await vi.waitFor(() => expect(storageState[CLOUD_OUTBOX_KEY]).toEqual([]));
    expect(storageState[CLOUD_OUTBOX_KEY]).toEqual([]);

    socket.receive({
      type: 'command',
      task_id: 'task_1',
      trace_id: 'trace_1',
      command,
    });
    await flushPromises();
    expect(runCommand).toHaveBeenCalledTimes(1);
    expect(socket.sent.map((raw) => JSON.parse(raw))).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'result', task_id: 'task_1', ok: true, result }),
    ]));
    connector.stop();
  });

  it('pairs a device and normalizes response fields', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        device_id: 'dev_456',
        device_token: 'token_456',
        ws_url: 'wss://saas.example/ws/browser',
        user_label: 'Danny',
      }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const config = await pairCloudDevice({
      cloudUrl: 'https://saas.example/',
      pairingCode: 'pair_123',
      contextId: 'ctx_1',
      extensionVersion: '1.0.18',
    });

    expect(fetchMock).toHaveBeenCalledWith('https://saas.example/api/browser-devices/pair', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        pairing_code: 'pair_123',
        context_id: 'ctx_1',
        extension_version: '1.0.18',
      }),
    }));
    expect(config).toEqual(expect.objectContaining({
      cloudUrl: 'https://saas.example',
      deviceId: 'dev_456',
      deviceToken: 'token_456',
      wsUrl: 'wss://saas.example/ws/browser',
      userLabel: 'Danny',
    }));
  });
});
