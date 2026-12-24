# Realtime Events

`client.realtime()` gives you the events of your organization as they happen, over a WebSocket or over
Server-Sent Events (SSE).

```typescript
import { SpooledClient } from "@spooled/sdk";

const client = new SpooledClient({ apiKey: process.env.SPOOLED_API_KEY! });
const realtime = await client.realtime();

realtime.on("job.completed", (data) => {
  console.log(`${data.jobId} took ${data.durationMs} ms`);
});
realtime.on("job.failed", (data) => {
  console.error(`${data.jobId} failed: ${data.error}`);
});

await realtime.connect();
await realtime.subscribe({ queueName: "emails" });

process.once("SIGTERM", () => realtime.disconnect());
```

Events are sent as they happen and are not stored: what happens while you are not connected does not
arrive later. Where every event counts, read the state over REST after a reconnect, or use an
outgoing webhook, which is delivered at least once.

## Events

| Event                 | `data`                                         | Sent                                     |
| --------------------- | ---------------------------------------------- | ---------------------------------------- |
| `job.created`         | `jobId`, `queueName`, `priority`               | for a new job                            |
| `job.status_changed`  | `jobId`, `queueName`, `oldStatus`, `newStatus` | after a failure, a cancel or a retry     |
| `job.completed`       | `jobId`, `queueName`, `durationMs`, `result`   | when a job is done                       |
| `job.failed`          | `jobId`, `queueName`, `error`, `retryCount`    | after every failed run                   |
| `worker.registered`   | `workerId`, `queueName`                        | only by newer versions of the API        |
| `worker.heartbeat`    | `workerId`, `status`, `currentJobId`           | only by newer versions of the API        |
| `worker.deregistered` | `workerId`                                     | only by newer versions of the API        |
| `system.health`       | `database`, `redis`                            | every 10 seconds, SSE only               |
| `ping`                | nothing else                                   | every 30 seconds, WebSocket only         |
| `error`               | `message`                                      | for a refused command, or before a close |

- `data` always has a `timestamp` too.
- `job.failed` does not say whether the job runs again. The `job.status_changed` that comes with it
  does: `newStatus` is `pending` or `deadletter`.
- `job.started`, `job.progress`, `queue.paused`, `queue.resumed`, `schedule.triggered` and `heartbeat`
  are in the types from earlier versions, marked as deprecated. The API does not send them.

`realtime.onEvent(listener)` receives all of them as `{ type, timestamp, data }`.

## Subscriptions

Without a subscription you receive every event your API key may see. From the first `subscribe()` on,
an event is delivered when it matches at least one subscription:

```typescript
await realtime.subscribe({ queueName: "emails" });
await realtime.subscribe({ queueName: "reports" });
await realtime.subscribe({ jobId: "9f0c0e2c-0b6b-4b5e-9a49-3d0f7a4d1f11" });

await realtime.unsubscribe({ queueName: "reports" });
```

A filter with several fields matches when all of them do. After the last `unsubscribe()` nothing is
delivered until you subscribe again. `{ workerId }` matches `worker.*` events only; an event that does
not carry a field you ask for does not match.

## Connection

Once `connect()` has succeeded, the client stays connected until you call `disconnect()`. It reconnects
after every drop, waits longer from one failed attempt to the next (`reconnectDelay` up to
`maxReconnectDelay`), gets a new token when the old one is refused, takes a connection that was silent for a
minute for dead, and installs your subscriptions again.

```typescript
const realtime = await client.realtime({
  type: "websocket", // or "sse"
  autoReconnect: true,
  maxReconnectAttempts: 20, // default: no limit
  retryInitialConnect: false, // true: go on after a failed first connect(), until disconnect()
  reconnectDelay: 1000,
  maxReconnectDelay: 30000,
});

realtime.onStateChange((state, error) => {
  // "connecting", "connected", "reconnecting", "disconnected"
  console.log(state, error?.message ?? "");
});

try {
  await realtime.connect();
} catch (error) {
  // The first attempt failed, and nothing goes on in the background: call
  // connect() again later, or set retryInitialConnect.
  console.error(error);
}
```

- `"disconnected"` means that nothing is planned any more: you called `disconnect()`, the first
  `connect()` failed, the attempts are used up, `autoReconnect` is off, or the credential is refused for good
  (a login that is answered with a 401 or 403, or three new tokens in a row). An outage alone never leads
  there once the connection was up; to do something else meanwhile, act on `"reconnecting"`.
- The listener gets the reason as its second argument, with `"reconnecting"` and with a `"disconnected"`
  you did not ask for. If nobody listens when a connection ends for good, it is a Node.js process warning
  (`SpooledRealtimeWarning`).
- `connect()` during the wait for the next attempt tries at once.
- `disconnect()` can be called at any moment. A `connect()` that is still waiting then resolves without a
  connection, no further event is delivered, and the subscriptions are forgotten. What the code after that
  `connect()` subscribes to waits for the next `connect()`. `client.close()` disconnects every realtime
  connection of the client.

## WebSocket or SSE

A WebSocket (the default) carries all subscriptions on one connection. With `type: "sse"` every
subscription is an HTTP stream of its own, which passes proxies that do not allow WebSockets. The
differences:

- An event that two SSE subscriptions ask for (a job and its queue) arrives from both.
- An SSE `{ jobId }` subscription follows the status of that one job: it starts with the current status,
  sends `job.status_changed` alone, and ends when the job is finished. A job that does not exist makes
  `subscribe()` reject. Another failure does so too; the subscription is then opened by the next
  `connect()`, or as soon as possible if the client is connected.
- `system.health` and `error` arrive once per SSE stream.
- After the last `unsubscribe()`, and when the job of the only subscription is finished, no SSE stream is
  left and the state is `"disconnected"`. A WebSocket stays `"connected"`.

A WebSocket that has queue or job filters connects anew when you add a subscription the server cannot
filter by (`{}` or `{ workerId }`). Events of that moment are lost: subscribe before you connect.

The WebSocket client uses the WebSocket class of the runtime. Node.js has one since version 22; it goes
through the dispatcher your program set for `fetch`, with its proxy and certificates. On Node.js 18 and 20 it is
the `ws` package. The class of Node.js does not say why a connection was refused, and after `disconnect()` on a
connection that is dead it can keep the process alive for a minute. The class of the `ws` package tells the
reason and lets go at once, but knows nothing of the dispatcher. To choose it, or a class of your own:

```typescript
import WebSocket from "ws";

const realtime = await client.realtime({ WebSocket });
```

SSE uses the `fetch` you gave to the client.
