#!/usr/bin/env node
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';

const PORT = Number.parseInt(process.env.OPENCLI_CLOUD_RELAY_PORT ?? '8787', 10);
const HOST = process.env.OPENCLI_CLOUD_RELAY_HOST ?? '127.0.0.1';
const PUBLIC_BASE_URL = normalizeBaseUrl(process.env.OPENCLI_CLOUD_PUBLIC_URL ?? `http://${HOST}:${PORT}`);
const PAIRING_CODE = process.env.OPENCLI_CLOUD_PAIRING_CODE ?? 'opencli-dev';

const devices = new Map();
const tasks = new Map();

const server = createServer(async (req, res) => {
  try {
    await routeHttp(req, res);
  } catch (err) {
    json(res, 500, {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

const wss = new WebSocketServer({ server, path: '/ws/browser' });

wss.on('connection', (ws, req) => {
  const url = new URL(req.url ?? '/', PUBLIC_BASE_URL);
  const deviceId = url.searchParams.get('device_id');
  const token = url.searchParams.get('token');
  const device = deviceId ? devices.get(deviceId) : null;

  if (!device || device.token !== token) {
    ws.close(1008, 'Invalid device credentials');
    return;
  }

  if (device.ws && device.ws.readyState === WebSocket.OPEN) {
    device.ws.close(1000, 'Replaced by a newer connection');
  }

  device.ws = ws;
  device.status = 'online';
  device.lastSeenAt = Date.now();
  log(`device online: ${device.id}`);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    device.lastSeenAt = Date.now();
    handleDeviceMessage(device, ws, msg);
  });

  ws.on('close', () => {
    if (device.ws === ws) {
      device.ws = null;
      device.status = 'offline';
      device.lastSeenAt = Date.now();
      log(`device offline: ${device.id}`);
    }
  });
});

server.listen(PORT, HOST, () => {
  log(`relay listening on ${PUBLIC_BASE_URL}`);
  log(`pairing code: ${PAIRING_CODE}`);
});

async function routeHttp(req, res) {
  const url = new URL(req.url ?? '/', PUBLIC_BASE_URL);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end();
    return;
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    json(res, 200, { ok: true, devices: devices.size, tasks: tasks.size });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/browser-devices/pair') {
    const body = await readJson(req);
    const pairingCode = readString(body.pairing_code ?? body.pairingCode);
    if (pairingCode !== PAIRING_CODE) {
      json(res, 401, { ok: false, error: 'Invalid pairing code' });
      return;
    }

    const deviceId = `dev_${randomUUID()}`;
    const token = randomUUID();
    const device = {
      id: deviceId,
      token,
      contextId: readString(body.context_id ?? body.contextId) ?? 'default',
      extensionVersion: readString(body.extension_version ?? body.extensionVersion) ?? null,
      status: 'paired',
      createdAt: Date.now(),
      lastSeenAt: null,
      ws: null,
      hello: null,
    };
    devices.set(deviceId, device);
    json(res, 200, {
      ok: true,
      device_id: device.id,
      device_token: device.token,
      ws_url: `${toWsBaseUrl(PUBLIC_BASE_URL)}/ws/browser`,
      device_name: `OpenCLI ${device.contextId}`,
      user_label: 'OpenCLI Cloud Relay',
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/browser-devices') {
    json(res, 200, {
      ok: true,
      devices: [...devices.values()].map(publicDevice),
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/browser-tasks') {
    const body = await readJson(req);
    const target = resolveTargetDevice(readString(body.device_id ?? body.deviceId));
    if (!target) {
      json(res, 503, { ok: false, error: 'No connected device' });
      return;
    }
    if (!body.command || typeof body.command !== 'object') {
      json(res, 400, { ok: false, error: 'Missing command object' });
      return;
    }

    const taskId = readString(body.task_id ?? body.taskId) ?? `task_${randomUUID()}`;
    const traceId = readString(body.trace_id ?? body.traceId) ?? `trace_${randomUUID()}`;
    const envelope = {
      type: 'command',
      task_id: taskId,
      trace_id: traceId,
      timeout_ms: typeof body.timeout_ms === 'number' ? body.timeout_ms : body.timeoutMs,
      command: body.command,
    };
    const task = {
      id: taskId,
      traceId,
      deviceId: target.id,
      status: 'dispatched',
      command: body.command,
      envelope,
      result: null,
      error: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      acks: [],
    };
    tasks.set(taskId, task);
    target.ws.send(JSON.stringify(envelope));
    json(res, 202, { ok: true, task_id: taskId, trace_id: traceId, device: publicDevice(target) });
    return;
  }

  const taskMatch = url.pathname.match(/^\/api\/browser-tasks\/([^/]+)$/);
  if (req.method === 'GET' && taskMatch) {
    const task = tasks.get(decodeURIComponent(taskMatch[1]));
    if (!task) {
      json(res, 404, { ok: false, error: 'Task not found' });
      return;
    }
    json(res, 200, { ok: true, task: publicTask(task) });
    return;
  }

  json(res, 404, { ok: false, error: 'Not found' });
}

function handleDeviceMessage(device, ws, msg) {
  if (msg.type === 'hello') {
    device.hello = msg;
    device.contextId = readString(msg.context_id ?? msg.contextId) ?? device.contextId;
    device.extensionVersion = readString(msg.extension_version ?? msg.extensionVersion) ?? device.extensionVersion;
    return;
  }

  if (msg.type === 'ping') {
    ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
    return;
  }

  if (msg.type === 'ack') {
    const task = msg.task_id ? tasks.get(msg.task_id) : null;
    if (task) {
      task.acks.push({ status: msg.status, at: Date.now() });
      task.status = msg.status === 'running' ? 'running' : task.status;
      task.updatedAt = Date.now();
    }
    return;
  }

  if (msg.type === 'result') {
    const task = msg.task_id ? tasks.get(msg.task_id) : null;
    if (task) {
      task.status = msg.ok ? 'succeeded' : 'failed';
      task.result = msg;
      task.error = msg.error ?? null;
      task.updatedAt = Date.now();
    }
    ws.send(JSON.stringify({ type: 'result_ack', task_id: msg.task_id }));
  }
}

function resolveTargetDevice(requestedDeviceId) {
  if (requestedDeviceId) {
    const device = devices.get(requestedDeviceId);
    return device?.ws?.readyState === WebSocket.OPEN ? device : null;
  }
  return [...devices.values()].find((device) => device.ws?.readyState === WebSocket.OPEN) ?? null;
}

function publicDevice(device) {
  return {
    id: device.id,
    context_id: device.contextId,
    extension_version: device.extensionVersion,
    status: device.ws?.readyState === WebSocket.OPEN ? 'online' : device.status,
    created_at: device.createdAt,
    last_seen_at: device.lastSeenAt,
    hello: device.hello,
  };
}

function publicTask(task) {
  return {
    id: task.id,
    trace_id: task.traceId,
    device_id: task.deviceId,
    status: task.status,
    command: task.command,
    result: task.result,
    error: task.error,
    acks: task.acks,
    created_at: task.createdAt,
    updated_at: task.updatedAt,
  };
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function json(res, status, value) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(value));
}

function readString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizeBaseUrl(value) {
  return value.replace(/\/+$/, '');
}

function toWsBaseUrl(value) {
  if (value.startsWith('https://')) return `wss://${value.slice('https://'.length)}`;
  if (value.startsWith('http://')) return `ws://${value.slice('http://'.length)}`;
  return value;
}

function log(message) {
  process.stdout.write(`[opencli-cloud-relay] ${message}\n`);
}
