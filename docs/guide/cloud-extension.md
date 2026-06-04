# Private Cloud Extension

OpenCLI can run as a private browser execution node for a trusted SaaS agent. In this mode the Chrome extension connects to your cloud relay, receives OpenCLI `Command` envelopes, executes them with the same Browser Bridge runner used by the local daemon, and returns results over WebSocket.

This private distribution path is intended for development, internal teams, or enterprise-managed installs. It does not require Chrome Web Store submission.

## Architecture

```text
SaaS Agent
  -> Cloud WebSocket Relay
  -> Private OpenCLI Extension
  -> OpenCLI command runner
  -> chrome.debugger / tabs / cookies / downloads
  -> User Chrome
```

The local daemon path still works:

```text
opencli CLI -> local daemon -> extension -> command runner
```

The cloud path adds another command source:

```text
cloud relay -> extension -> command runner
```

## Run the Development Relay

OpenCLI includes a minimal in-memory relay for local integration testing:

```bash
OPENCLI_CLOUD_PAIRING_CODE=opencli-dev \
OPENCLI_CLOUD_RELAY_PORT=8787 \
node scripts/opencli-cloud-relay.mjs
```

The relay exposes:

- `POST /api/browser-devices/pair`
- `GET /api/browser-devices`
- `POST /api/browser-tasks`
- `GET /api/browser-tasks/:task_id`
- `WS /ws/browser`

Production systems should replace the in-memory maps with persistent device, task, and result storage.

## Pair the Extension

1. Build or load the private extension.
2. Open the extension popup.
3. Enter `Cloud URL`, for example `http://127.0.0.1:8787`.
4. Enter the pairing code, for example `opencli-dev`.
5. Click `Pair`.

The extension stores the returned `device_id`, `device_token`, and `ws_url` in `chrome.storage.local`, then connects to the relay.

## Dispatch a Task

Send a command envelope through the relay:

```bash
curl -s http://127.0.0.1:8787/api/browser-tasks \
  -H 'Content-Type: application/json' \
  -d '{
    "command": {
      "id": "cmd_1",
      "action": "navigate",
      "url": "https://example.com",
      "session": "cloud-demo",
      "surface": "browser",
      "windowMode": "foreground"
    }
  }'
```

Then query the task:

```bash
curl -s http://127.0.0.1:8787/api/browser-tasks/<task_id>
```

The extension sends `ack` messages for `received` and `running`, then sends a `result` message. The relay replies with `result_ack`; the extension removes the result from its local outbox after that acknowledgement.

## Message Envelope

Cloud-to-extension:

```json
{
  "type": "command",
  "task_id": "task_123",
  "trace_id": "trace_123",
  "timeout_ms": 120000,
  "command": {
    "id": "cmd_123",
    "action": "screenshot",
    "session": "cloud-demo",
    "surface": "browser"
  }
}
```

Extension-to-cloud:

```json
{
  "type": "result",
  "task_id": "task_123",
  "trace_id": "trace_123",
  "ok": true,
  "result": {
    "id": "cmd_123",
    "ok": true,
    "data": {}
  },
  "finished_at": 1780560000000
}
```

## Reliability Rules

- The extension does not apply domain or action policy checks in this private cloud mode.
- Invalid JSON and malformed envelopes are ignored or returned as protocol errors.
- Completed results are written to an outbox before being sent.
- The relay must send `result_ack` after storing a result.
- Replayed `task_id` values are not executed again; the extension resends the cached result when available.
- Cloud retries that should re-execute browser actions must use a new `task_id`.

