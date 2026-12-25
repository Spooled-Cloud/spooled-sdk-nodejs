/**
 * The realtime half of the API on a loopback port: `/api/v1/ws` and
 * `/api/v1/events*`, with the message shapes and filter rules of the server.
 * It can refuse, stay silent, go away and come back on the same port.
 */

/* eslint-disable no-unused-vars -- TS function-type parameter names */

import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { Buffer } from "node:buffer";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";

interface Filter {
  queue?: string;
  job?: string;
}

export interface ServerSocket {
  ws: WebSocket;
  token: string | null;
  /** Everything the client sent, parsed. */
  commands: Array<Record<string, unknown>>;
  filters: Filter[];
  open: boolean;
}

export interface ServerStream {
  /** Path and query, without the token. */
  url: string;
  token: string | null;
  response: ServerResponse;
  open: boolean;
}

export class RealtimeServer {
  readonly sockets: ServerSocket[] = [];
  readonly streams: ServerStream[] = [];
  /** One entry per request, refused ones included: the token it came with. */
  readonly attempts: string[] = [];
  /** Which requests to refuse, and with which status. */
  refuse: (request: IncomingMessage) => number | undefined = () => undefined;
  /** Whose answer a refusal is. */
  refusedBy: "api" | "proxy" = "api";
  /** Accept the TCP connection and never answer. */
  mute = false;
  port = 0;
  private pings = 0;

  private http = createServer();
  private readonly tcp = new Set<Socket>();
  private readonly wss = new WebSocketServer({ noServer: true });

  async start(): Promise<this> {
    this.http = createServer((request, response) =>
      this.onRequest(request, response),
    );
    this.http.on("upgrade", (request, socket, head) =>
      this.onUpgrade(request, socket, head),
    );
    this.http.on("connection", (socket) => {
      this.tcp.add(socket);
      socket.on("close", () => this.tcp.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      this.http.once("error", reject);
      this.http.listen(this.port, "127.0.0.1", resolve);
    });
    this.port = (this.http.address() as AddressInfo).port;
    return this;
  }

  /** Like a killed process: every connection drops, the port refuses. */
  async stop(): Promise<void> {
    for (const socket of this.tcp) socket.destroy();
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
  }

  get options() {
    return {
      baseUrl: `http://127.0.0.1:${this.port}`,
      wsUrl: `ws://127.0.0.1:${this.port}`,
      token: "token",
      reconnectDelay: 20,
      maxReconnectDelay: 60,
    };
  }

  get openSockets(): ServerSocket[] {
    return this.sockets.filter((socket) => socket.open);
  }

  get openStreams(): string[] {
    return this.streams.filter((s) => s.open).map((s) => s.url);
  }

  /** The keep-alive message of the server. */
  /**
   * The server also sends a ping to every new socket, like the real one, so a
   * test must not wait for just any ping. This one carries a timestamp that no
   * other ping has, which is returned to wait for.
   */
  ping(): string {
    const at = new Date(Date.UTC(2030, 0, 1) + ++this.pings * 1000);
    const mark = at.toISOString();
    for (const { ws } of this.openSockets) ws.send(ping(mark));
    return mark;
  }

  /** Publish an event to every open socket and stream that asked for it. */
  publish(type: string, data: Record<string, unknown>): void {
    const text = JSON.stringify({
      type,
      data: { ...data, timestamp: "2026-01-01T00:00:00Z" },
    });
    for (const { ws, filters } of this.openSockets) {
      const wanted = ({ queue, job }: Filter) =>
        (queue === undefined || queue === data.queue_name) &&
        (job === undefined || job === data.job_id);
      // An empty list means everything, also after the last unsubscribe.
      if (filters.length === 0 || filters.some(wanted)) ws.send(text);
    }
    for (const stream of this.streams) {
      if (!stream.open) continue;
      const url = new URL(stream.url, "http://x");
      const queue = url.searchParams.get("queue");
      const job = /\/events\/jobs\/(.+)$/.exec(url.pathname)?.[1];
      if (job !== undefined && (job !== data.job_id || !/Status/.test(type))) {
        continue;
      }
      if (queue !== null && queue !== data.queue_name) continue;
      stream.response.write(`event: ${sseName(type)}\ndata: ${text}\n\n`);
    }
  }

  private isRefused(request: IncomingMessage): number | undefined {
    const url = new URL(request.url ?? "/", "http://x");
    this.attempts.push(tokenOf(request, url) ?? "");
    return this.refuse(request);
  }

  private onRequest(request: IncomingMessage, response: ServerResponse): void {
    const status = this.isRefused(request);
    if (this.mute) return;
    if (status !== undefined) {
      const type = this.refusedBy === "api" ? "application/json" : "text/plain";
      response
        .writeHead(status, { location: "/elsewhere", "content-type": type })
        .end(
          this.refusedBy === "api"
            ? '{"code":"REFUSED","message":"refused"}'
            : "refused",
        );
      return;
    }
    const url = new URL(request.url ?? "/", "http://x");
    const token = tokenOf(request, url);
    url.searchParams.delete("token");
    const stream: ServerStream = {
      url: url.pathname.replace("/api/v1", "") + url.search,
      token,
      response,
      open: true,
    };
    response.on("close", () => (stream.open = false));
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(": connected\n\n");
    this.streams.push(stream);
  }

  private onUpgrade(request: IncomingMessage, raw: Duplex, head: Buffer): void {
    raw.on("error", () => {}); // the client may be gone before the answer
    const status = this.isRefused(request);
    if (this.mute) return;
    if (status !== undefined) {
      const sign = this.refusedBy === "api" ? "x-api-version: 1\r\n" : "";
      raw.end(`HTTP/1.1 ${status} Refused\r\n${sign}content-length: 0\r\n\r\n`);
      return;
    }
    this.wss.handleUpgrade(request, raw, head, (ws) => {
      const url = new URL(request.url ?? "/", "http://x");
      const socket: ServerSocket = {
        ws,
        token: tokenOf(request, url),
        commands: [],
        filters: [],
        open: true,
      };
      ws.on("close", () => (socket.open = false));
      ws.on("error", () => {});
      ws.on("message", (text) => this.onCommand(socket, String(text)));
      this.sockets.push(socket);
      ws.send(ping());
    });
  }

  private onCommand(socket: ServerSocket, text: string): void {
    const command = JSON.parse(text);
    socket.commands.push(command);
    const { cmd, queue, job_id: job } = command;
    if (cmd === "Ping") socket.ws.send(ping());
    if (queue === undefined && job === undefined) return;
    if (cmd === "Subscribe") socket.filters.push({ queue, job });
    if (cmd === "Unsubscribe") {
      // A field the command leaves out matches every filter.
      socket.filters = socket.filters.filter(
        (filter) =>
          (queue !== undefined && filter.queue !== queue) ||
          (job !== undefined && filter.job !== job),
      );
    }
  }
}

const ping = (timestamp = "2026-01-01T00:00:00Z") =>
  JSON.stringify({ type: "Ping", data: { timestamp } });

function tokenOf(request: IncomingMessage, url: URL): string | null {
  return (
    url.searchParams.get("token") ??
    request.headers.authorization?.replace("Bearer ", "") ??
    null
  );
}

function sseName(type: string): string {
  if (type === "JobStatusChange") return "job.status";
  return type.replace(/([a-z])([A-Z])/, "$1.$2").toLowerCase();
}
