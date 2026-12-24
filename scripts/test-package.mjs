/**
 * Tests the package as npm delivers it: packs it, installs the tarball into an
 * empty project, and uses it there the way applications do.
 *
 * Run `npm run build` first. `--runtime-only [tarball]` leaves out what needs
 * the development dependencies, for a version of Node.js they do not support.
 */

import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const [option, tarballGiven] = process.argv.slice(2);
const runtimeOnly = option === "--runtime-only";
const project = mkdtempSync(join(tmpdir(), "spooled-sdk-package-"));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const run = (command, args, cwd = project) =>
  execFileSync(command, args, { cwd, encoding: "utf8", stdio: "pipe" });

const failures = [];
function check(name, action) {
  try {
    action();
    console.log(`ok    ${name}`);
  } catch (error) {
    failures.push(name);
    const text = [error.message, error.stdout, error.stderr];
    console.log(`FAIL  ${name}\n${text.filter(Boolean).join("\n")}`);
  }
}

/** Uses every entry; `load` is `import()` or `require()`. */
const usage = (load) => `
  const sdk = await ${load}("@spooled/sdk");
  const { SpooledWorker } = await ${load}("@spooled/sdk/worker");
  const { SpooledRestClient } = await ${load}("@spooled/sdk/rest");
  const { version } = JSON.parse(require("node:fs").readFileSync(
    require.resolve("@spooled/sdk/package.json"), "utf8"));
  assert.equal(sdk.SDK_VERSION, version);

  // REST: a client of each entry against a server that refuses the key
  const server = http.createServer((_request, response) => {
    response.writeHead(401, { "content-type": "application/json" });
    response.end('{"code":"NO","message":"no"}');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const options = { apiKey: "sk_test_1", baseUrl: "http://127.0.0.1:" + port };
  for (const Client of [sdk.SpooledClient, SpooledRestClient]) {
    const error = await new Client(options).queues.list().catch((e) => e);
    assert.ok(error instanceof sdk.AuthenticationError, String(error));
  }
  new SpooledWorker(new SpooledRestClient(options), { queueName: "q" });

  // gRPC: finds its proto file
  const grpc = new sdk.SpooledClient({ ...options, grpcAddress: "127.0.0.1:9" });
  assert.ok(grpc.grpc.queue);
  grpc.close();

  // Realtime: both transports load what they need and hear the refusal
  for (const type of ["websocket", "sse"]) {
    const realtime = new sdk.SpooledRealtime({
      type, baseUrl: options.baseUrl, wsUrl: "ws://127.0.0.1:" + port, token: "t",
    });
    const error = await realtime.connect().catch((e) => e);
    realtime.disconnect();
    // The WebSocket of the runtime does not name the status.
    assert.match(String(error), /401|connection failed/, type);
  }
  assert.equal(sdk.verifyWebhookSignature("", {}, "secret"), false);
  server.close();
`;

const typescript = `
import { SpooledClient, type Job } from "@spooled/sdk";
import { SpooledWorker, type JobContext } from "@spooled/sdk/worker";
import { SpooledRestClient } from "@spooled/sdk/rest";

const client = new SpooledClient({ apiKey: "sk_test_1" });
const rest: SpooledRestClient = client;
export const worker = new SpooledWorker(rest, { queueName: "q" });
worker.process(async (context: JobContext) => ({ id: context.jobId }));
export const job: Promise<Job> = client.jobs.get("id");
// @ts-expect-error -- typed, not any
client.jobs.get(1);
`;

try {
  let tarball = tarballGiven && resolve(tarballGiven);
  if (!tarball) {
    const [packed] = JSON.parse(
      run(
        npm,
        ["pack", "--json", "--ignore-scripts", "--pack-destination", project],
        root,
      ),
    );
    tarball = join(project, packed.filename);
  }
  writeFileSync(join(project, "package.json"), '{"private":true}\n');
  run(npm, ["install", "--no-audit", "--no-fund", "--prefer-offline", tarball]);
  const installed = join(project, "node_modules/@spooled/sdk");

  check("every file that package.json names is in the package", () => {
    const { main, module, types, exports, typesVersions } = JSON.parse(
      readFileSync(join(installed, "package.json"), "utf8"),
    );
    const files = JSON.stringify([main, module, types, exports, typesVersions])
      .match(/"(?:\.\/)?dist\/[^"]+"/g)
      .map((text) => JSON.parse(text));
    for (const file of files) {
      if (!existsSync(join(installed, file))) throw new Error(file);
    }
  });

  const imports = `const assert = require("node:assert/strict");
const http = require("node:http");`;
  writeFileSync(
    join(project, "use.cjs"),
    `${imports}\n(async () => {${usage("require")}})();\n`,
  );
  writeFileSync(
    join(project, "use.mjs"),
    `import { createRequire } from "node:module";
const require = createRequire(import.meta.url);\n${imports}\n${usage("import")}`,
  );
  // A process that does not end by itself fails too.
  for (const file of ["use.cjs", "use.mjs"]) {
    check(`Node.js ${process.version} runs ${file}`, () =>
      execFileSync(process.execPath, [file], {
        cwd: project,
        encoding: "utf8",
        stdio: "pipe",
        timeout: 60_000,
      }),
    );
  }

  check("the REST entry loads no other module", () => {
    for (const file of ["index.js", "index.cjs"]) {
      const code = readFileSync(join(installed, "dist/rest", file), "utf8");
      const found = code.match(/^import .*|\brequire\(|\bimport\(/gm);
      if (found) throw new Error(`${file}: ${found.join(", ")}`);
    }
  });

  if (!runtimeOnly) {
    const require = createRequire(join(root, "package.json"));
    const tsc = join(dirname(require.resolve("typescript")), "tsc.js");
    cpSync(
      join(root, "node_modules/@types/node"),
      join(project, "node_modules/@types/node"),
      { recursive: true },
    );
    writeFileSync(join(project, "use-types.cts"), typescript);
    writeFileSync(join(project, "use-types.mts"), typescript);
    writeFileSync(join(project, "use-types.ts"), typescript);
    for (const [module, resolution, file, ...more] of [
      ["node16", "node16", "use-types.cts"],
      ["node16", "node16", "use-types.mts"],
      ["node18", "node16", "use-types.cts"],
      ["nodenext", "nodenext", "use-types.cts"],
      // What TypeScript 5 users have; 6 asks to be told that it is meant
      ["commonjs", "node10", "use-types.ts", "--ignoreDeprecations", "6.0"],
      ["esnext", "bundler", "use-types.ts"],
    ]) {
      check(`TypeScript: ${file} with module ${module}, ${resolution}`, () =>
        run(process.execPath, [
          tsc,
          ...["--module", module, "--moduleResolution", resolution],
          ...["--target", "es2022", "--strict", "--noEmit", "--types", "node"],
          ...more,
          file,
        ]),
      );
    }
  }
} finally {
  rmSync(project, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`\n${failures.length} failed`);
  process.exit(1);
}
