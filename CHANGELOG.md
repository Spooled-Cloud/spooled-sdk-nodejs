# Changelog

All notable changes to the Spooled Node.js SDK will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.9.2] - 2026-12-25

### Fixed

- **A web page with status 200 is no longer taken for the API's answer.** While a maintenance page, a
  login page or a parked domain answered, `jobs.create()` resolved without a job, `jobs.cancel()`
  without a cancellation, and a worker reported a result as delivered that the server never got. Such
  an answer is now a `SpooledError` with code `INVALID_RESPONSE`, which does not contain the page.
  Broken JSON gives the same error instead of a `SyntaxError`. `complete`, `fail`, `release` and the
  heartbeats are sent again; all other calls are sent once.
- A worker that got such a page when it registered stayed `running` without an id and never claimed a
  job. `start()` now tries again within the client's `retry` settings and then rejects.
- A worker that stops shortly after an outage deregisters, although the circuit breaker is still open.
  The server listed it as running until its heartbeats were missed, and until then it took a place in
  the plan's worker limit. `workers.deregister()` is now also retried after a network error, a timeout
  or a 5xx.
- A `Retry-After` header that is a date, as some proxies send it, is honored. It was ignored, and the
  next attempt came too early.

## [1.9.1] - 2026-12-24

### Fixed

- A result that is too large for a proxy in front of the API (its own 413 page) now fails the job
  with the reason, as a 413 of the API does. The worker took it for an outage and sent the result
  again until the lease ended.
- A worker that gives a job back which no longer exists no longer takes the answer for one of a
  server that cannot do that.
- The SSE client ends without an error when the stream of a finished job is over. It reported the
  expected end as a failed connection.

## [1.9.0] - 2026-12-24

### Added

- `jobs.release()` and `grpc.queue.release()` give a claimed job back without running it: it can be
  claimed again at once and no retry is counted (API 0.1.134+).
- `workers.list()` takes `limit` and `offset`, and `workers.listPage()` also says whether another
  page follows (API 0.1.135+). Until now only the first 100 workers could be read.
- The webhook event `workflow.cancelled`, `lastRunStatus` of schedules and `updatedAt` of job
  summaries (API 0.1.135+).

### Fixed

- `client.realtime({ retryInitialConnect: true })` no longer rejects when the API cannot be reached
  for the first sign-in. It returns the connection, which signs in on each attempt until it gets
  through. A refused key still rejects at once.

### Changed

- `SpooledWorker` no longer starts a job whose handler has not begun when `stop()` is called, for
  example one from a claim that is answered during the stop. It gives the job back, so another
  worker gets it at once. No `job:completed` or `job:failed` event is emitted for it. With a server
  before API 0.1.134 such jobs run as before.

## [1.8.0] - 2026-12-24

A worker keeps its jobs and results through a short outage, notices every lost
lease and stops when told to, a realtime connection lives until you end it, and an
id from outside can no longer steer a call to another endpoint. Read "Security" and
"Changed" before upgrading: redirects are an error now, a path in `baseUrl` counts,
a backlog is worked off faster, and a realtime connection that was up reconnects
until `disconnect()`, while a first `connect()` that fails is over.

### Security

- **An id can no longer send a call to another endpoint.** Ids went into the URL
  as they were, so an application that passed on an id from its own users could
  be made to call anything its key may call: `jobs.cancel("../queues/orders?delete_jobs=true#")`
  deleted a queue with its jobs. Every method that takes an id now checks it
  before a request leaves. An id that is empty, is `.` or `..`, or contains a
  slash, a backslash, `?`, `#`, `%` or a control character is refused with a
  `ValidationError` (code `INVALID_PATH_PARAMETER`); no id the API issues looks
  like that. Queue names are escaped instead, so every existing name still
  works; only an empty name, `.` and `..` are refused.
- **Redirects are not followed any more.** On a redirect to another host, `fetch`
  sent the `X-Admin-Key` and `X-Webhook-Token` headers along, and after a 301 or
  302 a `POST` arrived as a `GET` without its body, so `jobs.create()` could
  succeed without creating a job. A redirect is now a `SpooledError` with code
  `REDIRECT` and a message that names the target. If your `baseUrl` redirects
  (`http://` to `https://`, an old domain), set it to the final address.
- **`withOptions()` does not mix two identities.** It copied every credential and
  put the new one on top: `withOptions({ accessToken: tenantB })` kept tenant A's
  refresh token, so after the first 401 the client of tenant B acted as tenant A,
  and `withOptions({ apiKey })` on a client with a token kept using the token. A
  new `apiKey` or `accessToken` now replaces the other credentials (`adminKey`
  stays).

- **Newer minimum versions of two packages**, because of advisories against the
  older ones: `ws` 8.23.4 (denial of service by a server's frames:
  GHSA-8862-65x6-997w, GHSA-25qv-j4h4-x525, GHSA-w7p6-25gg-jppr,
  GHSA-rx28-c24h-x234 and earlier ones) and `@grpc/grpc-js` 1.14.6
  (GHSA-f596-whhp-79r4, which concerns gRPC servers).

### Added

- `jobs.claim()`, `jobs.complete()`, `jobs.fail()`, `jobs.heartbeat()`,
  `workers.register()`, `workers.heartbeat()` and `workers.deregister()` take an
  optional last argument `{ signal, timeout, skipRetry }` (type `RequestOptions`).
- **Worker event `job:lease_lost`** with `{ jobId, queueName, leaseId, operation, error }`:
  this worker no longer holds the job, its handler was aborted, and the job runs
  somewhere else. Until now a lost lease only showed in the debug log.
- `ServerError.retryAfter` holds the `Retry-After` of a 5xx response.
- `realtime.onStateChange((state, error) => ...)`: the listener also gets the error
  that ended the connection, or kept it from opening.
- Realtime options `retryInitialConnect`, and `WebSocket` for a WebSocket class of
  your choice, such as that of the `ws` package.
- Realtime: `on()` also takes `system.health`, `ping` and `error`, and every event
  has its `timestamp` on the top level, as the types always said. The option
  `fetch` of the client is used for SSE streams too. New guide: `docs/realtime.md`.
- **`@spooled/sdk/rest`** with `SpooledRestClient`: the client without gRPC and
  realtime, for a browser, an edge runtime or a small bundle (38 kB instead of
  530 kB minified). It needs nothing but `fetch`. A `SpooledWorker` takes it too.
- **`verifyWebhookSignature(rawBody, headers, secret)`** checks that a webhook
  delivery comes from Spooled and is not older than five minutes.
- Endpoints that had no method: `auth.verifyEmail()` and `auth.completeSignup()`,
  without which `auth.startEmailLogin()` led nowhere,
  `organizations.startBillingEmailVerification()` and `verifyBillingEmail()`,
  `billing.createCheckout()`. `startEmailLogin()` takes a `turnstileToken`.
- Filters: `jobs.getStats({ queueName })`, `schedules.list({ queueName, isActive })`,
  `apiKeys.list({ limit, offset })`, `jobs.dlq.purge({ limit })`, and
  `apiKeys.listPage()` and `ingest.listDeliveriesPage()` with `hasMore`: API keys
  after the first 100 could not be reached.
- Fields the API sends: `isSystem` of an API key, `queues` of a new one,
  `deadletterJobs`, `grpc` and `scheduler` of the health answer, `scheduled` of the
  dashboard, `billingEmailVerifiedAt`, `pendingBillingEmail`, `organization` of
  `auth.me()`, `jobStatus` of a schedule run, `status` of a new workflow, the Stripe
  fields of the admin API, and `expiresAt` for a workflow job.
- `grpcUseTls` in the client options, for a gRPC server without TLS on another host.
- gRPC: `scheduledAt` takes a `Date`, and `renewLease()` may leave out
  `extensionSecs`, `jobs.heartbeat()` its `leaseDurationSecs`: the lease keeps its
  length (older servers make it 300 seconds over gRPC).

### Changed

- **A realtime connection that was up reconnects until `disconnect()`.**
  `maxReconnectAttempts` was 10 by default, so an outage of a few minutes left an
  application without events and without an error. The default is no limit now; a
  number you set still counts. The state `disconnected` therefore no longer follows
  an outage (an SSE connection reported it after every failed try): a program that waits for it, to fall back to polling for example, has
  to set `maxReconnectAttempts` or act on `reconnecting`.
- **A first `connect()` that fails is over.** It rejected on both transports, but the
  WebSocket went on in the background (up to 10 attempts), so a program that made a
  new client for the next try had two connections in the end, and a script went on
  running. Now nothing goes on, as it was with SSE, and the state is `disconnected`.
  Set the new option `retryInitialConnect: true` to go on trying until
  `disconnect()`.
- **A credential that is refused ends the connection**: a login that is answered
  with a 401 or 403, three new tokens in a row that are refused, or a token provider
  that throws ten times in a row for another reason than an outage. The state is
  `disconnected`, the state listener gets the error, and without a listener it is a
  process warning (`SpooledRealtimeWarning`).
- **Realtime delivers only what you subscribed to.** After the last `unsubscribe()`,
  after a reconnect and for a `{ workerId }` or `{ scheduleId }` filter the server
  sent every event of the organization, and all of them reached your listeners. The
  client now applies the filters too. No event names a schedule, so a `scheduleId`
  filter matches nothing; it is deprecated.
- **SSE subscriptions add up.** With `type: "sse"` a second `subscribe()` silently
  replaced the first, and `unsubscribe()` closed the connection whatever filter it
  got. Every subscription is a stream of its own now.
- **Leaving a gRPC job stream cancels it.** After `break`, `return` or an exception
  in a `for await` over `streamJobs()` the stream stayed open, and the server went
  on leasing jobs to it that nobody ran, until their leases ended and their retries
  were used up. Another loop over the same stream makes a new call, so a program can
  still take a few jobs and come back; `onConnected` and `onEnd` are called for each
  call. A stream wrapped with `asyncIterableFromStream()` cannot do that: another
  loop over it throws. `close()` ends open streams too. A `processJobs()` stream
  stays open between two `receive()` loops, and what arrives in between is no longer
  lost.
- `onConnected` of a gRPC stream is called when the stream opens. It used to be
  called when it ended, and never for `processJobs()`.
- `disconnect()` while a realtime `connect()` is waiting makes it resolve, without a
  connection. It used to stay pending for ever. After that a `subscribe()` over
  SSE opens no stream until the next `connect()`.
- **A path in `baseUrl` counts.** REST calls ignored it, so an API behind
  `https://example.com/spooled` could not be reached. If your `baseUrl` has a path
  that does not lead to the API, remove it; the error of a call that ends in a 404
  there says so. A trailing `/api` or `/api/v1` is still ignored, because the SDK
  adds it itself.
- **A worker empties a full queue faster.** It claimed once per `pollInterval`, so
  with the defaults it could not run more than 5 short jobs a second. When a claim
  is filled completely, the next one now follows as soon as half of the slots are
  free (at most ten a second), as long as at least half of the API's rate limit is
  left and no claim ran into it in the last 30 seconds. A `pollInterval` above the
  default of 1000 ms still slows the worker down as it always did. After failed
  claims the worker waits longer, up to 10 seconds.
- **`worker.start()` retries the registration** within the client's `retry`
  settings before it rejects, about 7 seconds by default, and can be called again
  after a failure or after `stop()`. With `autoStart: true` the worker keeps
  trying until the server is there.
- **Worker options are checked.** A `concurrency` outside 1 to 100 or a
  `leaseDuration` outside 5 to 3600 (the API refused both on every call), a
  `heartbeatFraction` of 0 or less and `NaN` throw in the constructor. A
  `heartbeatFraction` of 1 or more, which renewed leases too late, counts as 0.9.
- A worker `error` event without a listener is printed as a process warning
  (`SpooledWorkerWarning`), each at most once a minute. It used to disappear.
- A failure message is cut at 4096 bytes, the most the API stores, and marked with
  `... [truncated]`, instead of at 2048 characters.
- **`Retry-After` is waited for in full.** It used to be cut to
  `retry.maxDelay` (30 s), so the retry went out while the limit still held, and
  it was ignored on a 5xx. A 429 or 5xx is now retried after exactly the time the
  server asked for. If that is more than all retries together may wait
  (`maxDelay * maxRetries`, 90 s by default), the call fails at once instead of
  retrying in vain. The exported `calculateDelay()` returns the value uncut too.
- **The circuit breaker counts calls, not attempts.** One failed call with three
  retries counted as four of the five failures that open it. While half-open it
  lets at most `successThreshold` requests through at a time, where it let all of
  them through, and a request that began before the circuit opened no longer
  keeps it open longer.
- **A call aborted through its `signal`** (`HttpClient`, and the calls above)
  rejects with the signal's reason, an `AbortError` by default, instead of a
  `NetworkError`, and does not count as a failure for the circuit breaker.
- `isRetryableError()` is true for a `TypeError` only when `fetch` failed, not for
  a mistake such as a `BigInt` in a payload.
- Retry delays with jitter stay within `maxDelay` (they went up to 25% above it).

### Fixed

- **A short outage no longer costs every job its lease or its result.** Five
  failed calls open the circuit breaker for 30 seconds, as long as the default
  lease, and it also refused `complete`, `fail` and heartbeats in that time, with
  the API long back. Those calls now always go out. The worker also keeps a
  finished result, and repeats it until the server answers or the job's lease has
  ended. A worker's `complete`, `fail` and job heartbeat go out a second time when
  half of the lease that is left (at least 5 seconds) has passed without an answer.
  The first one is not cut off by that: it ends with the lease or with the
  client's `timeout`, so a large result on a slow line still arrives.
- **A worker stops a job it has lost.** Once the job was back in the queue or with
  another worker, the server answered heartbeats with 404, which the worker took
  for a passing failure: the handler ran on beside the new one and kept its slot.
  A 404 now counts as a lost lease, and so does a lease that ends without any
  renewal getting through, for example because the network is gone.
- **What a proxy answers while the API restarts is an outage.** Its 404, 403 or 502
  page was taken for an answer of the API, so a finished job could end as failed. An
  answer is the API's when it has the header `X-Api-Version`, or a body with a
  `code` and a `message`. After any other one a worker repeats its request, so do
  `jobs.complete()`, `jobs.fail()` and the heartbeats, and a realtime connection goes
  on trying.
- **A worker from `@spooled/sdk/worker` notices a lost lease.** Each bundle of
  the package (root and `./worker`, ESM and CommonJS) carries its own copy of the
  error classes, so an error thrown by a client from `@spooled/sdk` was not
  recognised by a worker from `@spooled/sdk/worker`: the handler of a job that
  another worker had taken over ran on, and its result was sent with the dead
  lease. `instanceof` now works for every SDK error class whichever bundle made
  the error, in your code too.
- **A `complete` or `fail` whose answer got lost succeeds.** The SDK repeats the
  request, and the server answers that the job is already settled; that answer
  was thrown as a `ConflictError` or `NotFoundError`, and the worker emitted
  `error` instead of `job:completed` or `job:failed`. After an attempt that never
  got to the server (a 429, a refused connection) the same answer stays an error.
- **A result that cannot be sent fails the job with the reason.** A `BigInt`, a
  cycle, or more than the API accepts left the job `processing` until its lease
  ended, and it ran again to the same end, up to `maxRetries` times.
- A handler that throws a value without a text form, such as
  `Object.create(null)`, no longer ends the process.
- **`stop()` waits, and does not wait for ever.** A second call returned at once in
  the middle of the drain, so `await worker.stop(); process.exit()` in two signal
  handlers dropped running jobs. A call during `start()` was ignored, and the
  worker went on to claim jobs. A server that did not answer held it up far beyond
  `shutdownTimeout`; it now takes at most 5 seconds longer, and nothing of the
  worker keeps the process alive afterwards.
- A worker option passed as `undefined` keeps its default. An unset
  `leaseDuration` sent heartbeats without a pause, an unset `pollInterval` claims.
- A worker the server has no record of any more registers again under its id.
- The rejection of an async event listener is no longer an unhandled rejection.
- **`timeout` covers the whole answer.** It ended when the response headers
  arrived, so a body that stalled blocked the call for minutes.
- A trailing slash in `baseUrl` broke realtime connections, which asked for
  `//api/v1/ws`.
- **An option passed as `undefined` keeps its default** in `retry` and
  `circuitBreaker`. `retry: { maxRetries: undefined }` made every call fail
  without a request, and `circuitBreaker: { timeout: undefined }` kept an opened
  breaker open for good. `NaN` is now refused with an error that names the option.
- **`close()` also ends the realtime connections** the client made. They stayed
  open and kept the process alive.
- `withOptions()` keeps a custom `wsUrl`; it fell back to the address derived from
  `baseUrl`.
- An `accessToken` passed to the constructor is refreshed when its `exp` has
  passed, instead of after a 401 on every first call, and `autoRefreshToken: false`
  also holds for realtime connections.
- **A WebSocket on Node.js 22 survives an outage.** The WebSocket built into that
  version reports a refused connection in a way the client did not know: after one
  failed reconnect it stayed `connecting` for good, and a first `connect()` to a
  server that was away never ended. It does not say why the server refused it, so
  the client then tries one new token.
- **`disconnect()` ends a realtime connection at any moment.** After a failed
  reconnect two attempts were planned at once, and one of them survived
  `disconnect()`; one during `connect()` was undone when the token or the
  connection arrived. With the `ws` package it also no longer waits for the other
  side of a connection that is dead, which kept the process alive for minutes.
- A realtime connection gets a new token after a 401 on every version of Node.js,
  and after the server closed it because the token ran out. After a 403, which a
  firewall can send too, it tries that once and not on every attempt.
- A realtime connection that died without a word (a cable pulled, a server that
  stands still) is noticed after a minute and replaced, and a `connect()` that gets
  no answer ends after 30 seconds.
- A state listener that throws no longer ends reconnecting, and with it the process.
- An SSE stream does not follow a redirect, and an unknown job id in
  `subscribe({ jobId })` is refused once instead of being asked for again and again.
- **TypeScript projects that compile to CommonJS can import the package** with
  `module` set to `node16` or `node18` (it was error TS1479), and
  `@spooled/sdk/worker` with `moduleResolution: "node"`.
- **A gRPC stream that fails before anybody reads it no longer ends the process.**
  The loop gets the error when it starts, and `onError` hears of it at once.
- **gRPC payloads and results arrive like over REST.** A `Date`, a `URL` and every
  other object with `toJSON()` became `{}`, `undefined` became `null`, a function
  its source text and `NaN` something other than `null`.
- `grpc.queue.enqueue({ scheduledAt })` works with an ISO string, which was always
  refused although the types allow it. A `Date` was sent as 1970, so the job ran at
  once. A text that is no time is a `ValidationError`.
- `workflows.get()` left out `description`, `startedAt` and `metadata`, and
  `workflows.jobs.*` the times and tags of a job. The type of a job's status has
  `"queued"` and `"running"`, which the API never sends, and not `"scheduled"` and
  `"processing"`, which it does. It stays as it is, so that an exhaustive `switch`
  still compiles; read the real names with `job.status as JobStatus`.
- `timeout: Infinity` made every gRPC call fail. It means no deadline.
- A gRPC method that the server does not know (`UNIMPLEMENTED`) is a `ServerError`
  with `statusCode` 501, and a 501 is not worth a retry any more.
- A payload that cannot be written as JSON throws its `TypeError` at once, not
  after three retries, and does not count as a failure of the API.

### Documentation

- The types and examples name what the API really sends in realtime events. Events
  that never come (`job.started`, `job.progress`, `queue.paused`, `queue.resumed`,
  `schedule.triggered`, `heartbeat`) and fields that never do (`willRetry`, the
  `hostname` of `worker.registered`) are marked as deprecated.
- The webhook token of the organization does not sign the webhooks you receive, as
  the comments of `getWebhookToken()` said: the `secret` of the webhook does.
- `docs/configuration.md` said that the SDK reads environment variables; it does
  not. `docs/workflows.md` read the results of earlier jobs from a payload field that
  nobody fills. `docs/resources.md` described several answers that look different.
- `dependencies` in the answer of `workflows.jobs.addDependencies()`, and
  `organizationId`, `orderBy` and `orderDir` of `schedules.list()`, are deprecated:
  the API neither sends nor reads them.
- `docs/grpc.md`: the long worker example could never finish a job, because it
  settled under another worker id than it claimed with. Stream errors are those of
  `@grpc/grpc-js`, with the numeric status as `code`, not SDK classes.
- `docs/workers.md` showed a `NonRetryableError` that the worker never looked at.
  It now says how to end a job that must not run again, and describes polling,
  starting and lost leases.
- The keys inside `customLimits` of `admin.updateOrganization()` are the API's own
  snake_case names; the type and `docs/resources.md` list them.
- `docs/configuration.md` gave the wrong jitter for retry delays.

## [1.7.0] - 2026-11-16

A plan quota or an over-size payload over gRPC carries the same error as over
REST, gRPC queue stats are numbers, cancelling a gRPC stream ends it quietly, and
worker handlers can type their payload. Four changes alter what existing code
sees at run time; read "Changed" before upgrading.

### Added

- **`worker.process<TPayload>()` types `ctx.payload`.** `JobContext` and
  `JobHandler` take an optional payload type parameter (default `JsonValue`), so
  `worker.process<{ to: string }>(async (ctx) => { const { to } = ctx.payload; ... })`
  compiles without a cast. A handler typed as `(ctx: JobContext<T>) => ...` infers
  it. The type is not checked at run time. Handlers written without a type
  argument compile as before.

### Changed

- **A plan quota over gRPC is now a `RateLimitError` with code `QUOTA_EXCEEDED`.**
  The server reports plan caps ("Daily job limit reached", "active jobs limit
  reached (10/10)") and per-second rate limits with the same `RESOURCE_EXHAUSTED`
  status, and the gRPC client gave both the code `RATE_LIMIT_EXCEEDED`, so
  `error.code === "QUOTA_EXCEEDED"` matched REST quotas only. A `RESOURCE_EXHAUSTED`
  whose message says a limit was reached and that carries no `retry-after` trailer
  now has code `QUOTA_EXCEEDED`, the code REST uses (an over-size payload is the
  exception: see the next entry). `isQuota` was already `true`
  for these errors and stays `true`, and they are still not retried. Code that
  matched `RATE_LIMIT_EXCEEDED` to catch a gRPC quota must match `QUOTA_EXCEEDED`
  or check `error.isQuota`. A `retry-after` trailer, when present, is now read
  into `rateLimitInfo.retryAfter`.
- **An over-size payload over gRPC is now a `PayloadTooLargeError` with code
  `PAYLOAD_TOO_LARGE`.** Enqueue rejects a payload over the plan's size limit with
  `RESOURCE_EXHAUSTED` "payload size limit reached (X/Y) on plan …", which the
  gRPC client threw as a `RateLimitError` (code `RATE_LIMIT_EXCEEDED`). REST
  answers the same request with 413 `PAYLOAD_TOO_LARGE`, so the gRPC client now
  throws the same `PayloadTooLargeError` (`statusCode` 413, not retried). Code
  that caught it as a `RateLimitError` must catch `PayloadTooLargeError` or match
  `PAYLOAD_TOO_LARGE`.
- **`grpcClient.queue.getQueueStats()` returns its counters as numbers.** The
  int64 fields (`pending`, `scheduled`, `processing`, `completed`, `failed`,
  `deadletter`, `total`, `maxAgeMs`) arrived as decimal strings. They are now
  numbers whenever they fit in `Number.MAX_SAFE_INTEGER`; a larger value stays a
  string, so the type is still `number | string`. Code that compared them with
  strings must compare with numbers.
- **Cancelling a gRPC stream from the client ends it without an error.**
  `stream.cancel()`, or aborting the `signal` passed to `streamJobs()` or
  `processJobs()`, made the `for await` loop throw `1 CANCELLED: Cancelled on
client` and called `onError`. A cancel the caller requested now ends the loop
  normally and calls `onEnd` once. A `CANCELLED` status the client did not request
  is still thrown. Cancelling a stream before iterating it no longer leaves an
  unhandled `error` event that crashed the process.

### Documentation

- Every TypeScript snippet in `README.md` and `docs/*.md` now compiles against
  the built package (`strict`, apart from implicit-`any` callback parameters in the
  raw `@grpc/grpc-js` examples). Fixed: the README imported a `Queue` type that is
  not exported (use `QueueConfig`); `docs/getting-started.md` read queue stats as
  `pending`/`processing` (they are `pendingJobs`/`processingJobs`) and usage as
  `usage.active_jobs` (it is `usage.usage.activeJobs`); `docs/workflows.md` read
  `dependsOn`/`dependedOnBy` from `getDependencies()` (they are `dependencies` and
  `dependents`); `docs/resources.md` gave bulk items a `maxRetries` the API ignores
  (use `defaultMaxRetries`), showed the wrong bulk result shape (it is
  `{ succeeded, failed, total, successCount, failureCount }`), wrote `deadLetter`
  for `deadletter`, omitted the `queueName` that `queues.updateConfig()` requires,
  passed `enabled` to schedules (use `isActive`, or `pause()`/`resume()`) and
  called `admin.createApiKey()` without the organization id; `docs/grpc.md`
  checked `error.code === grpc.status.RESOURCE_EXHAUSTED` on an SDK error, which
  never matches (check `error instanceof RateLimitError && error.isQuota`).
- Worker examples no longer pin a fixed worker id, and they stop the worker on
  SIGINT as well as SIGTERM. Worker ids are global across all Spooled accounts, so
  ids such as `worker-1`, or a bare host name that machines of other accounts
  share (AWS defaults such as `ip-172-31-5-17`), are rejected with HTTP 409. The
  examples omit the id (the server generates one) or read `SPOOLED_WORKER_ID`,
  and `docs/workers.md` builds a stable id from a prefix, the host name and a
  random suffix generated once and kept. Without a SIGINT handler, Ctrl+C kills
  the process before `stop()` runs and the worker keeps its slot until its
  heartbeats are missed.
- The README says where to get an API key (https://spooled.cloud/signup/).
- The examples say `npx tsx examples/<name>.ts`; `npx ts-node` fails with
  `Cannot find module .../src/index.js`.

## [1.6.0] - 2026-10-16

A WebSocket client no longer reconnects forever when the server keeps accepting
and closing the connection, and a lost lease over gRPC is reported with the same
error code as over REST. One change affects code that checks the error code of a
gRPC call; read "Changed" before upgrading.

### Changed

- **A lost lease over gRPC is now `ConflictError` with code `LEASE_EXPIRED`.**
  The gRPC `complete`, `fail` and `renewLease` calls used to report a lost
  lease (`FAILED_PRECONDITION` with the message "Lease expired", or the message
  saying that `lease_id` does not match the job's current lease) as a
  `ConflictError` with code `CONFLICT`. The error class and its `statusCode` are
  unchanged, so `instanceof ConflictError` checks keep working. Only the `code`
  differs: it is now `LEASE_EXPIRED`, the code REST has always used for the same
  event. Code that matched `CONFLICT` to detect a lost lease over gRPC must match
  `LEASE_EXPIRED` instead. Any other `FAILED_PRECONDITION`, such as completing a
  job that is already completed, is still a `ConflictError` with code `CONFLICT`.
  `SpooledWorker` already stops on `LEASE_EXPIRED`, so a worker whose heartbeat,
  `complete` or `fail` call goes through the gRPC client now handles a lost lease
  like one reported by REST: it aborts `ctx.signal`, stops renewing the lease,
  does not ack the job, and does not emit the rejection as a worker `error`.

### Fixed

- **The WebSocket client no longer reconnects forever when the server accepts the
  connection and closes it at once.** The attempt counter was reset as soon as a
  socket opened, so a server that accepted the upgrade and then closed it (for
  example close 1011 after an `Error` frame, when the event channel cannot be
  opened) refilled the budget on every cycle and the client retried without end.
  The counter is now reset only after a connection has stayed open for 30
  seconds, the same window the SSE client uses. A connection that closes sooner
  keeps counting toward `maxReconnectAttempts` (10 by default), the delay keeps
  backing off, and the client gives up once the budget is spent. A text frame
  does not count as proof that the connection is healthy.
- **`disconnect()` after a stable connection resets the attempt budget.**
  `disconnect()` removes the close handler, so the counter was never refilled
  and the next `connect()` on the same client could give up after one more drop.
  A connection that was open for 30 seconds or longer now resets the counter when
  you disconnect. One that was closed sooner keeps its count.

## [1.5.1] - 2026-10-15

### Fixed

- `RetryDlqResponse` declares `skippedJobs?: string[]`. The backend has sent
  `skipped_jobs` since 0.1.121 (jobs left dead-lettered because reviving their
  workflow would pass the plan's workflow cap) and the SDK already returned it
  at runtime, but TypeScript code could not read it without a cast.

## [1.5.0] - 2026-10-15

Large integers in job data keep their digits, a worker stops working a job whose
lease it has lost, and the SSE client can authenticate in a browser. One change
affects code that reads large integers out of job data; read "Changed" before
upgrading.

### Changed

- **Behavior change: integers above 2^53 in user-owned JSON are now returned as
  decimal strings.** Inside `payload`, `result`, `tags` and the other free-form
  fields (`metadata`, `settings`, `details`, `extra`, `payloadTemplate` and
  `customLimits`), an integer whose magnitude is greater than 2^53 used to be
  returned as a rounded number: `1234567890123456789` arrived as
  `1234567890123456768`, silently, with no error. The SDK parsed every response
  with `response.json()`, which turns each number into a float64. The API sends
  the exact digits, so the SDK now parses the text itself and returns those
  integers as strings (`"1234567890123456789"`). This applies to REST responses
  and to events from the SSE and WebSocket clients. Integers up to and including
  2^53, floats, and every number outside those fields (counters, timestamps,
  `retryCount` and so on) are still `number`s. `JsonValue` is unchanged, so this
  does not show up as a type error: code that reads such an id from a job and
  treats it as a `number` now gets a `string`. Use the string as it is, or pass
  it to `BigInt()`. What you send is unchanged. gRPC cannot do this:
  `google.protobuf.Struct` stores every number as a float64, so over gRPC an
  integer above 2^53 is already rounded before the SDK sees it. Send such values
  as strings on that path; the `GrpcJob` documentation says so.

### Fixed

- **The SSE client authenticates when it uses the platform `EventSource`.** In a
  browser, and with the `EventSource` global of recent Node versions, the client
  passed the `Authorization` header through a `fetch` option that the platform
  constructor ignores, and a browser `EventSource` cannot set headers at all. The
  request went out without a credential. It now sends the JWT as the `token`
  query parameter, the same credential the WebSocket client sends. The
  `eventsource` package, which the SDK uses when there is no platform
  `EventSource`, still sends the `Authorization` header and keeps the token off
  the URL. The debug log prints the URL before the token is added, so the token
  does not reach debug output.
- **A worker stops working a job whose lease it lost.** A job heartbeat answered
  with HTTP 409 `LEASE_EXPIRED` (the lease timed out, or `lease_id` no longer
  matches the job's current lease) was only logged. The handler kept running and
  then completed or failed the job with the stale lease, while another worker
  could be running the same payload. The worker now aborts `ctx.signal` with that
  error, stops renewing the lease and the job timeout, and frees the concurrency
  slot at once, even if the handler ignores the abort or never returns. The
  handler's late result is dropped, and the job is never completed or failed by
  that worker. Other heartbeat failures, such as a dropped connection or a 5xx,
  are still only logged, and the next beat may renew the lease in time.
- **A `complete` or `fail` rejected with `LEASE_EXPIRED` is no longer emitted as
  a worker `error`.** The job belongs to whoever holds it now, so it is not a
  worker failure. It is logged at debug level and the handler is signalled as
  above. Any other failure to report a result, including another 409, is still
  emitted as `error`.

## [1.4.1] - 2026-10-13

Dependency security patch. The SDK's code and API are unchanged from 1.4.0.

### Security

- **`@grpc/grpc-js` floor raised to `^1.14.5`** (was `^1.14.3`), so installing
  the SDK can no longer resolve 1.14.0 to 1.14.4, which are affected by
  GHSA-m9gg-hp2v-232j (high: in some configurations `getAuthContext` reports
  unauthorized certificates as authorized) and GHSA-f596-whhp-79r4 (low: a
  server sends some error messages thrown by method handlers to the client).
  Both advisories describe grpc-js server behaviour; the SDK only creates gRPC
  clients, but its range decides which grpc-js an application installs and may
  share. The lockfile resolves 1.14.6. `@grpc/proto-loader` is `^0.8.1`.
  `npm audit --omit=dev` reports no vulnerabilities.
- Development dependencies only (not in the published package): `vitest` and
  `@vitest/coverage-v8` are `^4.1.11` (GHSA-82fw-gwwq-j7x9 in
  `@vitest/mocker`), and `npm audit fix` updated the lockfile's transitive
  `brace-expansion`, `js-yaml`, `nanoid`, `postcss`, `source-map-js` and
  `@humanfs/node`. `npm audit` reports no vulnerabilities.

### Changed

- **CI on every push and pull request.** `.github/workflows/ci.yml` runs
  `npm ci`, lint, typecheck, `typecheck:examples`, build and tests on Node 22
  and 24 for each push to `main` and each pull request. These checks used to run
  only in the tag publish workflow.
- The publish workflow runs on Node 22 instead of Node 20, which is end of life.
  Its Trusted Publishing and provenance setup (npm 11, OIDC,
  `npm publish --provenance`) is unchanged.

## [1.4.0] - 2026-10-12

Support for Spooled API 0.1.122 and fixes from the final production
verification of 2026-10-12 (findings SDKNP-32 to SDKNP-39). No method, type or
field was renamed or removed, and most of the release is new methods, fields
and optional parameters. A few results and types do change for code written
against 1.3.0; see "Upgrade notes". Servers older than API 0.1.122 ignore the
new list filters and do not send the new fields, which are optional in the
types.

### Upgrade notes

- **gRPC streams return plain objects.** `streamJobs()` and
  `processJobs().receive()` now return `payload` and `result` as plain
  objects, as `dequeue()` and `getJob()` do, not the raw protobuf `Struct`.
  Delete any workaround that unwraps it (`payload.fields.x.stringValue`, a
  hand-written Struct decoder): it no longer finds a `fields` object.
- **`processJobs().send({ complete })` encodes `result` itself.** Pass the plain
  object. Delete any pre-encoding of `result` to a `Struct`: the SDK would
  encode it a second time and the job's result would be `{ fields: ... }`.
- **Unknown gRPC status numbers come back as strings.** A job status newer than
  the SDK's proto used to arrive as a number although `status` is typed as a
  string; it is now `"42"`. Known statuses are unchanged.
- **The circuit breaker no longer counts 429s.** A burst of rate-limit 429s no
  longer ends in `CircuitBreakerOpenError`; the retry layer waits for
  `Retry-After` instead. If you relied on 429s to open the breaker, pass
  `circuitBreaker: { isFailure }` with a predicate that returns `true` for
  `RateLimitError` and falls back to `isCircuitBreakerFailure`.
- **Four new `WebhookEventType` members** (`job.deadlettered`, `job.retried`,
  `workflow.completed`, `workflow.failed`) can break a `switch` over the type
  that has no `default` branch and checks exhaustiveness with `never`. Handle
  them or add a `default`.
- **`DlqOperations` gained `listPage`.** Code that calls `client.jobs.dlq` is
  unaffected; a hand-written fake or wrapper typed as `DlqOperations` (or
  `JobsResource["dlq"]`) must add the method.
- **`ListJobsParams.status` also takes a list of statuses.** Passing one status
  is unchanged; code that reads `status` off a `ListJobsParams` value as a
  single status must handle both.

### Fixed

- **Rate-limit 429s no longer open the circuit breaker.** The breaker counted
  every retryable error, and a per-second 429 is retryable, so a burst above
  the plan limit opened it after five 429s: every call on the client, including
  the retries that `Retry-After` had already scheduled, then failed with
  `CircuitBreakerOpenError` for 30 s. No 429 counts toward the breaker now; the
  retry layer handles rate limiting. Network errors, timeouts, 408 and 5xx still
  count. The default predicate is exported as `isCircuitBreakerFailure`; an
  `isFailure` you pass yourself (to `new CircuitBreaker()`,
  `createCircuitBreaker()` or the client's `circuitBreaker` option) still
  replaces it and is still called as a method of those options, as in 1.3.0.
  (SDKNP-32)
- **gRPC proto matches the backend.** `proto/spooled.proto` is the backend's
  file again: `FailRequest.retry` is `optional bool`, so `fail({ retry: false })`
  is sent with field presence and dead-letters the job whatever its
  `maxRetries`, and `RegisterWorkerRequest.worker_id` (field 7) exists, so
  `workers.register({ workerId })` keeps a stable id instead of dropping it.
  `fail()` still sends `retry: true` when you leave it out. (SDKNP-33)
- **gRPC streams decode like the unary calls.** `streamJobs()` and
  `processJobs().receive()` returned the raw protobuf `Struct`
  (`{ fields: { ... } }`) as `payload` and `result`; they now return plain
  objects, as `dequeue()` and `getJob()` do. `processJobs().send({ complete })`
  encodes `result` as a `Struct`; it was sent as a plain object and lost.
  A stream that receives an item it cannot decode is cancelled before the
  iterator throws the decode error; the call used to stay open. The CANCELLED
  error that the cancel causes does not replace the decode error or reach
  `onError`. (SDKNP-39)
- A gRPC job status newer than the SDK's proto is returned as a string (`"42"`)
  instead of a number. (SDKNP-38)
- `jobs.list()` sends a `Date` filter as ISO 8601; `String(date)` is not
  RFC 3339 and the API answered 400. An empty status list sends no filter.
  (SDKNP-34)
- `require("@spooled/sdk/package.json")` works: `./package.json` is in the
  `exports` map. (SDKNP-35)

### Added

- **Job search** (API 0.1.122): `jobs.list()` and `jobs.dlq.list()` take `q`,
  `jobType`, `createdAfter` and `createdBefore`, and `jobs.list()` a status list
  (`status: ["failed", "deadletter"]`). `jobs.listPage()` and
  `jobs.dlq.listPage()` return `{ data, hasMore }` with `hasMore` from the
  `X-Has-More` header. New types `JobSearchParams` and `ListPage<T>`.
- **Job history:** `jobs.history(id, { order, limit, offset })` and
  `jobs.historyPage()` for `GET /jobs/{id}/history` (`JobHistoryEvent`,
  `JobHistoryParams`, `JobHistoryEventType`).
- **Worker counters:** `jobsProcessed` and `jobsFailed` on `Worker` and
  `WorkerSummary`.
- **Webhook events and formats:** `WebhookEventType` has `job.deadlettered`,
  `job.retried`, `workflow.completed` and `workflow.failed`; webhooks take and
  return `format` (`WebhookFormat`: `json`, `slack`, `discord`, `teams`).
- **Inbound webhook log:** `ingest.listDeliveries()` for
  `GET /webhooks/deliveries`, filtered by `status`, `since` and `queueName`
  (`InboundWebhookDelivery`, `ListInboundDeliveriesParams`).
- **Rate-limit info:** `client.getRateLimitInfo()` returns `X-RateLimit-Limit`,
  `-Remaining`, `-Reset` (Unix seconds, as a `Date`) and `-Scope` from the most
  recent response that carried them; `RateLimitInfo.scope` is new and is also
  filled on `RateLimitError.rateLimitInfo`.
- `GrpcRegisterWorkerRequest.workerId`.
- **Circuit breaker types:** `CircuitBreakerOptions` and `CircuitStateChange`
  are exported. `createCircuitBreaker()` and the client's `circuitBreaker`
  option accept `isFailure` and `onStateChange` in their types; both were
  honoured at run time, but a TypeScript object literal carrying them was
  rejected. `ResolvedConfig["circuitBreaker"]` is now `CircuitBreakerOptions`.
  These types are only widened, so 1.3.0 code that uses them compiles unchanged.

### Documentation

- README and docs: the API sends `X-RateLimit-*` headers (they said it did
  not); `leaseId` is required on `complete`, `fail` and `heartbeat` (a call
  without it is a 422, since 2026-07); the new events, `format`, job search,
  history, worker counters and inbound log; the gRPC `Struct` payload limits
  (only a JSON object travels, integers at or above 2^53 lose precision); `/metrics` is
  token-protected on Spooled Cloud. `docs/grpc.md` gained an SDK client section
  and its raw `@grpc/grpc-js` examples now encode `Struct` payloads, use
  `batchSize` and the real `ProcessJobs` messages. (SDKNP-36)
- `examples/grpc-streaming.ts` uses `SpooledGrpcClient`; the raw version sent
  JSON strings as `Struct` payloads and settled jobs without `workerId` and
  `leaseId`, so it failed against the API. `examples/workflow-dag.ts` compiles
  against `JsonValue` payloads again (`npm run typecheck:examples` passes).

### Tooling

- `npm run typecheck` also compiles `tests/types` (`tsconfig.types.json`), the
  compile-only tests for the circuit breaker option types.
- `scripts/test-local.ts` matches the current API: it sends `leaseId`, accepts
  `sp_` keys, expects a token-protected `/metrics`, checks the API 0.1.122
  surface and the gRPC `retry: false` dead-letter, and skips unauthenticated
  organization sign-up and email login unless `RUN_UNSAFE=1` (on by default only
  for a localhost `BASE_URL`). `scripts/test-production.ts` starts it through a
  shell on Windows, and `scripts/verify-production.ts` accepts `sp_live_` and
  `sp_test_` keys. (SDKNP-37)

## [1.3.0] - 2026-10-10

A reliability pass on the worker and the HTTP layer, from the 2026-10-10 deep
bug hunt (findings SDKNP-01 to SDKNP-28). It changes shutdown, ack and timeout
behaviour, hence the minor bump.

### Changed (behaviour)

- **`worker.stop()` drains.** It stops claiming, then lets running handlers
  finish for up to `shutdownTimeout`. A handler that returns is completed and
  one that throws is failed, even though a stop was requested meanwhile; before,
  every in-flight result was dropped and the deregister re-queued the job, so it
  ran twice. `ctx.signal` is no longer aborted merely because a stop was
  requested: it is aborted only for handlers still running when
  `shutdownTimeout` ends, and those are failed with "Worker shutdown timeout".
  The worker heartbeat keeps running while it drains, a claim already on the
  wire is drained too, and the worker deregisters last. (SDKNP-01)
- **`timeoutSeconds` is enforced.** A handler that runs longer than the job's
  `timeoutSeconds` is aborted, the worker emits `job:timeout` (declared but never
  emitted before) and fails the job with "Job timeout exceeded" instead of
  extending its lease forever. (SDKNP-16)
- **Acks are retried.** `jobs.complete`, `jobs.fail`, `jobs.heartbeat` and
  `workers.heartbeat` now retry network errors, timeouts, 5xx and 408 within the
  configured retry budget; the server answers a replay with 409, so it is safe.
  An ack that still fails after the retries emits the worker `error` event.
  `jobs.create` with an `idempotencyKey` is retried the same way. (SDKNP-05,
  SDKNP-22)
- **Failure text is always accepted.** `jobs.fail` (and so the worker) sends
  "Job failed" for empty text and truncates text over 2048 characters (by
  character, never mid-surrogate); the API rejects both with a 400 that left the
  job processing until its lease expired.
- **Plan quotas are not retried.** A 429 with code `QUOTA_EXCEEDED` (or the
  older plain-text "... limit reached" without `Retry-After`) is a quota:
  `RateLimitError.isQuota` is `true`, it is never retried and no longer counts
  toward the circuit breaker, so an enqueue over the daily cap can no longer
  block every other call on the client. (SDKNP-06)
- **gRPC `fail` retries by default.** `retry` now defaults to `true` (unary
  `fail` and `ProcessJobs`); omitting it sent proto3 `false`, which dead-lettered
  the job on its first failure whatever `maxRetries` said. Pass `retry: false`
  to dead-letter on purpose. (SDKNP-17)
- Realtime SSE: a stream the server ends after a terminal job status (or an
  `error` frame) is no longer reconnected, so the terminal event is no longer
  replayed forever. A connection must stay up for 30 s before it refills the
  reconnect budget, so `maxReconnectAttempts` is reachable; a new token is minted
  only after a 401/403, not on every retry. (SDKNP-15, SDKNP-23)

### Fixed

- `client.realtime()` no longer replaces the REST bearer. The realtime JWT used
  to be installed as the HTTP client's token, so an API-key client started
  failing every REST call with 401 once that JWT expired (24 h). The realtime
  layer keeps its own cached JWT and re-mints it near expiry. (SDKNP-02)
- Concurrent 401s with a refresh token all recover through one shared refresh;
  before, only one request did and the rest threw `AuthenticationError`.
  (SDKNP-07)
- `queues.pause(name)` without a reason no longer sends `Content-Type:
application/json` with an empty body (the API answered 400). Requests without
  a body now send no `Content-Type`. (SDKNP-08)
- HTTP 422 is mapped to `ValidationError` (its `statusCode` stays 422). (SDKNP-14)
- `queues.delete(name, { deleteJobs: true })` sends `delete_jobs=true`, which the
  API requires for a queue without a stored config or with pending jobs. (SDKNP-09)
- `workflows.jobs.list/get/getStatus` no longer fabricate `key: ""`. The API does
  not return a job's key, so `key` is now optional and `undefined`; take the
  key to job ID mapping from `workflows.create()`. (SDKNP-18)
- gRPC `leaseId` is required in `GrpcCompleteRequest`, `GrpcFailRequest` and
  `GrpcRenewLeaseRequest` (the server rejects a settlement without it).
  (SDKNP-17)
- A clean `worker.stop()` leaves no 30 s timer holding the process open, the
  `stopped` event carries the real `workerId`, and a failed `autoStart` is an
  `error` event instead of an unhandled rejection. (SDKNP-19, SDKNP-20, SDKNP-21)
- gRPC TLS detection treats `[::1]:port` and `::1` as local. (SDKNP-24)
- Admin-only clients (`new SpooledClient({ adminKey })`) can be constructed.
  (SDKNP-28)
- `CreateJobParams.completionWebhookSecret` is supported. (SDKNP-25)
- README: the organization usage example matches the real response shape.
  (SDKNP-27)

### Deprecated

- `ingest.github()`, `ingest.stripe()` and `organizations.clearWebhookToken()`
  call routes the API removed or always rejects. They now throw the new
  `UnsupportedOperationError` (code `UNSUPPORTED_OPERATION`) without a network
  call, with a message that names the replacement (`ingest.custom`,
  `organizations.regenerateWebhookToken`). They are marked `@deprecated` and
  will be removed in the next major release. (SDKNP-10, SDKNP-26)

### Added

- `UnsupportedOperationError`, `RateLimitError.isQuota`, `DeleteQueueOptions`,
  `CreateJobParams.completionWebhookSecret`, and the `idempotent` /
  `skipAuthRefresh` options on `HttpClient` requests.

## [1.2.1] - 2026-09-26

### Fixed

- **SSE realtime received nothing.** The API names every SSE frame
  (`event: job.completed`), and an `EventSource` hands named frames only to
  `addEventListener(name, ...)`; the client listened on `onmessage` alone, so
  `realtime({ type: 'sse' }).on(...)` never fired. It now listens for every
  event name the API sends.
- **`subscribe({ queueName })` over SSE streams job events.** It connected to
  `/events/queues/{name}`, which only carries `queue.stats`; it now uses
  `/events?queue={name}`, so `on('job.created')` fires for that queue. Needs
  API 0.1.114+, where `/api/v1/events` started forwarding job events.

## [1.2.0] - 2026-09-10

A contract-parity pass against the backend: every fix below is a place where
this SDK's route, request shape, or response typing disagreed with what the API
actually serves. Pair it with backend `0.1.112`, which supplies the response
fields several of these now read.

### Fixed

- Schedule `payloadTemplate` / `tags` / `metadata` are now `JsonValue`.
  They were typed `JsonObject`, so a string, array, or boolean from
  create/get did not type-check (backend `serde_json::Value`).
- Job `payload` / `result` / `tags` (and claim/complete) are now `JsonValue`.
  They were typed `JsonObject`, so a string, array, or boolean from
  `GET /jobs/{id}` did not type-check (backend `serde_json::Value`).
- `ingest.custom` now maps OpenAPI `WebhookResponse` (`jobId`, `queueName`,
  `status`). It previously returned `void`, so the created job id was dropped.
  An empty 200 still maps to an empty object.
- `auth.validate` now maps `claims.orgId` (`org_id`) onto
  `claims.organizationId` and `error` onto `message`. POST `/auth/validate`
  never sends top-level `organizationId` or `message`, so a valid token's org
  looked undefined and an invalid token's reason was dropped.
- `auth.startEmailLogin` now reads `message` and `emailSentTo` from
  `POST /auth/email/start`. It previously typed a `success` field the API never
  sends, so a successful send looked like a failure to anyone checking
  `result.success`.
- `auth.checkEmail` now types `available` and `signupEnabled` from
  `GET /auth/check-email`, which the handler always sends.
- `workflows.jobs.getDependencies` now types `dependents`, `dependenciesMet`,
  and `queueName` on each edge from `GET /jobs/{id}/dependencies`. It previously
  typed a parent `status` and per-edge `dependencyType` the API never sends.
- `organizations.getWebhookToken` / `regenerateWebhookToken` now type
  `webhookToken` and `webhookUrl`. They previously typed a `token` field the
  API never sends (`webhook_token` camelCases to `webhookToken`), so
  `result.token` was always undefined.
- `schedules.trigger` now types `triggeredAt` from `POST /schedules/{id}/trigger`.
  It previously typed `scheduledAt`, which the API never sends
  (`triggered_at` camelCases to `triggeredAt`), so `result.scheduledAt` was
  always undefined.
- `jobs.list` / `jobs.dlq.list` now type `attempt` and `maxRetries` from
  `GET /jobs` and `GET /jobs/dlq`. They previously typed `retryCount`, which
  those list bodies never send (`attempt` is already camelCase), so the count
  was always undefined. They also read the `jobType` and `lastError` that
  backend `0.1.112` adds to `JobSummary`.
- `organizations.update` sends `confirm: true` when clearing the webhook token,
  which the endpoint requires.

## [1.1.0] - 2026-08-16

### Added

- Optional stable `worker_id` on worker registration. Supplying the same id
  across restarts makes registration an upsert, so a restarting worker reuses
  its row instead of leaving the old one against the plan worker cap until the
  stale-worker reaper clears it (~2 minutes). Omitting it keeps the previous
  behaviour of a server-minted UUID. An id owned by another organization
  returns 409.
- `auto_disabled` in the outgoing-webhook `last_status` domain. The backend now
  disables a webhook after 20 consecutive failed deliveries; re-enable it by
  setting `enabled: true`, which is charged against the plan webhook cap and can
  therefore return `429 QUOTA_EXCEEDED`.

### Changed

- Webhook updates can now express clearing the signing secret distinctly from
  leaving it alone. Backend 0.1.111 treats an explicit `null` as a destructive
  clear, so an untouched secret must be omitted rather than serialised.
- `failure_count` on outgoing webhooks is now counted once per delivery rather
  than once per retry attempt, so for the same failures it is roughly 5x smaller
  than before.
- Documented that `last_used` on API keys is coarse (written at most once per
  key per five minutes) and that webhook delivery history is retained by plan
  rather than kept indefinitely.

### Note

- Backend 0.1.111 no longer accepts API keys in the query string on REST
  endpoints. This SDK sends credentials as an `Authorization` header on REST;
  SSE and WebSocket connections continue to use the query string, which the
  backend still supports for those routes.

## [1.0.40] - 2026-07-19

### Added

- Worker detail type now includes optional `queueNames` and `updatedAt`, matching the stable public REST worker detail response.

### Fixed

- Release workflow diagnostics no longer print user or project `.npmrc` contents.
- Worker docs now reflect the current SDK version default.
- Release identity verification handles both single- and double-quoted TypeScript literals.
- gRPC unary calls now use the configured client timeout and map `ServiceError` statuses into SDK error classes instead of rejecting raw gRPC errors.
- Worker `progress()` now emits local debug output instead of silently no-oping.
- `Worker.workerType` and `Worker.version` are typed `string | null` to match the backend, which serializes explicit `null` for unset values.
- Workflow examples now typecheck against the current workflow response and job-list APIs.

## [1.0.39] - 2026-07-15

### Fixed

- gRPC proto path resolution from bundled `dist/` (`getProtoPath` tries `../proto` then `../../proto`). Constructing `client.grpc` no longer ENOENT when the package root is not two levels above the module file.

## [1.0.38] - 2026-07-15

### Fixed

- gRPC `enqueue` omits unset `maxRetries` / `timeoutSeconds` so proto-loader defaults do not force wire zeros.

### Added

## [1.0.37] - 2026-07-14

### Changed

- Docs: stop recommending historical `./certs/` PEM paths for gRPC TLS; use the Compose-managed volume flow.

## [1.0.36] - 2026-07-13

### Fixed

- Preserve Node 18 install compatibility by using an EventSource release that supports the declared engine range.
- Reject failed WebSocket upgrades instead of leaving `connect()` pending forever.
- Continue reconnect attempts after token-provider failures instead of stopping after one failed attempt.
- Prevent custom retry predicates from replaying unsafe write requests unless the request is idempotent.
- Convert plain JavaScript payload and result objects to and from `google.protobuf.Struct` for gRPC calls.

## [1.0.35] - 2026-07-12

### Fixed

- **Worker execution identity is now lease-exact.** Overlapping executions of the
  same job are tracked by job ID plus immutable lease ID, so an older handler or
  heartbeat timer cannot borrow, cancel, delete, or settle a replacement lease.
  Cleanup removes only its captured execution and clears its own interval.
- **Lease nullability matches REST responses.** `Job.leaseId` and
  `ClaimedJob.leaseId` now accept `null`; the worker omits null lease IDs when
  calling complete, fail, or heartbeat to preserve legacy behavior.
- **Release/runtime metadata is synchronized.** Package, lockfile, SDK
  User-Agent, and default worker registration now consistently report `1.0.35`.

### Tests

- Added deterministic same-job/two-lease out-of-order worker coverage, exact
  REST request body assertions, and protobuf wire assertions for lease IDs and
  their preserved field numbers.

## [1.0.34] - 2026-07-11

### Added

- **Lease fencing (`lease_id`).** `claim()` now surfaces the backend's lease
  fencing token as `ClaimedJob.leaseId`, and the worker runtime echoes it back
  on complete/fail/heartbeat (`CompleteJobParams`/`FailJobParams`/
  `HeartbeatJobParams` accept an optional `leaseId`). When sent, the backend
  (v0.1.94+) applies the operation only if the token matches the job's current
  lease and rejects stale leases with 409 `LEASE_EXPIRED`, so a worker whose
  lease expired and was reclaimed can no longer clobber another worker's run
  (audit F9). Omitting the token preserves legacy behavior.
- **gRPC proto updated with `lease_id` fields** on `Job`, `CompleteRequest`,
  `FailRequest`, and `RenewLeaseRequest`; the TypeScript mirror types
  (`GrpcJob`, `GrpcCompleteRequest`, `GrpcFailRequest`,
  `GrpcRenewLeaseRequest`) expose it as `leaseId`.

## [1.0.33] - 2026-07-09

### Fixed

- **Realtime typed event handlers now fire.** The backend sends events tagged
  with the PascalCase enum variant name (`JobCompleted`, `JobStatusChange`,
  `QueueStats`, `WorkerHeartbeat`, ...), but the SDK dispatched by its dotted
  public names (`job.completed`, `job.status_changed`, ...), so
  `realtime.on('job.completed', cb)` never fired — only the untyped
  `onEvent()`/catch-all worked. Inbound events are now translated from the
  backend variant name to the SDK's dotted name before dispatch (covering every
  variant of the backend `RealtimeEvent` enum), for both the WebSocket and SSE
  clients. Payload fields are still camelCased on the envelope while
  `result`/`payload` blobs are preserved verbatim.
- **`realtime.subscribe()` / `unsubscribe()` no longer hang for ~10s.** They sent
  `{type, filter, requestId}` and then blocked waiting for a
  `{type:'subscribed', requestId}` acknowledgement that the server never sends,
  timing out after 10 seconds. They now send the backend command shape
  (`{cmd, queue, job_id}`) and resolve as soon as the command is written to the
  socket. Subscriptions are still tracked locally and replayed on reconnect.
- **Non-JSON error responses keep their body text.** When an error response body
  is not valid JSON (a plain-text or HTML page, or a malformed body served with
  `Content-Type: application/json`), the raw body text is now used as the error
  message instead of being discarded in favour of the bare status text.

### Changed

- **`SDK_VERSION` / User-Agent synced to the release version.** They were stuck
  at `1.0.31`; both now report `1.0.33`.

## [1.0.32] - 2026-07-09

### Fixed

- **Credentials are trimmed of surrounding whitespace.** API keys, access tokens,
  and refresh tokens read from a file or environment variable often carry a
  trailing newline; the client now trims them at config resolution (an
  all-whitespace value is treated as unset). Prevents a cryptic failure such as
  Go's `net/http: invalid header field value` on a newline-tainted key.

## [1.0.31] - 2026-07-08

### Fixed

- **Realtime no longer re-logs-in on every WebSocket (re)connect.** The token
  provider handed to `client.realtime()` minted a brand-new JWT via
  `POST /api/v1/auth/login` on each connect and reconnect. Under a reconnect
  storm this quickly tripped the login rate limit (HTTP 429), after which
  realtime could never recover. The client now caches the JWT (at the client
  level, shared across reconnects) and reuses it until it is within ~60s of its
  `exp`. It decodes the `exp` claim directly (base64url-decode of the payload,
  no signature verification) to decide when to refresh, and only re-logs-in when
  the cached token is absent, near expiry, or explicitly force-refreshed.
  Concurrent logins (e.g. WebSocket and SSE reconnecting together) are
  deduplicated into a single request. The happy path is unchanged — just
  without the redundant logins.
- **Rejected tokens force a single refresh.** When the server rejects the token
  on the WebSocket upgrade (HTTP 401/403), the transport now asks the provider
  to force-refresh on the next reconnect, so a stale or revoked token is
  replaced instead of being replayed into a reconnect loop.

## [1.0.30] - 2026-07-08

### Fixed

- **Realtime is usable without a `debug` option** (regression in 1.0.29). Building
  a client without `debug` — the normal, default case — made `client.realtime()`
  throw `TypeError: this.options.debug is not a function` on connect. The
  `SpooledRealtime` wrapper forwards `debug: undefined`, and the WebSocket/SSE
  constructors spread `...options` after their no-op `debug` default, so that
  explicit `undefined` overwrote the no-op. The constructors now coalesce
  `debug` to a no-op after the spread (`options.debug ?? (() => {})`), so
  `debug` is always callable regardless of the caller. `SpooledClient.realtime()`
  also no longer forwards an explicit `debug: undefined`.
- **Auto-reconnect now actually defaults on** (same clobber-by-`undefined` class
  as the `debug` bug). `autoReconnect`, `maxReconnectAttempts`, `reconnectDelay`,
  and `maxReconnectDelay` were defaulted _before_ the `...options` spread, so the
  `undefined` values `SpooledRealtime` forwards overwrote them — `autoReconnect`
  resolved to `undefined` (falsy), silently disabling reconnect despite the
  documented default of `true`. These defaults are now applied after the spread.

### Changed

- **`CreateScheduleParams.payloadTemplate`** documentation now states the field
  is required — the API returns HTTP 422 for a create without it. The field
  remains typed as non-optional so omissions are caught at compile time.

## [1.0.29] - 2026-07-08

### Fixed

- **Realtime WebSocket authentication**: the SDK now mints a fresh JWT (via the
  login/refresh path) for every WebSocket (re)connect and passes it in `?token=`;
  reconnects after token expiry recover instead of failing.
- **Realtime event payloads** are now key-case converted like the rest of the API
  (user `payload`/`result` preserved), so typed fields are populated.
- **Non-idempotent POSTs** (job enqueue, worker complete/fail) are no longer retried
  on ambiguous network/timeout/5xx failures unless an idempotency key is present,
  preventing duplicate jobs.
- **Auto token refresh** on 401 is now wired into the HTTP layer.
- `logout()` sends the refresh token so the session is revoked.
- Worker heartbeat timers no longer leak when jobs are force-failed on shutdown.
- A failed initial SSE connect no longer leaks an auto-reconnecting EventSource.
- Reconnect backoff has jitter; JWTs are redacted from debug logs; the
  `{error, code, details}` error shape is parsed.
