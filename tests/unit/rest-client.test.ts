/**
 * `@spooled/sdk/rest`: the client without gRPC and realtime.
 */

import { describe, expect, it } from "vitest";
import { SpooledClient } from "../../src/client.js";
import { SpooledRestClient } from "../../src/rest/index.js";

describe("SpooledRestClient", () => {
  const requests: string[] = [];
  const options = {
    accessToken: "token",
    refreshToken: "refresh",
    fetch: async (...[input, init]: Parameters<typeof fetch>) => {
      const path = String(input).replace(/^.*\/api\/v1/, "");
      const token = new Headers(init?.headers).get("Authorization");
      requests.push(`${path} ${token}`);
      if (path === "/auth/refresh") {
        return Response.json({ access_token: "new", expires_in: 60 });
      }
      return token === "Bearer new"
        ? Response.json([])
        : Response.json({ code: "X", message: "" }, { status: 401 });
    },
  };

  it("has every resource, and refreshes its token", async () => {
    const client = new SpooledRestClient(options);
    const all = new SpooledClient(options);
    const own = (value: object) =>
      Object.entries(value)
        .filter(([, resource]) => /Resource$/.test(resource?.constructor?.name))
        .map(([name]) => name);
    expect(own(client)).toEqual(own(all));
    expect(own(client)).toHaveLength(15);

    expect(await client.queues.list()).toEqual([]);
    expect(requests).toEqual([
      "/queues Bearer token",
      "/auth/refresh Bearer token",
      "/queues Bearer new",
    ]);
  });

  it("withOptions() gives a client of the same kind", () => {
    const rest = new SpooledRestClient(options).withOptions({ timeout: 5 });
    expect(rest).not.toBeInstanceOf(SpooledClient);
    expect(rest.getConfig()).toMatchObject({
      timeout: 5,
      accessToken: "token",
    });
    expect(
      new SpooledClient(options).withOptions({ timeout: 5 }),
    ).toBeInstanceOf(SpooledClient);
  });
});
