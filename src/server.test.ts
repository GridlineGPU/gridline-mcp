import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAccountTools } from "./account.ts";
import { createClient, DEFAULT_BASE_URL, type FetchLike } from "./client.ts";
import { REMOTE_TOOLS } from "./remote-tools.ts";
import { createServer, LOCAL_TOOLS, SERVER_NAME } from "./server.ts";
import { TASK_TOOLS } from "./task-tools.ts";
import type { ToolDef } from "./tools.ts";

const TOKEN = "glk_test_server_0123456789";

async function connected(fetch: FetchLike, tools?: readonly ToolDef[]) {
  const server = createServer(
    createClient({ token: TOKEN, baseUrl: DEFAULT_BASE_URL, fetch }),
    undefined,
    [],
    tools === undefined ? {} : { tools },
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return { client, server };
}

describe("MCP server over the protocol", () => {
  test("lists every tool with a JSON input schema; spending tools expose confirm_spend", async () => {
    const { client } = await connected(async () => Response.json({}));
    expect(client.getServerVersion()?.name).toBe(SERVER_NAME);
    expect(client.getInstructions()).toContain("confirm_spend: true");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(LOCAL_TOOLS.map((t) => t.name).sort());
    for (const t of tools) {
      expect(t.inputSchema.type).toBe("object");
      expect(t.inputSchema.additionalProperties).toBe(false);
      const spends = LOCAL_TOOLS.find((x) => x.name === t.name)?.spends === true;
      expect(Object.keys(t.inputSchema.properties ?? {}).includes("confirm_spend")).toBe(spends);
    }
    const ft = tools.find((t) => t.name === "create_fine_tune");
    expect(ft?.inputSchema.required).toEqual(["model", "training_file"]);
    expect(tools.find((t) => t.name === "get_batch")?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "create_batch")?.annotations?.readOnlyHint).toBe(false);
    await client.close();
  });

  test("every tool that spends credit carries the destructive hint", async () => {
    const { client } = await connected(async () => Response.json({}));
    const { tools } = await client.listTools();
    await client.close();
    const hinted = tools.filter((t) => t.annotations?.destructiveHint === true).map((t) => t.name);
    expect(hinted).toContain("download_results");
    for (const t of LOCAL_TOOLS.filter((tool) => tool.spends)) expect(hinted).toContain(t.name);
    for (const name of ["list_models", "upload_file", "get_batch"])
      expect(hinted).not.toContain(name);
  });

  test("of the account tools only revoke_key is destructive", async () => {
    const api = createClient({
      token: "glk_test_server",
      baseUrl: DEFAULT_BASE_URL,
      fetch: async () => Response.json({}),
    });
    const account = createAccountTools({
      authUrl: "https://gridlinegpu.com",
      tokenFile: "/nonexistent/token",
      session: { token: null, source: null },
      fetch: async () => Response.json({}),
    });
    const server = createServer(api, undefined, account, { tools: [] });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const { tools } = await client.listTools();
    await client.close();
    for (const t of tools) expect(t.inputSchema.additionalProperties).toBe(false);
    expect(tools.filter((t) => t.annotations?.destructiveHint === true).map((t) => t.name)).toEqual(
      ["revoke_key"],
    );
  });

  test("the local server serves the hosted server's task tools, identical", async () => {
    const listed = async (tools?: readonly ToolDef[]) => {
      const { client } = await connected(async () => Response.json({}), tools);
      const names = TASK_TOOLS.map((t) => t.name);
      const served = (await client.listTools()).tools.filter((t) => names.includes(t.name));
      await client.close();
      return served;
    };
    const local = await listed();
    expect(local.map((t) => t.name)).toEqual(TASK_TOOLS.map((t) => t.name));
    expect(local).toEqual(await listed([...REMOTE_TOOLS, ...TASK_TOOLS]));
  });

  test("a tool call reaches the API and returns its JSON; the key stays in the header", async () => {
    const seen: string[] = [];
    const { client } = await connected(async (url, init = {}) => {
      seen.push(url);
      expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
      return Response.json({ id: "batch_1", status: "completed" });
    });
    const result = await client.callTool({ name: "get_batch", arguments: { id: "batch_1" } });
    expect(seen).toEqual([`${DEFAULT_BASE_URL}/batches/batch_1`]);
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(JSON.parse(text)).toEqual({ id: "batch_1", status: "completed" });
    expect(text).not.toContain(TOKEN);
    expect(result.isError).toBeFalsy();
    await client.close();
  });

  test("the spend guard holds over the protocol", async () => {
    let requests = 0;
    const { client } = await connected(async () => {
      requests += 1;
      return Response.json({});
    });
    const result = await client.callTool({
      name: "create_batch",
      arguments: { input_file_id: "file-1" },
    });
    expect(result.isError).toBe(true);
    expect(requests).toBe(0);
    await client.close();
  });

  test("an unsupported dry run cannot become a paid batch", async () => {
    let requests = 0;
    const { client } = await connected(async () => {
      requests += 1;
      return Response.json({ id: "batch_1" });
    });
    const args = { input_file_id: "file-1", confirm_spend: true };
    const refused = await client.callTool({
      name: "create_batch",
      arguments: { ...args, dry_run: true },
    });
    expect(requests).toBe(0);
    expect(refused.isError).toBe(true);
    expect(refused.content).toEqual([{ type: "text", text: expect.stringContaining("dry_run") }]);
    const accepted = await client.callTool({ name: "create_batch", arguments: args });
    expect(accepted.isError).toBeFalsy();
    expect(requests).toBe(1);
    await client.close();
  });

  test("a fine-tune plan keeps its price ceiling through the quote and the confirmed start", async () => {
    const sent: unknown[] = [];
    const { client } = await connected(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      sent.push(body);
      return Response.json(
        body.dry_run
          ? { object: "fine_tuning.job.quote" }
          : { id: "ftjob-1", object: "fine_tuning.job" },
      );
    });
    const name = "create_fine_tune";
    const plan = { model: "m", training_file: "file-1", max_charge_usd: "0.123456" };
    expect((await client.callTool({ name, arguments: plan })).isError).toBe(true);
    expect(sent).toEqual([]);
    for (const flag of [{ dry_run: true }, { confirm_spend: true }]) {
      const result = await client.callTool({ name, arguments: { ...plan, ...flag } });
      expect(result.isError).toBeFalsy();
    }
    expect(sent).toEqual([{ ...plan, dry_run: true }, plan]);
    await client.close();
  });

  test("the documented empty integrations pass through, unsupported integrations stop locally", async () => {
    const sent: unknown[] = [];
    const { client } = await connected(async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({});
    });
    const name = "create_fine_tune";
    const job = { model: "m", training_file: "file-1" };
    const refused = await client.callTool({
      name,
      arguments: { ...job, integrations: [{}], confirm_spend: true },
    });
    expect(refused.isError).toBe(true);
    expect(sent).toEqual([]);
    for (const integrations of [null, []]) {
      const args = { ...job, integrations, dry_run: true };
      expect((await client.callTool({ name, arguments: args })).isError).toBeFalsy();
      expect(sent.at(-1)).toEqual(args);
    }
    await client.close();
  });

  test("bad arguments are refused by the schema before any request", async () => {
    let requests = 0;
    const { client } = await connected(async () => {
      requests += 1;
      return Response.json({});
    });
    const result = await client
      .callTool({ name: "upload_file", arguments: { path: "/x.jsonl", purpose: "weights" } })
      .catch((error: unknown) => ({ isError: true, error }));
    expect(result.isError).toBe(true);
    expect(requests).toBe(0);
    await client.close();
  });
});

describe("gridline-mcp entry point", () => {
  test("a bad GRIDLINE_AUTH_URL exits 2 with a plain message on stderr and nothing on stdout", async () => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env))
      if (value !== undefined && key !== "GRIDLINE_TOKEN") env[key] = value;
    env.GRIDLINE_AUTH_URL = "http://gridlinegpu.com";
    const child = Bun.spawn(["bun", new URL("./main.ts", import.meta.url).pathname], {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code).toBe(2);
    expect(out).toBe("");
    expect(err).toContain("GRIDLINE_AUTH_URL must be an https URL.");
  });

  test("without GRIDLINE_TOKEN it starts (GRI-686): tools answer not_logged_in and login is offered", async () => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env))
      if (value !== undefined && key !== "GRIDLINE_TOKEN") env[key] = value;
    env.GRIDLINE_API_TOKEN_FILE = "/nonexistent/gridline/python-token";
    const child = Bun.spawn(["bun", new URL("./main.ts", import.meta.url).pathname], {
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "0" },
      },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_models", arguments: {} },
    });
    await child.stdin.flush();
    const reader = child.stdout.getReader();
    let text = "";
    const deadline = Date.now() + 15_000;
    while (!text.includes('"id":2') && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    child.kill();
    const answer = text
      .split("\n")
      .filter((line) => line.includes('"id":2'))
      .map(
        (line) =>
          JSON.parse(line) as { result: { isError: boolean; content: Array<{ text: string }> } },
      )[0];
    expect(answer?.result.isError).toBe(true);
    expect(answer?.result.content[0]?.text).toContain("not_logged_in");
  });
});
