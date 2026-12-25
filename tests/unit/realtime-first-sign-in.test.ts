/**
 * `client.realtime({ retryInitialConnect: true })` while the API is away: the
 * first sign-in must not end it.
 */

import { afterEach, describe, expect, it } from "vitest";
import { SpooledClient } from "../../src/client.js";
import { AuthenticationError, NetworkError } from "../../src/errors.js";
import type { SpooledRealtime } from "../../src/realtime/index.js";
import { RealtimeServer } from "../support/realtime-server.js";

let server: RealtimeServer;
let realtime: SpooledRealtime | undefined;
afterEach(async () => {
  realtime?.disconnect();
  await server.stop();
});

/** A client whose sign-in goes through `login`, and realtime to `server`. */
function client(login: () => Response) {
  return new SpooledClient({
    apiKey: "sk_test_123",
    wsUrl: server.options.wsUrl,
    baseUrl: server.options.baseUrl,
    retry: { maxRetries: 0 },
    fetch: async () => login(),
  });
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const signedIn = () => json(200, { access_token: "jwt", expires_in: 3600 });

describe("realtime() while the API is away", () => {
  it("connects once the server is up, with retryInitialConnect", async () => {
    server = await new RealtimeServer().start();
    await server.stop(); // keeps its port
    let up = false;
    const spooled = client(() => {
      if (!up) throw new TypeError("fetch failed");
      return signedIn();
    });

    realtime = await spooled.realtime({
      retryInitialConnect: true,
      reconnectDelay: 20,
      maxReconnectDelay: 50,
    });
    const events: string[] = [];
    realtime.onEvent((event) => events.push(event.type));
    // The first attempt fails as documented; the client goes on by itself.
    await expect(realtime.connect()).rejects.toThrow("token");

    await server.start();
    up = true;
    await expect
      .poll(() => server.openSockets.length, { timeout: 20_000 })
      .toBe(1);
    server.publish("JobCreated", {
      job_id: "j",
      queue_name: "q",
      priority: 0,
    });
    await expect
      .poll(() => events, { timeout: 20_000 })
      .toContain("job.created");
    expect(server.sockets[0].token).toBe("jwt");
  }, 60_000);

  it.each([
    ["a refused key", true, 401, AuthenticationError],
    ["an outage without the option", false, 503, Error],
  ])("still rejects for %s", async (_name, retry, status, error) => {
    server = await new RealtimeServer().start();
    const spooled = client(() => json(status, { code: "NO", message: "no" }));
    await expect(
      spooled.realtime({ retryInitialConnect: retry }),
    ).rejects.toThrow(error);
  });

  it("rejects with the network error without the option", async () => {
    server = await new RealtimeServer().start();
    const spooled = client(() => {
      throw new TypeError("fetch failed");
    });
    await expect(spooled.realtime()).rejects.toThrow(NetworkError);
  });
});
