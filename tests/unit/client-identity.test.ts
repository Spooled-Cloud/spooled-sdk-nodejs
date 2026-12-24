/**
 * Whose credentials a client uses: derived clients, tokens that run out, and
 * what close() leaves behind.
 */

import { Buffer } from "node:buffer";
import { describe, expect, it, vi } from "vitest";
import { SpooledClient } from "../../src/client.js";
import type { SpooledClientConfig } from "../../src/config.js";
import { SpooledRealtime } from "../../src/realtime/index.js";
import type { ConnectionState } from "../../src/realtime/types.js";

const jwt = (name: string, expiresInSecs: number) => {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + expiresInSecs;
  return `${encode({ alg: "none" })}.${encode({ sub: name, exp })}.x`;
};

/** A server where only the tokens in `valid` work; refresh tokens map to new ones. */
function fakeApi(valid: string[], refresh: Record<string, string> = {}) {
  const log: string[] = [];
  const fetch: SpooledClientConfig["fetch"] = async (input, init) => {
    const path = new URL(String(input)).pathname.replace("/api/v1", "");
    const bearer = new Headers(init?.headers).get("Authorization");
    const reply = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    if (path === "/auth/refresh") {
      const { refresh_token: token } = JSON.parse(String(init?.body));
      log.push(`refresh ${token}`);
      const accessToken = refresh[token];
      return accessToken
        ? reply(200, { access_token: accessToken, expires_in: 3600 })
        : reply(401, { code: "UNAUTHORIZED", message: "no" });
    }
    const token = bearer?.replace("Bearer ", "") ?? "";
    log.push(`${path} ${token}`);
    return valid.includes(token)
      ? reply(200, {})
      : reply(401, { code: "UNAUTHORIZED", message: "no" });
  };
  return { fetch, log };
}

describe("withOptions()", () => {
  it("never refreshes another access token with the parent's refresh token", async () => {
    const { fetch, log } = fakeApi(["A", "A2"], { "refresh-A": "A2" });
    const parent = new SpooledClient({
      accessToken: "A",
      refreshToken: "refresh-A",
      fetch,
      retries: 0,
    });
    const tenant = parent.withOptions({ accessToken: "B-expired" });
    await expect(tenant.queues.list()).rejects.toMatchObject({
      statusCode: 401,
    });
    expect(log).toEqual(["/queues B-expired"]);
    // The parent is untouched.
    await parent.queues.list();
    expect(log.at(-1)).toBe("/queues A");
  });

  it("uses the API key it was given, not the parent's token", async () => {
    const { fetch, log } = fakeApi(["sk_test_other"]);
    const parent = new SpooledClient({
      accessToken: "A",
      refreshToken: "refresh-A",
      fetch,
    });
    const other = parent.withOptions({ apiKey: "sk_test_other" });
    await other.queues.list();
    expect(log).toEqual(["/queues sk_test_other"]);
    expect(other.getConfig()).toMatchObject({
      accessToken: undefined,
      refreshToken: undefined,
    });
  });

  it("does not leave the parent's API key to a client with its own token", () => {
    const parent = new SpooledClient({ apiKey: "sk_test_a", adminKey: "adm" });
    const { apiKey, accessToken, adminKey } = parent
      .withOptions({ accessToken: "B" })
      .getConfig();
    expect({ apiKey, accessToken, adminKey }).toEqual({
      apiKey: undefined,
      accessToken: "B",
      adminKey: "adm", // for client.admin only, not a tenant's identity
    });
  });

  it("keeps the identity when no credential changes", () => {
    const parent = new SpooledClient({
      accessToken: "A",
      refreshToken: "refresh-A",
    });
    expect(parent.withOptions({ timeout: 5 }).getConfig()).toMatchObject({
      accessToken: "A",
      refreshToken: "refresh-A",
      timeout: 5,
    });
    // A new refresh token for the same session.
    expect(
      parent.withOptions({ refreshToken: "refresh-A2" }).getConfig(),
    ).toMatchObject({ accessToken: "A", refreshToken: "refresh-A2" });
    // An unset variable is not a credential.
    expect(parent.withOptions({ apiKey: undefined }).getConfig()).toMatchObject(
      { accessToken: "A", refreshToken: "refresh-A" },
    );
  });

  it("keeps a custom wsUrl, and derives it again for another baseUrl", () => {
    const wsUrlAfter = (
      config: Partial<SpooledClientConfig>,
      override: Partial<SpooledClientConfig>,
    ) =>
      new SpooledClient({ apiKey: "sk_test_a", ...config })
        .withOptions(override)
        .getConfig().wsUrl;
    const custom = { wsUrl: "wss://live.example.com" };

    expect(wsUrlAfter(custom, { timeout: 5 })).toBe("wss://live.example.com");
    expect(wsUrlAfter({}, { baseUrl: "https://eu.example.com" })).toBe(
      "wss://eu.example.com",
    );
    expect(wsUrlAfter(custom, { baseUrl: "https://eu.example.com" })).toBe(
      "wss://eu.example.com",
    );
  });
});

describe("an access token that runs out", () => {
  it("is refreshed before the request, not after its 401", async () => {
    const expired = jwt("old", -10);
    const { fetch, log } = fakeApi(["NEW"], { "refresh-A": "NEW" });
    const client = new SpooledClient({
      accessToken: expired,
      refreshToken: "refresh-A",
      fetch,
    });
    await Promise.all([client.queues.list(), client.workers.list()]);
    expect(log).toEqual(["refresh refresh-A", "/queues NEW", "/workers NEW"]);
  });

  it("is sent as it is when it cannot be refreshed", async () => {
    const expired = jwt("old", -10);
    for (const options of [
      {},
      { refreshToken: "refresh-A", autoRefreshToken: false },
    ]) {
      const { fetch, log } = fakeApi([expired]); // the clock here is wrong
      const client = new SpooledClient({
        accessToken: expired,
        fetch,
        ...options,
      });
      await client.queues.list();
      expect(log).toEqual([`/queues ${expired}`]);
    }
  });

  const realtimeToken = (client: SpooledClient, force = false) =>
    (
      client as unknown as {
        // eslint-disable-next-line no-unused-vars
        getJwtToken(force: boolean): Promise<string>;
      }
    ).getJwtToken(force);

  it("is refreshed for realtime too", async () => {
    const { fetch, log } = fakeApi([], { "refresh-A": "NEW" });
    const client = new SpooledClient({
      accessToken: jwt("old", -10),
      refreshToken: "refresh-A",
      fetch,
    });
    expect(await realtimeToken(client)).toBe("NEW");
    expect(log).toEqual(["refresh refresh-A"]);
  });

  it("is left alone for realtime with autoRefreshToken: false", async () => {
    const token = jwt("old", -10);
    const { fetch, log } = fakeApi([], { "refresh-A": "NEW" });
    const client = new SpooledClient({
      accessToken: token,
      refreshToken: "refresh-A",
      autoRefreshToken: false,
      fetch,
    });
    expect(await realtimeToken(client)).toBe(token);
    expect(log).toEqual([]);
    // Refused, and none to put in its place.
    await expect(realtimeToken(client, true)).rejects.toMatchObject({
      name: "AuthenticationError",
    });
    expect(log).toEqual([`/auth/me ${token}`]);
  });

  it("still opens realtime connections without a refresh token", async () => {
    const token = jwt("soon", 60);
    const { fetch } = fakeApi([token]);
    const client = new SpooledClient({ accessToken: token, fetch });
    expect(await realtimeToken(client)).toBe(token);
    expect(await realtimeToken(client, true)).toBe(token);
  });
});

describe("close()", () => {
  function track(realtime: SpooledRealtime) {
    // The transport is not under test: only that close() reaches it.
    const transport = (
      realtime as unknown as {
        client: {
          // eslint-disable-next-line no-unused-vars
          setState(state: ConnectionState): void;
          disconnect(): void;
        };
      }
    ).client;
    return { transport, disconnect: vi.spyOn(transport, "disconnect") };
  }

  it.each(["websocket", "sse"] as const)(
    "disconnects the %s connections the client made",
    async (type) => {
      const client = new SpooledClient({ accessToken: "A" });
      const open = track(await client.realtime({ type }));
      const waiting = track(await client.realtime({ type }));
      const ended = track(await client.realtime({ type }));
      open.transport.setState("connected");
      waiting.transport.setState("reconnecting");
      ended.transport.setState("connected");
      ended.transport.setState("disconnected");

      client.close();
      expect(open.disconnect).toHaveBeenCalledTimes(1);
      expect(waiting.disconnect).toHaveBeenCalledTimes(1);
      expect(ended.disconnect).not.toHaveBeenCalled();

      client.close();
      expect(open.disconnect).toHaveBeenCalledTimes(1);
    },
  );
});
