import { describe, expect, test } from "bun:test";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import type { FetchLike } from "./client.ts";
import {
  createRemoteHandler,
  REMOTE_BODY_BYTES,
  REMOTE_MCP_URL,
  REMOTE_PROTOCOL_VERSIONS,
  type RemoteOptions,
  serverCard,
  serverCardResponse,
} from "./remote.ts";
import { REMOTE_OMITTED_TOOLS, REMOTE_TOOLS, REMOTE_UPLOAD_BYTES } from "./remote-tools.ts";
import { TASK_TOOLS } from "./task-tools.ts";
import { LIST_TOOLS, TOOLS } from "./tools.ts";
import { MCP_VERSION } from "./version.ts";

const KEY = "gla_remote_test_0123456789abcdefghijklmnopqrstuvwxyz0123";
const BASE = "https://api.gridlinegpu.com/openai/v1";

type Seen = { url: string; headers: Record<string, string>; body: unknown };

function handler(
  answer: (url: string) => Response | Promise<Response> = () => Response.json({}),
  tools?: RemoteOptions["tools"],
) {
  const seen: Seen[] = [];
  const fetch: FetchLike = async (url, init = {}) => {
    seen.push({ url, headers: init.headers as Record<string, string>, body: init.body });
    return answer(url);
  };
  const handle = createRemoteHandler({
    baseUrl: BASE,
    fetch,
    forwardHeaders: (request) => ({ "fly-client-ip": request.headers.get("fly-client-ip") ?? "" }),
    ...(tools === undefined ? {} : { tools }),
  });
  return { handle, seen };
}

function rpc(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(REMOTE_MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

const call = (name: string, args: Record<string, unknown>) => ({
  jsonrpc: "2.0",
  id: 3,
  method: "tools/call",
  params: { name, arguments: args },
});

async function result(response: Response) {
  const body = (await response.json()) as {
    result?: { content?: Array<{ text: string }>; isError?: boolean; tools?: unknown[] } & Record<
      string,
      unknown
    >;
    error?: { code: number; message: string };
  };
  return body;
}

describe("remote MCP handshake", () => {
  test("initialize works without a key and names the server", async () => {
    const { handle, seen } = handler();
    const response = await handle(
      rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "scanner", version: "0" },
        },
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("mcp-session-id")).toBeNull();
    const body = await result(response);
    expect(body.result?.protocolVersion).toBe("2025-11-25");
    expect(body.result?.serverInfo).toEqual({ name: "gridline", title: "Basegrad", version: MCP_VERSION });
    expect(String(body.result?.instructions)).toContain("Authorization: Bearer");
    expect(seen).toEqual([]);
  });

  test("tools/list adds task_create only when handed the task tools", async () => {
    const names = async (tools?: RemoteOptions["tools"]) => {
      const { handle } = handler(undefined, tools);
      const body = await result(await handle(rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" })));
      return ((body.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name);
    };
    expect(await names()).not.toContain("task_create");
    const withTasks = await names([...REMOTE_TOOLS, ...TASK_TOOLS]);
    expect(withTasks).toContain("task_create");
    expect(withTasks).toEqual([...REMOTE_TOOLS, ...TASK_TOOLS].map((t) => t.name));
  });

  test("tools/list without a key lists the remote tools, none that touch the caller's disk", async () => {
    const { handle } = handler();
    const body = await result(await handle(rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" })));
    const tools = body.result?.tools as Array<{
      name: string;
      inputSchema: { properties?: Record<string, unknown>; required?: string[] };
    }>;
    expect(tools.map((t) => t.name)).toEqual(REMOTE_TOOLS.map((t) => t.name));
    expect(tools.map((t) => t.name).sort()).toEqual(
      [...TOOLS, ...LIST_TOOLS]
        .map((t) => t.name)
        .filter((n) => !REMOTE_OMITTED_TOOLS.includes(n))
        .sort(),
    );
    const upload = tools.find((t) => t.name === "upload_file");
    expect(Object.keys(upload?.inputSchema.properties ?? {}).sort()).toEqual([
      "content",
      "filename",
      "purpose",
    ]);
    const distill = tools.find((t) => t.name === "create_distillation");
    expect(distill?.inputSchema.properties?.prompts).toBeUndefined();
    expect(distill?.inputSchema.required).toContain("prompts_file");
    for (const t of tools) {
      const text = JSON.stringify(t);
      expect(text).not.toContain("Local path");
      expect(text).not.toContain("local JSONL path");
    }
  });

  test("GET and DELETE answer 405 (stateless, no stream); OPTIONS is a CORS preflight", async () => {
    const { handle } = handler();
    for (const method of ["GET", "DELETE"]) {
      const response = await handle(new Request(REMOTE_MCP_URL, { method }));
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST, OPTIONS");
    }
    const pre = await handle(new Request(REMOTE_MCP_URL, { method: "OPTIONS" }));
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-headers")).toContain("Authorization");
    expect(pre.headers.get("access-control-allow-credentials")).toBeNull();
  });

  test("a body over the bound is refused before parsing", async () => {
    const { handle } = handler();
    const response = await handle(
      new Request(REMOTE_MCP_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "content-length": String(REMOTE_BODY_BYTES + 1),
        },
        body: "{}",
      }),
    );
    expect(response.status).toBe(413);
  });
});

describe("remote MCP tool calls", () => {
  test("without a key every tool answers not_logged_in and nothing reaches the API", async () => {
    const { handle, seen } = handler();
    for (const tool of REMOTE_TOOLS) {
      const args = tool.spends ? { confirm_spend: true } : {};
      const body = await result(await handle(rpc(call(tool.name, args))));
      if (body.result?.isError !== true) throw new Error(`${tool.name} ran without a key`);
      const text = body.result?.content?.[0]?.text ?? "";
      if (!/not_logged_in|Input validation error/.test(text))
        throw new Error(`${tool.name}: ${text}`);
    }
    const body = await result(await handle(rpc(call("get_batch", { id: "batch_1" }))));
    const text = body.result?.content?.[0]?.text ?? "";
    expect(JSON.parse(text).error).toMatchObject({ code: "not_logged_in", status: 401 });
    expect(text).toContain("Authorization: Bearer");
    expect(seen).toEqual([]);
  });

  test("with a key the call reaches the API with the key, the caller's IP and the remote agent", async () => {
    const { handle, seen } = handler(() => Response.json({ id: "batch_1", status: "completed" }));
    const response = await handle(
      rpc(call("get_batch", { id: "batch_1" }), {
        authorization: `Bearer ${KEY}`,
        "fly-client-ip": "203.0.113.9",
      }),
    );
    const body = await result(response);
    const text = body.result?.content?.[0]?.text ?? "";
    expect(JSON.parse(text)).toEqual({ id: "batch_1", status: "completed" });
    expect(seen.map((s) => s.url)).toEqual([`${BASE}/batches/batch_1`]);
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(seen[0]?.headers["fly-client-ip"]).toBe("203.0.113.9");
    expect(seen[0]?.headers["user-agent"]).toBe(`gridline-mcp-remote/${MCP_VERSION}`);
  });

  test("an API error comes back as a tool error with the key scrubbed", async () => {
    const { handle } = handler(() =>
      Response.json(
        { error: { message: `bad key ${KEY}`, code: "invalid_api_key" } },
        { status: 401 },
      ),
    );
    const response = await handle(rpc(call("list_models", {}), { authorization: `Bearer ${KEY}` }));
    const raw = await response.text();
    expect(raw).not.toContain(KEY);
    expect(raw).toContain("invalid_api_key");
  });

  test("unknown fields stop a paid call before the hosted server contacts the API", async () => {
    const { handle, seen } = handler(() => Response.json({ id: "ftjob-1" }));
    const auth = { authorization: `Bearer ${KEY}` };
    const training = { model: "m", training_file: "file-1", confirm_spend: true };
    for (const [name, field, args] of [
      ["create_batch", "dry_run", { input_file_id: "file-1", confirm_spend: true, dry_run: true }],
      ["create_fine_tune", "spend_cap_usd", { ...training, spend_cap_usd: 1 }],
      ["create_fine_tune", "n_epochs", { ...training, n_epochs: 3 }],
    ] as const) {
      const body = await result(await handle(rpc(call(name, args), auth)));
      expect(seen).toEqual([]);
      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toContain(field);
    }
    const valid = {
      ...training,
      max_charge_usd: "0.123456",
      hyperparameters: { n_epochs: 3 },
      metadata: { run: "a" },
    };
    const body = await result(await handle(rpc(call("create_fine_tune", valid), auth)));
    expect(body.result?.isError).toBeFalsy();
    expect(seen).toHaveLength(1);
    expect(JSON.parse(String(seen[0]?.body))).toMatchObject({
      max_charge_usd: valid.max_charge_usd,
      hyperparameters: valid.hyperparameters,
      metadata: valid.metadata,
    });
  });

  test("distillation forwards the requested capacity wait only within the documented range", async () => {
    const { handle, seen } = handler(() => Response.json({}));
    const auth = { authorization: `Bearer ${KEY}` };
    const job = { teacher: "t", student: "s", prompts_file: "file-1" };
    for (const capacity_wait_hours of [0, 1.5, 73, "2"]) {
      const args = { ...job, capacity_wait_hours, confirm_spend: true };
      const answer = await result(await handle(rpc(call("create_distillation", args), auth)));
      expect(answer.result?.isError).toBe(true);
    }
    expect(seen).toEqual([]);
    for (const capacity_wait_hours of [null, 1, 72]) {
      const args = { ...job, capacity_wait_hours, dry_run: true };
      const answer = await result(await handle(rpc(call("create_distillation", args), auth)));
      expect(answer.result?.isError).toBeFalsy();
      expect(JSON.parse(String(seen.at(-1)?.body))).toEqual(args);
    }
  });

  test("the spend guard and dry_run quotes are the stdio server's", async () => {
    const { handle, seen } = handler(() => Response.json({ object: "fine_tuning.job.quote" }));
    const auth = { authorization: `Bearer ${KEY}` };
    const guarded = await result(
      await handle(rpc(call("create_batch", { input_file_id: "file-1" }), auth)),
    );
    expect(guarded.result?.isError).toBe(true);
    expect(guarded.result?.content?.[0]?.text).toContain("confirm_spend_required");
    expect(seen).toEqual([]);
    const quote = await result(
      await handle(
        rpc(call("create_fine_tune", { model: "m", training_file: "file-1", dry_run: true }), auth),
      ),
    );
    expect(quote.result?.isError).toBeUndefined();
    expect(seen.map((s) => s.url)).toEqual([`${BASE}/fine_tuning/jobs`]);
  });

  test("upload_file sends the given text as a JSONL file", async () => {
    const { handle, seen } = handler(() => Response.json({ id: "file-9", object: "file" }));
    const content = '{"messages":[{"role":"user","content":"hi"}]}\n';
    const body = await result(
      await handle(
        rpc(call("upload_file", { content, filename: "train.jsonl", purpose: "fine-tune" }), {
          authorization: `Bearer ${KEY}`,
        }),
      ),
    );
    expect(JSON.parse(body.result?.content?.[0]?.text ?? "{}")).toEqual({
      id: "file-9",
      object: "file",
    });
    const form = seen[0]?.body as FormData;
    expect(seen[0]?.url).toBe(`${BASE}/files`);
    expect(form.get("purpose")).toBe("fine-tune");
    const file = form.get("file") as File;
    expect(file.name).toBe("train.jsonl");
    expect(await file.text()).toBe(content);
    expect(REMOTE_UPLOAD_BYTES).toBeLessThan(REMOTE_BODY_BYTES);
  });

  test("a call past the deadline answers 504", async () => {
    const handle = createRemoteHandler({
      baseUrl: BASE,
      fetch: () => new Promise<Response>(() => undefined),
      deadlineMs: 50,
    });
    const response = await handle(rpc(call("list_models", {}), { authorization: `Bearer ${KEY}` }));
    expect(response.status).toBe(504);
  });
});

describe("server card", () => {
  test("follows the v1 Server Card shape and names the live endpoint", () => {
    const card = serverCard();
    expect(card.$schema).toBe(
      "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    );
    expect(card.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    expect(String(card.description).length).toBeLessThanOrEqual(100);
    expect(card.version).toBe(MCP_VERSION);
    expect(card.websiteUrl).toBe("https://basegrad.com/docs/mcp");
    const [remote] = card.remotes as Array<{ type: string; url: string }>;
    expect(REMOTE_MCP_URL).toBe("https://api.basegrad.com/mcp");
    expect(remote).toMatchObject({ type: "streamable-http", url: REMOTE_MCP_URL });
    for (const version of REMOTE_PROTOCOL_VERSIONS)
      expect(SUPPORTED_PROTOCOL_VERSIONS).toContain(version);
    expect(JSON.stringify(card)).not.toMatch(/reinforcement|real-time|realtime|gla_/i);
  });

  test("is served with its media type, public CORS and a cache lifetime", async () => {
    const response = serverCardResponse("GET");
    expect(response.headers.get("content-type")).toBe(
      "application/mcp-server-card+json; charset=utf-8",
    );
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(await response.json()).toEqual(serverCard());
    expect(serverCardResponse("POST").status).toBe(405);
  });
});
