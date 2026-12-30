import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClient, DEFAULT_BASE_URL, type FetchLike } from "./client.ts";
import { createRemoteHandler, REMOTE_MCP_URL, type RemoteOptions } from "./remote.ts";
import { REMOTE_TOOLS } from "./remote-tools.ts";
import { createServer, LOCAL_TOOLS } from "./server.ts";
import { TASK_TOOLS } from "./task-tools.ts";

const TOKEN = "gla_paid_starts_0123456789abcdefghijklmnop";
const KEY = "nightly:2026-12-25/run+1=~a_b.c-d";
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/;
const FILE = `file-${"1".repeat(32)}`;
const JOB = `ftjob-${"2".repeat(32)}`;
const SECRET = "the customer's own words";
const dir = mkdtempSync(join(tmpdir(), "gridline-mcp-paid-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Args = Record<string, unknown>;
type Start = Readonly<{
  args: Args;
  path: string;
  object: string;
  what: string;
  check: string;
  quote?: Args;
  hosted: boolean;
}>;

const STARTS: Readonly<Record<string, Start>> = {
  create_batch: {
    args: { input_file_id: FILE },
    path: "/batches",
    object: "batch",
    what: "batch",
    check: "list_batches",
    hosted: true,
  },
  create_fine_tune: {
    args: { model: "m", training_file: FILE },
    path: "/fine_tuning/jobs",
    object: "fine_tuning.job",
    what: "fine-tuning job",
    check: "list_fine_tunes",
    quote: { dry_run: true },
    hosted: true,
  },
  create_eval_run: {
    args: { eval_id: "eval_1", data_source: { type: "jsonl" } },
    path: "/evals/eval_1/runs",
    object: "eval.run",
    what: "eval run",
    check: "list_eval_runs for this eval",
    quote: { dry_run: true },
    hosted: true,
  },
  create_distillation: {
    args: { teacher: "t", student: "s", prompts_file: FILE },
    path: "/distillation/jobs",
    object: "distillation.job",
    what: "distillation job",
    check: "list_distillations",
    quote: { dry_run: true },
    hosted: true,
  },
  compare_fine_tune: {
    args: { id: JOB },
    path: `/fine_tuning/jobs/${JOB}/compare`,
    object: "fine_tuning.job.comparison",
    what: "comparison",
    check: "get_fine_tune_comparison for this job",
    quote: { dry_run: true },
    hosted: false,
  },
  task_create: {
    args: {
      name: "n",
      spec: { instruction: "Classify.", output: { type: "label", labels: ["a", "b"] } },
      teacher: "t",
      student: "s",
      data: { prompts_file: FILE },
      spend_cap_usd: 5,
    },
    path: "/tasks",
    object: "task",
    what: "version",
    check: "task_list for a new task",
    quote: { dry_run: true },
    hosted: true,
  },
};

type Answer = Response | Error;
type Sent = { path: string; key: string | null; body: Args; text: string };

function api(fault: ((sent: Sent) => Answer | Promise<Answer>) | null = null, keyed = false) {
  const paid: Sent[] = [];
  const started: string[] = [];
  const kept = new Map<string, { text: string; answer: Args }>();
  let next = fault;
  const fetch: FetchLike = async (url, init = {}) => {
    const path = new URL(url).pathname.slice(new URL(DEFAULT_BASE_URL).pathname.length);
    if (path === "/files") return Response.json({ id: FILE.replaceAll("1", "9"), object: "file" });
    const text = String(init.body);
    const body = JSON.parse(text) as Args;
    const key = new Headers(init.headers).get("idempotency-key");
    const sent = { path, key, body, text };
    paid.push(sent);
    const lost = next;
    next = null;
    const quote = body.dry_run === true || body.confirm === false;
    const start = Object.values(STARTS).find((item) => item.path === path);
    const earlier = keyed && key !== null ? kept.get(key) : undefined;
    if (earlier !== undefined && earlier.text !== text)
      return refusal(409, "idempotency_key_reused");
    const answer = earlier?.answer ?? {
      object: start?.object,
      id: `${path}#${started.length + 1}`,
      status: "queued",
      latest_version: { object: "task.version", number: 1, status: "queued" },
    };
    if (!quote && earlier === undefined) {
      started.push(String(answer.id));
      if (key !== null) kept.set(key, { text, answer });
    }
    const said = lost === null ? null : await lost(sent);
    if (said instanceof Error) throw said;
    return said ?? Response.json(answer);
  };
  return { fetch, paid, started };
}

const refusal = (status: number, code: string, message = "slow down") =>
  Response.json({ error: { code, message, param: null, type: "x" } }, { status });

type Called = { text: string; isError: boolean };
type Server = Readonly<{
  instructions: string;
  names: string[];
  schemas: Map<string, { properties?: Args }>;
  call: (name: string, args: Args) => Promise<Called>;
}>;

async function served(client: Client): Promise<Server> {
  const { tools } = await client.listTools();
  return {
    instructions: client.getInstructions() ?? "",
    names: tools.map((tool) => tool.name),
    schemas: new Map(tools.map((tool) => [tool.name, tool.inputSchema as { properties?: Args }])),
    call: async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as { text: string }[])[0]?.text ?? "";
      return { text, isError: result.isError === true };
    },
  };
}

const SERVERS = {
  local: async (
    fetch: FetchLike,
    { baseUrl = DEFAULT_BASE_URL, startDeadlineMs }: Partial<RemoteOptions> = {},
  ) => {
    const server = createServer(createClient({ token: TOKEN, baseUrl, fetch, startDeadlineMs }));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    return served(client);
  },
  hosted: async (fetch: FetchLike, options: Partial<RemoteOptions> = {}) => {
    const handle = createRemoteHandler({
      baseUrl: DEFAULT_BASE_URL,
      fetch,
      tools: [...REMOTE_TOOLS, ...TASK_TOOLS],
      ...options,
    });
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(REMOTE_MCP_URL), {
        fetch: async (url, init) => handle(new Request(url, init)),
        requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
      }),
    );
    return served(client);
  },
} as const;
type Kind = keyof typeof SERVERS;

const CASES = (["local", "hosted"] as const).flatMap((kind) =>
  Object.entries(STARTS)
    .filter(([, start]) => kind === "local" || start.hosted)
    .map(([name, start]) => [kind, name, start] as const),
);

async function failed(kind: Kind, name: string, args: Args, stub: ReturnType<typeof api>) {
  const { call } = await SERVERS[kind](stub.fetch);
  const { text, isError } = await call(name, { ...args, confirm_spend: true });
  expect({ name, isError }).toEqual({ name, isError: true });
  expect(text).not.toContain(TOKEN);
  expect(text).not.toMatch(/\bsafe/i);
  return JSON.parse(text).error as { message: string; status: number; code: string | null };
}

const lostText = (first: string, { what, check }: Start, key: string | null) =>
  `${first} A billed ${what} may have started; check ${check} before retrying. ` +
  `It can take a few minutes to appear there, and a retry can bill another one. ` +
  `This request used Idempotency-Key ${key}.`;

const cutOff = () =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"id"'));
        controller.error(new Error("terminated"));
      },
    }),
  );
const transport = (message: string, code: string, nested = true) =>
  nested
    ? new TypeError(message, { cause: Object.assign(new Error(code), { code }) })
    : Object.assign(new Error(message), { code });

const HTTP = (status: number) => `Basegrad request failed: HTTP ${status}.`;
const LOST: Record<string, [() => Answer, string]> = {
  "dropped connection": [
    () => transport("fetch failed", "UND_ERR_SOCKET"),
    "Request failed: fetch failed.",
  ],
  "timed out": [
    () => transport("fetch failed", "UND_ERR_HEADERS_TIMEOUT"),
    "Request failed: fetch failed.",
  ],
  "cut off": [cutOff, "Request failed: terminated."],
  "not JSON": [() => new Response("<html>"), "The API answered with a body that is not JSON."],
  "no ID": [() => Response.json({}), "Invalid response shape."],
  "a proxy's 502": [() => new Response("<html>", { status: 502 }), HTTP(502)],
  "a proxy's 504": [() => new Response("<html>", { status: 504 }), HTTP(504)],
  "an empty 524": [() => new Response("", { status: 524 }), HTTP(524)],
};

describe.each(CASES)("a paid start, %s server: %s", (kind, name, start) => {
  test("a lost answer says it may have started, where to look and its key, and is sent once", async () => {
    for (const [lost, [fault, first]] of Object.entries(LOST)) {
      const stub = api(fault);
      const { message } = await failed(kind, name, start.args, stub);
      const key = stub.paid[0]?.key ?? null;
      expect({ lost, message }).toEqual({ lost, message: lostText(first, start, key) });
      expect(key).toMatch(new RegExp(`^${UUID.source}$`));
      expect([stub.paid.length, stub.started.length]).toEqual([1, 1]);
    }
  });

  test("a 5xx gives the server's reason as its own words, and a task's not at all", async () => {
    const cases: [string, string][] = [
      [
        "The account is busy. Retry shortly.",
        ' The server said: "The account is busy. Retry shortly."',
      ],
      ["slow down", ' The server said: "slow down".'],
      ["a".repeat(501), ` The server said: "${"a".repeat(500)}".`],
      [`bad ${TOKEN}`, ' The server said: "bad [redacted]".'],
      [" ", ""],
    ];
    for (const status of [500, 503, 504])
      for (const [said, quoted] of cases) {
        const stub = api(() => refusal(status, "service_unavailable", said));
        const { message } = await failed(kind, name, start.args, stub);
        const first = `${HTTP(status)}${name === "task_create" ? "" : quoted}`;
        expect(message).toBe(lostText(first, start, stub.paid[0]?.key ?? null));
      }
  });

  test("a 4xx and a request that never left say nothing billed was started", async () => {
    for (const [status, code] of [
      [400, "invalid_value"],
      [402, "insufficient_quota"],
      [404, "not_found"],
      [409, "invalid_state"],
      [429, "rate_limit_exceeded"],
    ] as const) {
      const stub = api(() => refusal(status, code, `${SECRET}.`));
      const error = await failed(kind, name, start.args, stub);
      expect(error.status).toBe(status);
      expect(error.message).toEndWith(
        `. This request started no billed ${start.what}.`,
      );
      expect(error.message).not.toContain("may have started");
      expect(error.message.includes(SECRET)).toBe(name !== "task_create");
    }
    for (const fault of [
      transport("fetch failed", "ECONNREFUSED"),
      transport("fetch failed", "ENOTFOUND"),
      transport("fetch failed", "EAI_AGAIN"),
      transport("fetch failed", "CERT_HAS_EXPIRED"),
      transport("fetch failed", "ConnectionRefused", false),
    ]) {
      const { message } = await failed(
        kind,
        name,
        start.args,
        api(() => fault),
      );
      expect(message).toBe(
        `Request failed: fetch failed. This request started no billed ${start.what}.`,
      );
    }
  });

  test("the key you choose goes in the header alone, and a repeat with it starts one", async () => {
    const stub = api(LOST["dropped connection"]?.[0], true);
    const args = { ...start.args, idempotency_key: KEY };
    const { message } = await failed(kind, name, args, stub);
    expect(message).toContain(`This request used Idempotency-Key ${KEY}.`);
    const { call } = await SERVERS[kind](stub.fetch);
    const again = await call(name, { ...args, confirm_spend: true });
    expect({ name, ...again, text: again.isError ? again.text : "" }).toEqual({
      name,
      text: "",
      isError: false,
    });
    expect(stub.paid.map(({ key }) => key)).toEqual([KEY, KEY]);
    expect(stub.started).toHaveLength(1);
    for (const { text } of stub.paid) {
      expect(text).not.toContain("idempotency");
      expect(text).not.toContain("confirm_spend");
    }
  });

  test("each call without a key gets its own, and a bad key sends nothing", async () => {
    const stub = api(null, true);
    const { call } = await SERVERS[kind](stub.fetch);
    for (let at = 0; at < 2; at += 1)
      expect((await call(name, { ...start.args, confirm_spend: true })).isError).toBe(false);
    expect(new Set(stub.paid.map(({ key }) => key)).size).toBe(2);
    expect(stub.started).toHaveLength(2);
    for (const bad of ["", "a".repeat(129), "two words", "k\n", "clé", 7]) {
      const args = { ...start.args, confirm_spend: true, idempotency_key: bad };
      expect((await call(name, args)).isError).toBe(true);
    }
    expect(stub.paid).toHaveLength(2);
  });

  test("the server's answers about the key are plain", async () => {
    const { what, check } = start;
    const reused = "This Idempotency-Key was used with a different request.";
    for (const [code, said, text] of [
      [
        "idempotency_key_in_use",
        "x",
        `An earlier request with Idempotency-Key ${KEY} is still being processed, so a billed ${what} may have started. This request started nothing. Check ${check} before retrying.`,
      ],
      [
        "idempotency_key_reused",
        "x",
        `Idempotency-Key ${KEY} was already used for a different request, which may have started a billed ${what}. This request started nothing. Check ${check}. Use a new key for a new ${what}.`,
      ],
      [
        "invalid_state",
        reused,
        `Idempotency-Key ${KEY} was already used for a different request, which may have started a billed ${what}. This request started nothing. Check ${check}. Use a new key for a new ${what}.`,
      ],
      [
        "idempotency_object_gone",
        "x",
        `The ${what} that Idempotency-Key ${KEY} started no longer exists. This request started nothing. Use a new key to start another one.`,
      ],
    ] as const) {
      const stub = api(() => refusal(409, code, said));
      const args = { ...start.args, idempotency_key: KEY };
      const error = await failed(kind, name, args, stub);
      expect([error.message, error.status]).toEqual([text, 409]);
    }
  });

  test("a quote sends no key and never says that something may have started", async () => {
    if (start.quote === undefined) return;
    for (const [lost, [fault]] of Object.entries(LOST)) {
      const stub = api(fault);
      const { call } = await SERVERS[kind](stub.fetch);
      const args = { ...start.args, ...start.quote, idempotency_key: KEY };
      const { text } = await call(name, args);
      expect({ lost, may: text.includes("billed") }).toEqual({ lost, may: false });
      expect(text).not.toContain("Idempotency-Key");
      expect(stub.paid.map(({ key }) => key)).toEqual([null]);
      expect(stub.started).toEqual([]);
    }
  });
});

async function dropsPaidPost(then: "stops" | "stays") {
  let paid = 0;
  const server = createHttpServer((request, response) => {
    request.resume().on("end", () => {
      if (request.headers["idempotency-key"] !== undefined && ++paid === 1) {
        if (then === "stops") server.close();
        request.socket.destroy();
        return;
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ id: "ds-1", version: "v1", object: "dataset", data: [] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/openai/v1`,
    paid: () => paid,
    stop: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

describe.each(CASES)("over a real connection, %s server: %s", (kind, name, start) => {
  const args = { ...start.args, idempotency_key: KEY, confirm_spend: true };

  test.each(["stops", "stays"] as const)(
    "a reused connection drops and the API %s: sent once, and it may have started",
    async (then) => {
      const api = await dropsPaidPost(then);
      try {
        const { call } = await SERVERS[kind](globalThis.fetch, { baseUrl: api.baseUrl });
        expect((await call("list_batches", {})).isError).toBe(false);
        const { text, isError } = await call(name, args);
        expect([api.paid(), isError]).toEqual([1, true]);
        const { message } = JSON.parse(text).error;
        expect(message).toStartWith("Request failed: ");
        expect(message).toEndWith(lostText("", start, KEY));
      } finally {
        api.stop();
      }
    },
  );

  test.each([301, 302, 303, 307, 308])(
    "a %i is not followed: sent once, and it may have started",
    async (status) => {
      const seen: string[] = [];
      const server = createHttpServer((request, response) => {
        seen.push(`${request.method} ${request.url}`);
        request.resume().on("end", () => {
          if (seen.length === 1) response.writeHead(status, { location: "/elsewhere" }).end();
          else
            response
              .writeHead(200, { "content-type": "application/json" })
              .end(JSON.stringify({ id: "job_1", object: start.object }));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      try {
        const { call } = await SERVERS[kind](globalThis.fetch, {
          baseUrl: `http://127.0.0.1:${port}`,
        });
        const { text } = await call(name, args);
        expect(seen).toEqual([`POST ${start.path}`]);
        expect(JSON.parse(text).error).toMatchObject({
          status,
          message: lostText(
            `Basegrad answered with a redirect (HTTP ${status}), which was not followed.`,
            start,
            KEY,
          ),
        });
      } finally {
        server.closeAllConnections();
        server.close();
      }
    },
  );

  test("a first connection that is refused started nothing billed", async () => {
    const api = await dropsPaidPost("stops");
    api.stop();
    const { call } = await SERVERS[kind](globalThis.fetch, { baseUrl: api.baseUrl });
    const { message } = JSON.parse((await call(name, args)).text).error;
    expect(message).toStartWith("Request failed: ");
    expect(message).toEndWith(` This request started no billed ${start.what}.`);
    expect(message).not.toContain("may have started");
  });
});

test("the hosted instructions name the task tools only when they are offered", async () => {
  for (const tools of [REMOTE_TOOLS, [...REMOTE_TOOLS, ...TASK_TOOLS]]) {
    const names = new Set(tools.map((tool) => tool.name));
    const { instructions } = await SERVERS.hosted(api().fetch, { tools });
    const spends = /Tools that spend credit \(([^)]*)\)/.exec(instructions)?.[1]?.split(", ");
    expect(spends?.sort()).toEqual(
      tools
        .filter((tool) => tool.spends)
        .map((tool) => tool.name)
        .sort(),
    );
    const checks = /the job may have started: check (.*?) before/.exec(instructions)?.[1] ?? "";
    expect(checks.split(/, | or /).sort()).toEqual(
      [
        "list_batches",
        "list_distillations",
        "list_eval_runs",
        "list_fine_tunes",
        "task_list",
      ].filter((name) => names.has(name)),
    );
  }
});

describe.each(["local", "hosted"] as const)("the %s server's paid tools", (kind) => {
  test("each one is tested above, takes a key and names a check this server has", async () => {
    const { names, schemas } = await SERVERS[kind](api().fetch);
    const spending = LOCAL_TOOLS.filter((tool) => tool.spends && names.includes(tool.name)).map(
      (tool) => tool.name,
    );
    const tested = CASES.filter(([on]) => on === kind);
    expect(spending.sort()).toEqual(tested.map(([, name]) => name).sort());
    for (const [, name, { check }] of tested) {
      expect(Object.keys(schemas.get(name)?.properties ?? {})).toContain("idempotency_key");
      expect(names).toContain(check.split(" ")[0] ?? "");
    }
  });

  test("a new task without its first version's number may have started", async () => {
    const start = STARTS.task_create as Start;
    for (const latest_version of [undefined, null, {}, { number: null }, { number: 0 }]) {
      const stub = api(() => Response.json({ id: "task_1", object: "task", latest_version }));
      const { message } = await failed(kind, "task_create", start.args, stub);
      const key = stub.paid[0]?.key ?? null;
      expect(message).toBe(lostText("Invalid response shape.", start, key));
      expect(stub.paid).toHaveLength(1);
    }
  });

  test("a task's improvement is only a quote: no key, and nothing may have started", async () => {
    for (const [fault] of Object.values(LOST)) {
      const stub = api(fault);
      const { call } = await SERVERS[kind](stub.fetch);
      const { text } = await call("task_improve", { task_id: `task-${"3".repeat(32)}` });
      expect(text).not.toContain("billed version");
      expect(stub.paid.map(({ key, body }) => [key, body.dry_run])).toEqual([[null, true]]);
    }
  });

  test("lists recent batches and an eval's runs, newest first", async () => {
    const seen: string[] = [];
    const fetch: FetchLike = async (url, init) => {
      seen.push(`${init?.method} ${url.slice(DEFAULT_BASE_URL.length)}`);
      return Response.json({ object: "list", data: [{ id: "batch_1" }], has_more: false });
    };
    const { call } = await SERVERS[kind](fetch);
    const { text } = await call("list_batches", {});
    expect(JSON.parse(text).data).toEqual([{ id: "batch_1" }]);
    await call("list_batches", { after: "batch_1", limit: 5 });
    await call("list_eval_runs", { eval_id: "eval_1" });
    await call("list_eval_runs", { eval_id: "eval_1", after: "evalrun_1", limit: 5 });
    expect(seen).toEqual([
      "GET /batches",
      "GET /batches?after=batch_1&limit=5",
      "GET /evals/eval_1/runs?order=desc",
      "GET /evals/eval_1/runs?order=desc&after=evalrun_1&limit=5",
    ]);
  });
});

test("a late paid response body reports the key and where to check", async () => {
  const start = STARTS.create_batch!;
  for (const serve of [SERVERS.hosted, SERVERS.local]) {
    let key: string | null = null;
    const { call } = await serve(async (_, init) => {
      key = new Headers(init?.headers).get("idempotency-key");
      const response = Response.json({ id: "batch_1", object: "batch" });
      const text = response.text.bind(response);
      response.text = async () => {
        await Bun.sleep(100);
        return text();
      };
      return response;
    }, { startDeadlineMs: 25, deadlineMs: 500 });
    const result = await call("create_batch", { ...start.args, confirm_spend: true });
    expect(result.isError).toBe(true);
    expect(key).toMatch(UUID);
    expect(JSON.parse(result.text).error.message).toBe(
      lostText("Request failed: The request took longer than 0.025 s.", start, key),
    );
  }
});

test("the hosted time limit ends a paid start with the same text while the job is still created", async () => {
  for (const [name, start] of Object.entries(STARTS).filter(([, item]) => item.hosted)) {
    const stub = api(() => new Promise<Answer>(() => undefined));
    const { call } = await SERVERS.hosted(stub.fetch, { startDeadlineMs: 50, deadlineMs: 2_000 });
    const { text, isError } = await call(name, { ...start.args, confirm_spend: true });
    expect(isError).toBe(true);
    expect(JSON.parse(text).error.message).toBe(
      lostText(
        "Request failed: The request took longer than 0.05 s.",
        start,
        stub.paid[0]?.key ?? null,
      ),
    );
    expect(stub.started).toHaveLength(1);
  }
});

test("a lost distillation start names the prompts it uploaded, so the same request can be repeated", async () => {
  const prompts = join(dir, "prompts.jsonl");
  writeFileSync(prompts, `{"messages":[{"role":"user","content":"${SECRET}"}]}\n`);
  const stub = api(LOST["dropped connection"]?.[0], true);
  const args = { teacher: "t", student: "s", prompts };
  const { message } = await failed("local", "create_distillation", args, stub);
  const uploaded = String(stub.paid[0]?.body.prompts_file);
  const key = stub.paid[0]?.key ?? "";
  expect(message).toEndWith(
    `This request used Idempotency-Key ${key}. (your prompts were uploaded as ${uploaded}; to repeat this exact request, send that id as prompts_file instead of prompts, with the same key)`,
  );
  expect(message).not.toContain(SECRET);
  const { call } = await SERVERS.local(stub.fetch);
  const again = { teacher: "t", student: "s", prompts_file: uploaded, idempotency_key: key };
  expect((await call("create_distillation", { ...again, confirm_spend: true })).isError).toBe(
    false,
  );
  expect(stub.started).toHaveLength(1);
});

test.each([
  {
    name: "create_eval_run",
    list: "list_eval_runs",
    of: { eval_id: "eval_1" },
    again: "run the eval again",
  },
  {
    name: "compare_fine_tune",
    list: "get_fine_tune_comparison",
    of: { id: JOB },
    again: "compare again",
  },
] as const)(
  "$name refused after its run was saved: nothing billed started, and the failed run is listed",
  async ({ name, list, of, again }) => {
    const { args, what, path, hosted } = STARTS[name] as Start;
    for (const kind of hosted ? (["local", "hosted"] as const) : (["local"] as const))
      for (const [code, said] of [
        [
          "storage_limit_exceeded",
          `This account holds the most files allowed; delete some, then ${again}. Nothing was charged.`,
        ],
        [
          "rate_limit_exceeded",
          `This account has the most batches running; wait for one to end, then ${again}. Nothing was charged.`,
        ],
      ] as const) {
        const saved: Args[] = [];
        const { call } = await SERVERS[kind](async (url, init) => {
          expect(new URL(url).pathname).toEndWith(path);
          if (init?.method === "GET") return Response.json({ object: "list", data: saved });
          saved.push({ id: "run_1", status: "failed" });
          return refusal(429, code, said);
        });
        const { text, isError } = await call(name, { ...args, confirm_spend: true });
        expect(isError).toBe(true);
        expect(JSON.parse(text).error).toMatchObject({
          status: 429,
          code,
          message: `${said} This request started no billed ${what}.`,
        });
        expect(JSON.parse((await call(list, of)).text).data).toEqual(saved);
        expect(saved).toHaveLength(1);
      }
  },
);

test("a comparison refused because another one started first reads true", async () => {
  const said =
    "Another comparison of this job started first; read it with GET /v1/fine_tuning/jobs/{id}/compare.";
  const { args } = STARTS.compare_fine_tune as Start;
  const stub = api(() => refusal(400, "invalid_request", said));
  const { message } = await failed("local", "compare_fine_tune", args, stub);
  expect(message).toBe(`${said} This request started no billed comparison.`);
});
