# 私有云控插件

OpenCLI 可以作为可信 SaaS Agent 的浏览器执行节点运行。这个模式下，Chrome 插件主动连接你的云端 relay，接收 OpenCLI `Command`，用和本地 daemon 相同的 Browser Bridge runner 执行浏览器动作，再通过 WebSocket 回传结果。

这个路径面向开发、内部团队或企业托管安装，不需要提交 Chrome Web Store。

## 架构

```text
SaaS Agent
  -> Cloud WebSocket Relay
  -> 私有 OpenCLI Extension
  -> OpenCLI command runner
  -> chrome.debugger / tabs / cookies / downloads
  -> 用户 Chrome
```

原本的本地链路仍然保留：

```text
opencli CLI -> local daemon -> extension -> command runner
```

新增的是云端入口：

```text
cloud relay -> extension -> command runner
```

## 启动开发 Relay

仓库里带了一个最小 in-memory relay，方便本地联调：

```bash
OPENCLI_CLOUD_PAIRING_CODE=opencli-dev \
OPENCLI_CLOUD_RELAY_PORT=8787 \
node scripts/opencli-cloud-relay.mjs
```

它提供：

- `POST /api/browser-devices/pair`
- `GET /api/browser-devices`
- `POST /api/browser-tasks`
- `GET /api/browser-tasks/:task_id`
- `WS /ws/browser`

生产环境应把脚本里的内存 Map 替换成真实的设备、任务和结果存储。

## 配对插件

1. 构建或加载私有插件。
2. 打开插件 popup。
3. 填 `Cloud URL`，例如 `http://127.0.0.1:8787`。
4. 填配对码，例如 `opencli-dev`。
5. 点击 `Pair`。

插件会把 relay 返回的 `device_id`、`device_token`、`ws_url` 保存到 `chrome.storage.local`，然后连接云端 WebSocket。

## 下发任务

通过 relay 发送一个 command：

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

查询任务结果：

```bash
curl -s http://127.0.0.1:8787/api/browser-tasks/<task_id>
```

插件会先回 `received` / `running` ack，执行完成后回 `result`。relay 存好结果后发送 `result_ack`，插件收到 ack 后删除本地 outbox 里的结果。

## 消息格式

云端发给插件：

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

插件回给云端：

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

## 可靠性规则

- 私有云控模式不做域名或 action 权限策略判断。
- JSON 解析失败和格式错误只按协议错误处理。
- 插件先把完成结果写入 outbox，再发送给 relay。
- relay 存好结果后必须发送 `result_ack`。
- 重复 `task_id` 不会再次执行浏览器动作；插件会尽量补发缓存结果。
- 云端如果确实要重新执行浏览器动作，必须生成新的 `task_id`。

