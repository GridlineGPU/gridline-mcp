import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDist, type BuildResult } from "../scripts/build.ts";
import { stage } from "../scripts/stage.ts";
import { ACCOUNT_TOOL_NAMES } from "./account.ts";
import { LOGIN_TOOL_NAME } from "./login.ts";
import { REMOTE_MCP_URL, serverCard } from "./remote.ts";
import { LOCAL_TOOLS } from "./server.ts";
import { MCP_VERSION } from "./version.ts";

const node = Bun.which("node");
const out = mkdtempSync(join(tmpdir(), "gridline-mcp-dist-"));
afterAll(() => rmSync(out, { recursive: true, force: true }));
writeFileSync(join(out, "package.json"), `${JSON.stringify({ type: "module" })}\n`);
const PKG = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  name: string;
  version: string;
  private?: boolean;
  bin: Record<string, string>;
  files: string[];
  dependencies?: Record<string, string>;
  license: string;
  mcpName?: string;
  repository?: { type: string; url: string };
};
const REPO_URL = "https://github.com/GridlineGPU/gridline-mcp";

const initialize = [
  {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "dist-test", version: "0.0.0" },
    },
  },
  { jsonrpc: "2.0", method: "notifications/initialized" },
];

async function converse(
  main: string,
  messages: object[],
  wantIds: number[],
  env: Record<string, string> = {},
) {
  const child = Bun.spawn([node ?? "node", main], {
    env: {
      PATH: process.env.PATH ?? "",
      GRIDLINE_TOKEN: "glk_test_dist_0123456789",
      GRIDLINE_API_TOKEN_FILE: join(out, "no-token-file"),
      GRIDLINE_BASE_URL: "http://localhost:9",
      ...env,
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  for (const message of messages) child.stdin.write(`${JSON.stringify(message)}\n`);
  await child.stdin.flush();
  const answers = new Map<number, Record<string, unknown>>();
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + 20_000;
  while (wantIds.some((id) => !answers.has(id)) && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line !== "") {
        const parsed = JSON.parse(line) as { id?: number };
        if (typeof parsed.id === "number") answers.set(parsed.id, parsed);
      }
      newline = buffer.indexOf("\n");
    }
  }
  child.kill();
  const stderr = await new Response(child.stderr).text();
  return { answers, stderr };
}

describe("published package shape", () => {
  test("initial npm release targets only Basegrad", () => {
    const guide = readFileSync(new URL("../RELEASING.md", import.meta.url), "utf8");
    expect(guide).toContain('bun test src/dist.test.ts -t "answers MCP initialize and tools/list"');
    const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
    expect(workflow).not.toContain("for target in basegrad gridline");
    expect(workflow).toContain('dir="$STAGED/basegrad"');
  });

  test("public, scoped, versioned, with the binary and only built files", () => {
    expect(PKG.name).toBe("@gridlinegpu/mcp");
    expect(PKG.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(MCP_VERSION).toBe(PKG.version);
    expect(PKG.private).toBeUndefined();
    expect(PKG.bin).toEqual({ "gridline-mcp": "dist/main.js" });
    expect(PKG.files).toEqual(["dist/main.js", "README.md", "LICENSE", "THIRD_PARTY_NOTICES.md"]);
    expect(PKG.dependencies).toBeUndefined();
    expect(PKG.license).toBe("MIT");
    const licence = readFileSync(new URL("../LICENSE", import.meta.url), "utf8");
    expect(licence.startsWith("MIT License\n\nCopyright (c) 2026 Gridline\n")).toBe(true);
  });

  test("the README's tool table is the server's, with the same spending flags", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    for (const t of LOCAL_TOOLS)
      expect(readme).toContain(`| \`${t.name}\` | ${t.spends ? "yes" : "no"} |`);
    const rows = readme.split("\n").filter((line) => /^\| `[a-z_]+` \| (yes|no) \|/.test(line));
    expect(readme).toContain(`| \`${LOGIN_TOOL_NAME}\` | no |`);
    expect(rows).toHaveLength(LOCAL_TOOLS.length + 1);
    expect(readme).toContain("To start work, set `confirm_spend` to true.");
    expect(readme).toContain("Set `overwrite` to true to replace a regular file.");
    expect(readme).toContain("GRIDLINE_TOKEN");
    expect(readme).not.toMatch(/\$\s?\d/);
  });

  test("server.json (official MCP Registry) names this package, at this version", () => {
    const server = JSON.parse(readFileSync(new URL("../server.json", import.meta.url), "utf8")) as {
      $schema: string;
      name: string;
      description: string;
      version: string;
      websiteUrl: string;
      repository?: { url: string; source: string };
      remotes?: Record<string, unknown>[];
      packages: {
        registryType: string;
        registryBaseUrl: string;
        identifier: string;
        version: string;
        transport: { type: string };
        environmentVariables: { name: string; isRequired: boolean; isSecret: boolean }[];
      }[];
    };
    const mcpName = PKG.mcpName;
    expect(mcpName).toBe("io.github.GridlineGPU/mcp");
    expect(server.name).toBe("io.github.GridlineGPU/mcp");
    expect(server.$schema).toBe(
      "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
    );
    expect(server.version).toBe(PKG.version);
    expect(server.description.length).toBeLessThanOrEqual(100);
    expect(server.websiteUrl).toBe("https://basegrad.com/docs/mcp");
    expect(server.repository).toEqual({ url: REPO_URL, source: "github" });
    expect(PKG.repository).toEqual({ type: "git", url: `git+${REPO_URL}.git` });
    expect(server.packages).toHaveLength(1);
    const npm = server.packages[0];
    if (npm === undefined) throw new Error("server.json lists no package");
    expect(npm.registryType).toBe("npm");
    expect(npm.registryBaseUrl).toBe("https://registry.npmjs.org");
    expect(npm.identifier).toBe("@basegrad/mcp");
    expect(npm.version).toBe(PKG.version);
    expect(npm.transport).toEqual({ type: "stdio" });
    const token = npm.environmentVariables.find((v) => v.name === "GRIDLINE_TOKEN");
    expect(token?.isRequired).toBe(false);
    expect(token?.isSecret).toBe(true);
    expect(npm.environmentVariables.map((v) => v.name).sort()).toEqual([
      "GRIDLINE_BASE_URL",
      "GRIDLINE_TOKEN",
    ]);
    expect(PKG.files).not.toContain("server.json");
    expect(server.websiteUrl).toBe(serverCard().websiteUrl as string);
    const cardRemotes = (serverCard().remotes as Record<string, unknown>[]).map(
      ({ supportedProtocolVersions: _, ...remote }) => remote,
    );
    expect(server.remotes).toEqual(cardRemotes);
    expect(server.remotes?.map(({ type, url }) => [type, url])).toEqual([
      ["streamable-http", REMOTE_MCP_URL],
    ]);
  });

  test("the README has install config for Claude Code, Cursor and Claude Desktop", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    expect(readme).toContain("Only after that verification should maintainers deprecate `@gridlinegpu/mcp`");
    expect(readme).toContain("### Claude Code");
    expect(readme).toContain("claude mcp add basegrad");
    expect(readme).toContain("### Cursor");
    expect(readme).toContain("~/.cursor/mcp.json");
    expect(readme).toContain("### Claude Desktop");
    expect(readme).toContain("claude_desktop_config.json");
    expect(readme).toContain('"args": ["-y", "@basegrad/mcp"]');
    expect(readme).toContain("io.github.GridlineGPU/mcp");
  });

  test("no install config asks for a key inside a file", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    expect(readme).not.toContain("<your Gridline API key>");
    expect(readme).toContain("Do not write your key in `.cursor/mcp.json`");
    const reference = ["$", "{env:BASEGRAD_TOKEN}"].join("");
    expect(readme).toContain(`"env": { "BASEGRAD_TOKEN": "${reference}" }`);
  });
});

describe.skipIf(node === null)("dist/main.js under Node", () => {
  let staged: string;
  afterAll(() => {
    if (staged) rmSync(staged, { recursive: true, force: true });
  });
  let result: BuildResult;
  beforeAll(async () => {
    result = await buildDist(out);
    staged = await stage(async () => result);
  }, 60_000);

  test("builds one executable ES module with a Node shebang, and the notices", () => {
    const code = readFileSync(result.mainPath, "utf8");
    expect(code.startsWith("#!/usr/bin/env node\n")).toBe(true);
    expect(code).not.toContain("#!/usr/bin/env bun");
    expect(statSync(result.mainPath).mode & 0o111).not.toBe(0);
    const notices = readFileSync(result.noticesPath, "utf8");
    expect(result.packages.some((p) => p.startsWith("@modelcontextprotocol/sdk@1.32.2"))).toBe(
      true,
    );
    expect(result.packages.some((p) => p.startsWith("zod@"))).toBe(true);
    for (const p of result.packages)
      expect(notices).toContain(`## ${p.replace(/@([^@]+)$/, " $1")}`);
  }, 60_000);

  for (const [folder, name, bin] of [
    ["basegrad", "@basegrad/mcp", "basegrad-mcp"],
    ["gridline", "@gridlinegpu/mcp", "gridline-mcp"],
  ] as const) {
    test(`answers MCP initialize and tools/list over stdio via ${bin}`, async () => {
      const dir = join(staged, folder);
      const manifest = await Bun.file(join(dir, "package.json")).json();
      expect(manifest.name).toBe(name);
      expect(manifest.bin).toEqual({ [bin]: "dist/main.js" });
      const main = join(dir, manifest.bin[bin]);
      const { answers, stderr } = await converse(
        main,
        [...initialize, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }],
        [1, 2],
      );
      const init = answers.get(1)?.result as { serverInfo?: { name?: string } } | undefined;
      expect(init?.serverInfo?.name).toBe("gridline");
      expect((init as { serverInfo?: { version?: string } }).serverInfo?.version).toBe(MCP_VERSION);
      const listed = answers.get(2)?.result as { tools?: Array<{ name: string }> } | undefined;
      expect((listed?.tools ?? []).map((t) => t.name).sort()).toEqual(
        [...LOCAL_TOOLS.map((t) => t.name), LOGIN_TOOL_NAME, ...ACCOUNT_TOOL_NAMES].sort(),
      );
      expect(stderr).not.toContain("glk_test_dist_0123456789");
    }, 60_000);
  }

  async function toolError(params: object, env: Record<string, string>) {
    const { answers } = await converse(
      result.mainPath,
      [...initialize, { jsonrpc: "2.0", id: 2, method: "tools/call", params }],
      [1, 2],
      env,
    );
    const reply = answers.get(2)?.result as { isError: boolean; content: [{ text: string }] };
    expect(reply.isError).toBe(true);
    return JSON.parse(reply.content[0].text).error;
  }

  test("preserves not_logged_in over stdio without a key", async () => {
    const error = await toolError({ name: "list_models", arguments: {} }, { GRIDLINE_TOKEN: "" });
    expect(error).toMatchObject({ status: 401, code: "not_logged_in" });
  });

  test("a task tool answers a refusal with its fixed message over stdio", async () => {
    const api = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ error: { message: "raw", code: "not_found" } }, { status: 404 }),
    });
    try {
      const error = await toolError(
        { name: "task_get", arguments: { task_id: `task-${"a".repeat(32)}` } },
        { GRIDLINE_BASE_URL: api.url.href },
      );
      expect(error).toMatchObject({ status: 404, code: "not_found" });
      expect(error.message).toStartWith("Gridline refused the request (HTTP 404, not_found)");
    } finally {
      api.stop(true);
    }
  });

  test("preserves API error fields over stdio", async () => {
    const error = {
      message: "Missing batch",
      code: "not_found",
      param: "id",
      type: "invalid_request_error",
    };
    const api = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ error }, { status: 404 }),
    });
    try {
      const received = await toolError(
        { name: "get_batch", arguments: { id: "batch_missing" } },
        { GRIDLINE_BASE_URL: api.url.href },
      );
      expect(received).toEqual({ ...error, status: 404 });
    } finally {
      api.stop(true);
    }
  });

  test("a refused paid start keeps its status and says nothing billed started", async () => {
    const api = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ error: { message: "Not enough credit." } }, { status: 402 }),
    });
    try {
      const error = await toolError(
        { name: "create_batch", arguments: { input_file_id: "file_1", confirm_spend: true } },
        { GRIDLINE_BASE_URL: api.url.href },
      );
      expect(error).toMatchObject({
        status: 402,
        message: "Not enough credit. This request started no billed batch.",
      });
    } finally {
      api.stop(true);
    }
  });

  test("quotes a distillation with a nonempty student_system over stdio", async () => {
    const args = {
      teacher: "t",
      student: "s",
      prompts_file: `file-${"a".repeat(32)}`,
      student_system: "Be concise",
      dry_run: true,
    };
    const requests: unknown[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        requests.push(await request.json());
        return Response.json({ object: "distillation.quote" });
      },
    });
    try {
      const { answers } = await converse(
        join(out, "main.js"),
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "create_distillation", arguments: args },
          },
        ],
        [1],
        { GRIDLINE_BASE_URL: server.url.origin },
      );
      expect(answers.get(1)?.result).toMatchObject({
        content: [{ type: "text", text: expect.stringContaining("distillation.quote") }],
      });
      expect(requests).toEqual([args]);
    } finally {
      server.stop(true);
    }
  }, 60_000);

  test("a bad GRIDLINE_BASE_URL exits 2 under Node with a plain message", async () => {
    const child = Bun.spawn([node ?? "node", join(out, "main.js")], {
      env: { PATH: process.env.PATH ?? "", GRIDLINE_BASE_URL: "http://example.test/v1" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("GRIDLINE_BASE_URL must be an https URL.");
  });
});

if (node === null)
  test("dist checks need Node on PATH (CI's runner image has it)", () => {
    expect(node).toBeNull();
  });
