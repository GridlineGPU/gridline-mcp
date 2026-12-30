import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { createAccountTools } from "./account.ts";
import { createClient, DEFAULT_BASE_URL, type FetchLike } from "./client.ts";
import { createLogin } from "./login.ts";
import { createRemoteHandler, REMOTE_MCP_URL } from "./remote.ts";
import { REMOTE_TOOLS } from "./remote-tools.ts";
import { createServer, LOCAL_TOOLS } from "./server.ts";
import {
  DATASETS_LIST_TOOL,
  REDACTED,
  TASK_CREATE_TOOL,
  TASK_DELETE_TOOL,
  TASK_GET_TOOL,
  TASK_IMPROVE_TOOL,
  TASK_LIMIT_MAX,
  TASK_LIST_TOOL,
  TASK_NAME_CHARS,
  TASK_NOT_LOGGED_IN,
  TASK_OPTION_KEYS,
  TASK_REFUSAL_MESSAGES,
  TASK_TOOLS,
  TASK_UPDATE_TOOL,
  TASK_VERSION_TOOL,
  TASK_VERSIONS_TOOL,
} from "./task-tools.ts";
import { callTool, TOOLS } from "./tools.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const FX = JSON.parse(read("./task-tools.fixture.json"));
const API = new URL(DEFAULT_BASE_URL).pathname;
const TASK: string = FX.ids.task;
type Refusal = {
  status: number;
  body: { error: { message: string; code: string; param: string } };
};
const refusal = (name: string) => FX.refusals[name] as Refusal;

function harness(changes: Record<string, unknown> = {}) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const routes: Record<string, unknown> = {
    "POST /tasks": FX.task,
    "GET /tasks": FX.list,
    [`GET /tasks/${TASK}`]: FX.task,
    [`PATCH /tasks/${TASK}`]: FX.task,
    [`DELETE /tasks/${TASK}`]: FX.deleted,
    [`GET /tasks/${TASK}/versions`]: FX.version_list,
    [`GET /tasks/${TASK}/versions/1`]: FX.version,
    [`POST /tasks/${TASK}/improve`]: FX.improved_task,
    ...changes,
  };
  const fetch: FetchLike = async (url, init) => {
    const target = new URL(url);
    const method = init?.method ?? "GET";
    const path = target.pathname.slice(API.length);
    const raw = init?.body;
    calls.push({
      method,
      path: path + target.search,
      body: typeof raw === "string" ? JSON.parse(raw) : null,
    });
    const answer = routes[`${method} ${path}`] as { status?: number; body?: unknown } | undefined;
    if (answer?.status !== undefined && answer.body !== undefined)
      return Response.json(answer.body, { status: answer.status });
    return Response.json(answer);
  };
  return {
    calls,
    client: createClient({ token: "glk_test_tasks", baseUrl: DEFAULT_BASE_URL, fetch }),
  };
}
const parse = (r: { content: ReadonlyArray<{ text: string }> }) =>
  JSON.parse(r.content[0]?.text ?? "");
const createArgs = (extra = {}) => ({
  name: "tickets",
  spec: FX.spec,
  teacher: FX.teacher,
  student: FX.student,
  data: FX.data,
  options: FX.options,
  metadata: FX.metadata,
  spend_cap_usd: FX.spend_cap_usd,
  confirm_spend: true,
  ...extra,
});
const accepts = (tool: { inputSchema: z.ZodRawShape }, args: Record<string, unknown>) =>
  z.object(tool.inputSchema).safeParse(args).success;
const QUOTE = {
  ...FX.dry_run.version,
  at: 1700000000,
  billing: "per_token",
  price_version: "2026-12-01",
  prompts: 400,
  teacher_batch: {
    model: FX.teacher,
    prompts: 400,
    input_tokens_max: 120000,
    output_tokens_max: 51200,
    input_usd_per_mtok: "0.100000",
    output_usd_per_mtok: "0.400000",
    max_usd: "0.032480",
    charge_usd: null,
  },
  fine_tune: { estimate: true, n_epochs: 2, estimated_usd: "1.10" },
  student_batch: null,
  max_total_usd: "1.250000",
  spend_cap_usd: "5.000000",
  within_cap: true,
  basis: "Per-token billing, the sum of the parts at the published prices.",
  selection: null,
  dry_run: true,
  teacher: FX.teacher,
  student: FX.student,
  options: FX.options,
  tokenizer: { shared: false },
  task: FX.spec,
};
const CREATE_QUOTE = { ...FX.dry_run, version: QUOTE };
const DATASET_HELD_OUT = {
  source: { kind: "dataset", id: "tickets", version: "v1" },
  sha256: "e".repeat(64),
  rows: 40,
  test_rows: 20,
  validation_rows: 20,
  gold_rows: 40,
  split_seed: 0,
  gold: {
    trained_on: "labels",
    job: FX.ids.job,
    test_rows: 20,
    validation_rows: 20,
    rows_sha256: "f".repeat(64),
  },
};
const IMPROVE_QUOTE = { ...FX.improve_dry_run, held_out: DATASET_HELD_OUT, version: QUOTE };

const SENTENCES = JSON.parse(read("./fixtures/task-sentences.json")) as Record<
  "both" | "hosted" | "packaged",
  Record<string, string[]>
>;

type Served = {
  tools: { name: string; title?: string; description?: string; inputSchema: unknown }[];
  call: (name: string, args: Record<string, unknown>) => Promise<string>;
};
const SERVERS: [
  "hosted" | "packaged",
  (fetch: FetchLike, token: string | null) => Promise<Served>,
][] = [
  [
    "hosted",
    async (fetch, token) => {
      const handle = createRemoteHandler({
        baseUrl: DEFAULT_BASE_URL,
        fetch,
        tools: [...REMOTE_TOOLS, ...TASK_TOOLS],
      });
      const rpc = async (method: string, params: Record<string, unknown>) => {
        const response = await handle(
          new Request(REMOTE_MCP_URL, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              ...(token === null ? {} : { authorization: `Bearer ${token}` }),
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          }),
        );
        return ((await response.json()) as { result: Record<string, unknown> }).result;
      };
      return {
        tools: (await rpc("tools/list", {})).tools as Served["tools"],
        call: async (name, args) =>
          ((await rpc("tools/call", { name, arguments: args })).content as { text: string }[])[0]
            ?.text ?? "",
      };
    },
  ],
  [
    "packaged",
    async (fetch, token) => {
      const account = {
        authUrl: "https://gridlinegpu.com",
        tokenFile: "/nonexistent/token",
        session: { token, source: null },
        fetch,
      };
      const server = createServer(
        createClient({ token, baseUrl: DEFAULT_BASE_URL, fetch }),
        createLogin({ ...account, apiUrl: DEFAULT_BASE_URL }),
        createAccountTools(account),
      );
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "test", version: "0.0.0" });
      await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
      return {
        tools: (await client.listTools()).tools,
        call: async (name, args) =>
          ((await client.callTool({ name, arguments: args })).content as { text: string }[])[0]
            ?.text ?? "",
      };
    },
  ],
];

describe.each(SERVERS)("unknown inputs on the %s server", (_, open) => {
  test("list accepted fields without echoing misspellings or metadata names", async () => {
    let requests = 0;
    const server = await open(async () => {
      requests++;
      return Response.json({});
    }, "glk_test_tasks");
    const wrong = await server.call("create_fine_tune", {
      model: FX.student,
      training_file: FX.ids.file,
      n_epoch: 4,
    });
    expect(wrong).toContain(REDACTED);
    expect(wrong).not.toContain("n_epoch");
    const schema = server.tools.find((tool) => tool.name === "create_fine_tune")?.inputSchema as {
      properties: Record<string, unknown>;
    };
    expect(wrong).toContain(`Supported fields are ${Object.keys(schema.properties).join(", ")}.`);
    const nested = await server.call(
      "task_create",
      createArgs({
        data: { dataset: { id: "tickets", [FX.secret]: 1 } },
      }),
    );
    expect(nested).toContain("Supported fields are id, version. at data.dataset");
    expect(nested.includes(FX.secret)).toBe(false);
    for (const [path, spec] of [
      ["spec.output", { ...FX.spec, output: { ...FX.spec.output, [FX.secret]: 1 } }],
      ["spec.examples", { ...FX.spec, examples: [{ [FX.secret]: "unknown" }] }],
    ] as const) {
      const result = await server.call("task_create", createArgs({ spec }));
      expect(result).toContain(` at ${path}`);
      expect(result.includes(FX.secret)).toBe(false);
    }
    const improve = await server.call("task_improve", {
      task_id: TASK,
      data: { prompts_file: FX.ids.file, [FX.secret]: 1 },
    });
    expect(improve).toContain("The only supported field is dataset.");
    expect(improve.includes(FX.secret)).toBe(false);
    expect(improve).not.toContain("Supported fields are prompts_file");
    expect(requests).toBe(0);
  });

  test("metadata errors omit input keys and still advertise string values", async () => {
    let requests = 0;
    const server = await open(async () => {
      requests++;
      return Response.json({});
    }, "glk_test_tasks");
    const tool = server.tools.find((entry) => entry.name === "create_batch");
    const schema = tool?.inputSchema as { properties: { metadata: unknown } };
    expect(schema.properties.metadata).toMatchObject({ additionalProperties: { type: "string" } });
    for (const bad of [1, [1], { text: FX.secret }]) {
      const message = await server.call("create_batch", {
        input_file_id: FX.ids.file,
        metadata: { [FX.secret]: bad },
      });
      expect(message.includes(FX.secret)).toBe(false);
      expect(message).toContain("Metadata values must be strings.");
    }
    expect(requests).toBe(0);
  });

  test("over-budget task quotes show the amount and warning without a start", async () => {
    const bodies: Record<string, unknown>[] = [];
    const server = await open(async (url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      const quote = String(url).endsWith("/improve") ? IMPROVE_QUOTE : CREATE_QUOTE;
      return Response.json({
        ...quote,
        version: { ...QUOTE, within_cap: false, max_total_usd: "5.000001" },
      });
    }, "glk_test_tasks");
    for (const [name, args] of [
      ["task_create", createArgs({ dry_run: true, confirm_spend: false })],
      ["task_improve", { task_id: TASK, ...FX.improve_body }],
    ] as const) {
      const reply = JSON.parse(await server.call(name, args));
      expect(reply.version?.max_total_usd).toBe("5.000001");
      expect(reply.version.within_cap).toBe(false);
      expect(reply.spend_cap_warning).toBe(
        "This quote exceeds spend_cap_usd. Gridline would refuse to start training with this cap. No job started.",
      );
    }
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ dry_run: true, spend_cap_usd: 5 });
    expect(bodies[1]).toEqual({ ...FX.improve_body, dry_run: true });
  });

  test("nullable metadata in task_create reaches the dry run", async () => {
    let body: unknown;
    const server = await open(async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return Response.json(CREATE_QUOTE);
    }, "glk_test_tasks");
    const reply = await server.call("task_create", createArgs({ metadata: null, dry_run: true }));
    expect(body).toMatchObject({ metadata: null, dry_run: true });
    expect(JSON.parse(reply).object).toBe("task.dry_run");
  });

  test("only batch serving is offered and unsupported updates stay local", async () => {
    let requests = 0;
    const server = await open(async () => {
      requests++;
      return Response.json(FX.task);
    }, "glk_test_tasks");
    const schema = server.tools.find((tool) => tool.name === "task_update")?.inputSchema as {
      properties: { serving: { enum?: string[]; const?: string } };
    };
    const serving = schema.properties.serving;
    expect(serving.enum ?? [serving.const]).toEqual(["batch"]);
    for (const value of ["exported", "near_line"]) {
      await server.call("task_update", { task_id: TASK, serving: value });
    }
    expect(requests).toBe(0);
    await server.call("task_update", { task_id: TASK, serving: "batch" });
    expect(requests).toBe(1);
  });

  test("the capacity option identifies the test-account restriction", async () => {
    const server = await open(async () => Response.json({}), "glk_test_tasks");
    const schema = server.tools.find((tool) => tool.name === "create_distillation")
      ?.inputSchema as {
      properties: { capacity_wait_hours: { description?: string } };
    };
    expect(schema.properties.capacity_wait_hours.description).toContain(
      "only Gridline test accounts",
    );
  });

  test("names a misplaced field without repeating its value or a credential used as a key", async () => {
    let requests = 0;
    const server = await open(async () => {
      requests++;
      return Response.json(FX.task);
    }, "glk_test_tasks");
    for (const extra of [
      { max_usd: FX.secret },
      { options: { max_usd: FX.secret } },
      { spec: { ...FX.spec, max_usd: FX.secret } },
      { spec: { ...FX.spec, output: { ...FX.spec.output, max_usd: FX.secret } } },
      { data: { dataset: { id: "tickets", max_usd: FX.secret } } },
    ]) {
      const message = await server.call("task_create", createArgs(extra));
      expect(message).toContain("max_usd");
      expect(message.includes(FX.secret)).toBe(false);
    }
    for (const key of [
      FX.secret,
      "glk_test_do_not_print",
      "access_token",
      "hunter2",
      "customer_secret_value",
    ]) {
      const message = await server.call("task_improve", { task_id: TASK, [key]: 1 });
      expect(message.includes(key)).toBe(false);
      expect(message).toContain(REDACTED);
      const nested = await server.call("task_create", createArgs({ options: { [key]: 1 } }));
      expect(nested.includes(key)).toBe(false);
      expect(nested).toContain(REDACTED);
    }
    expect(requests).toBe(0);
  });
});

describe.each(SERVERS)("the next step a task tool names, %s server", (kind, open) => {
  const refused = (status: number, code: string | null, message: string) =>
    open(
      async () => Response.json({ error: { message, type: "x", param: null, code } }, { status }),
      "glk_test_tasks",
    );
  const answering = (body: unknown) => open(async () => Response.json(body), "glk_test_tasks");

  test("an account without access is told to check the account, not its key", async () => {
    const said = "This account is not open yet. Add credit first, SECRET.";
    const { call } = await refused(403, "permission_denied", said);
    for (const [name, args] of [
      ["task_create", createArgs()],
      ["task_list", {}],
    ] as const) {
      const text = await call(name, args);
      expect(text).toContain(
        "This account can't do that yet. Verify your email, then check https://gridlinegpu.com/get-started. Add credit if it asks you to, or contact support if access is blocked.",
      );
      expect(text).not.toContain("This key");
      expect(text).not.toContain("SECRET");
    }
  });

  test("a key without the scope, or a 403 with no code of ours, still blames the key", async () => {
    for (const code of ["insufficient_permissions", "something_else", null]) {
      const { call } = await refused(403, code, "SECRET");
      const text = await call("task_list", {});
      expect(text).toContain("This key may not do that.");
      expect(text).not.toContain("SECRET");
    }
  });

  test("a spend cap that is too low is sent to the quote that shows the amount", async () => {
    const said = "Too few prompts fit spend_cap_usd $1.00: spend_cap_usd of at least $1.30.";
    const { call } = await refused(400, "spend_cap_exceeded", said);
    for (const [name, args] of [
      ["task_create", createArgs()],
      ["task_improve", { task_id: TASK, spend_cap_usd: 1 }],
    ] as const) {
      const text = await call(name, args);
      expect(text).toContain(
        "This job can cost more than spend_cap_usd. Get a quote without spend_cap_usd (dry_run: true for task_create), then set the cap to at least version.max_total_usd.",
      );
      expect(text).not.toContain("1.30");
    }
  });

  test("a task waiting for review is sent to its review page", async () => {
    const { call } = await answering(FX.versions.awaiting_review);
    const { action } = JSON.parse(await call("task_version_get", { task_id: TASK, number: 1 }));
    expect(action).toBe(
      `Task ${TASK} version 1 waits for your review. Read the sample and choose Continue or Stop at https://gridlinegpu.com/dashboard/jobs/${FX.ids.job}/review.`,
    );
  });

  test("a rejected key gets the step for this server", async () => {
    for (const code of ["invalid_api_key", null]) {
      const { call } = await refused(401, code, "SECRET");
      const { message } = JSON.parse(await call("task_list", {})).error;
      expect(message).toBe(
        `Gridline refused the request (HTTP 401, invalid_api_key): ${
          kind === "hosted"
            ? "This API key was not accepted. Check the key in the Authorization: Bearer header, or create one at https://gridlinegpu.com/dashboard/tokens."
            : TASK_REFUSAL_MESSAGES.invalid_api_key
        }`,
      );
    }
  });

  test("a 3xx says retry later, or that a paid start may have started, whatever its code says", async () => {
    for (const code of ["spend_cap_exceeded", "not_logged_in", "something_else", null]) {
      const { call } = await open(
        async () =>
          Response.json(
            { error: { message: "SECRET", type: "x", param: "spend_cap_usd", code } },
            { status: 307 },
          ),
        "glk_test_tasks",
      );
      for (const [name, args] of [
        ["task_create", createArgs()],
        ["task_list", {}],
      ] as const)
        expect(JSON.parse(await call(name, args)).error).toEqual({
          message:
            name === "task_create"
              ? expect.stringMatching(
                  /^Gridline answered with a redirect \(HTTP 307\), which was not followed\. A billed version may have started; check task_list for a new task before retrying\./,
                )
              : "Gridline refused the request (HTTP 307, server_error): The server could not complete the request; retry later.",
          status: 307,
          code: "server_error",
          param: null,
          type: null,
        });
    }
  });

  test("the sentences are exactly the listed ones, and each tool they name is registered", async () => {
    const { tools } = await answering({});
    const said = new Set<string>();
    const add = (text: string) => {
      const [refused = "", started] = text.split(/ (?=This request started no billed version\.$)/);
      if (started !== undefined) said.add(started);
      said.add(
        refused
          .replaceAll(TASK, "<task>")
          .replaceAll(FX.ids.job, "<job>")
          .replace(/HTTP \d{3}/, "HTTP <status>")
          .replace(/(?<=Idempotency-Key )[0-9a-f-]{36}/, "<key>"),
      );
    };
    const ask = async (served: Promise<Served>, name: string, args: Record<string, unknown>) => {
      const text = await (await served).call(name, args);
      if (!text.startsWith("{")) return add(text);
      const body = JSON.parse(text);
      const shown = body.latest_version ?? body;
      const sentence =
        body.error?.message ?? body.spend_cap_warning ?? shown.action ?? shown.diagnostic;
      if (sentence !== undefined) add(sentence);
    };
    const describe = (schema: unknown): void => {
      if (typeof schema !== "object" || schema === null) return;
      for (const [key, value] of Object.entries(schema))
        if (key === "description" && typeof value === "string") add(value);
        else describe(value);
    };
    for (const tool of tools.filter(({ name }) => TASK_TOOLS.some((t) => t.name === name))) {
      add(tool.title ?? "");
      describe(tool);
    }

    const get = { task_id: TASK, number: 1 };
    const dry = createArgs({ dry_run: true });
    const dataset = { dataset: { id: "tickets", version: "v1" } };
    for (const code of Object.keys(TASK_REFUSAL_MESSAGES))
      await ask(refused(400, code, "SECRET"), "task_create", createArgs());
    await ask(refused(403, null, "SECRET"), "task_list", {});
    await ask(refused(307, null, "SECRET"), "task_list", {});
    await ask(refused(307, null, "SECRET"), "task_create", createArgs());
    for (const message of [
      "teacher is a model id.",
      "teacher is required: send a model id. GET /v1/models lists the models for this account.",
      "No teacher was named and 3 rows of this dataset have no label. Name a teacher to answer them, or send a fully labelled dataset.",
    ])
      await ask(
        open(
          async () =>
            Response.json(
              { error: { message, type: "x", param: "teacher", code: "invalid_request" } },
              { status: 400 },
            ),
          "glk_test_tasks",
        ),
        "task_create",
        createArgs(),
      );
    await ask(
      open(async () => Response.json({}), null),
      "task_list",
      {},
    );
    await ask(
      open(async () => new Response("<html>"), "glk_test_tasks"),
      "task_list",
      {},
    );
    await ask(
      open(() => Promise.reject(new Error("no route")), "glk_test_tasks"),
      "task_list",
      {},
    );
    for (const version of Object.values(FX.versions))
      await ask(answering(version), "task_version_get", get);
    await ask(answering({}), "task_create", createArgs({ confirm_spend: false }));
    await ask(answering({}), "task_create", createArgs({ spend_cap_usd: undefined }));
    await ask(answering({}), "task_create", createArgs());
    await ask(answering({}), "task_list", {});
    await ask(answering({}), "task_get", { task_id: TASK });
    await ask(answering({}), "task_version_get", get);
    await ask(answering({}), "task_delete", { task_id: TASK });
    await ask(answering({ ...FX.task, latest_version: null }), "task_create", createArgs());
    await ask(answering({ ...FX.deleted, deleted: false }), "task_delete", { task_id: TASK });
    await ask(answering({}), "task_update", { task_id: TASK });
    for (const [name, args, quote] of [
      ["task_create", dry, CREATE_QUOTE],
      ["task_improve", { task_id: TASK, data: dataset }, IMPROVE_QUOTE],
    ] as const)
      for (const answer of [
        {},
        FX.task,
        { object: "task" },
        { ...quote, version: { ...QUOTE, max_total_usd: "" } },
        { ...quote, version: { ...QUOTE, within_cap: false } },
        { ...quote, name: "other", task: "other" },
        { ...quote, input: { kind: "prompts_file", file: "other" } },
        { ...quote, input: { dataset: { id: "other", version: "v1" } } },
        { ...quote, input: { dataset: { id: "tickets", version: "v7" } } },
        { ...quote, number: null },
        { ...quote, held_out: null },
      ])
        await ask(answering(answer), name, args);
    for (const input of [
      { kind: "prompts_file", file: FX.ids.file },
      { kind: "dataset" },
      { kind: "dataset", id: "other", version: "v1" },
      { kind: "dataset", id: "tickets", version: "v7" },
    ])
      await ask(answering({ ...CREATE_QUOTE, input }), "task_create", { ...dry, data: dataset });
    const options = [{ other: 1 }, ...TASK_OPTION_KEYS.map((key) => ({ [key]: {} }))].map(
      (value) => ({ options: value }),
    );
    for (const [name, args, bad] of [
      [
        "task_create",
        createArgs(),
        [
          { name: "" },
          { teacher: "a b" },
          { student: "a b" },
          { spec: {} },
          { data: {} },
          { metadata: { api_key: "x" } },
          ...options,
        ],
      ],
      ["task_update", { task_id: TASK }, [{ name: "" }, { metadata: { api_key: "x" } }]],
      ["task_improve", { task_id: TASK }, [{ data: FX.data }, ...options]],
    ] as const)
      for (const change of bad) await ask(answering({}), name, { ...args, ...change });

    const listed = { ...SENTENCES.both, ...SENTENCES[kind] };
    expect([...said].sort()).toEqual(Object.keys(listed).sort());
    const names = tools.map((tool) => tool.name);
    for (const [sentence, named] of Object.entries(listed))
      for (const tool of named)
        expect([sentence.includes(tool), names.includes(tool), tool]).toEqual([true, true, tool]);
  });
});

describe("task tools", () => {
  test("create sends the documented body and returns the task", async () => {
    const { calls, client } = harness();
    const result = await callTool(TASK_CREATE_TOOL, client, createArgs());
    expect(result.isError).toBeUndefined();
    expect(parse(result)).toEqual(FX.task);
    expect(calls).toEqual([{ method: "POST", path: "/tasks", body: FX.create_body }]);
  });

  test("dry_run quotes and needs no confirm_spend", async () => {
    const { calls, client } = harness({ "POST /tasks": CREATE_QUOTE });
    const { confirm_spend: _drop, ...rest } = createArgs({ dry_run: true });
    const result = await callTool(TASK_CREATE_TOOL, client, rest);
    expect(parse(result)).toEqual(CREATE_QUOTE);
    expect(calls[0]?.body).toEqual({ ...FX.create_body, dry_run: true });
  });

  test("create without spend_cap_usd is refused before any call, even with confirm_spend", async () => {
    const { calls, client } = harness();
    const { spend_cap_usd: _drop, ...rest } = createArgs();
    const result = await callTool(TASK_CREATE_TOOL, client, rest);
    expect([result.isError, parse(result).error.code, calls.length]).toEqual([
      true,
      "spend_cap_required",
      0,
    ]);
    const {
      spend_cap_usd: _cap,
      confirm_spend: _confirm,
      ...quoteOnly
    } = createArgs({ dry_run: true });
    const quoted = await callTool(
      TASK_CREATE_TOOL,
      harness({ "POST /tasks": CREATE_QUOTE }).client,
      quoteOnly,
    );
    expect(quoted.isError).toBeUndefined();
  });

  test("create without confirm_spend is refused before any call", async () => {
    const { calls, client } = harness();
    const { confirm_spend: _drop, ...rest } = createArgs();
    const result = await callTool(TASK_CREATE_TOOL, client, rest);
    expect([result.isError, parse(result).error.code, calls.length]).toEqual([
      true,
      "confirm_spend_required",
      0,
    ]);
  });

  test("every other route has a tool", async () => {
    const { calls, client } = harness();
    const run = async (tool: (typeof TASK_TOOLS)[number], args: Record<string, unknown>) =>
      parse(await callTool(tool, client, args));
    expect(await run(TASK_LIST_TOOL, { limit: 5, after: TASK })).toEqual(FX.list);
    expect(await run(TASK_GET_TOOL, { task_id: TASK })).toEqual(FX.task);
    expect(await run(TASK_UPDATE_TOOL, { task_id: TASK, name: "n", metadata: null })).toEqual(
      FX.task,
    );
    expect(await run(TASK_VERSIONS_TOOL, { task_id: TASK, limit: 5, before: 3 })).toEqual(
      FX.version_list,
    );
    expect(await run(TASK_VERSION_TOOL, { task_id: TASK, number: 1 })).toEqual(FX.version);
    expect(await run(TASK_DELETE_TOOL, { task_id: TASK })).toEqual(FX.deleted);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET /tasks?limit=5&after=${TASK}`,
      `GET /tasks/${TASK}`,
      `PATCH /tasks/${TASK}`,
      `GET /tasks/${TASK}/versions?limit=5&before=3`,
      `GET /tasks/${TASK}/versions/1`,
      `DELETE /tasks/${TASK}`,
    ]);
    expect(calls[2]?.body).toEqual({ name: "n", metadata: null });
  });

  test("bad input fails the schema, so no call is made", () => {
    const base = createArgs();
    const bad: [typeof TASK_CREATE_TOOL, Record<string, unknown>][] = [
      [TASK_CREATE_TOOL, { ...base, name: " " }],
      [TASK_CREATE_TOOL, { ...base, name: "x".repeat(TASK_NAME_CHARS + 1) }],
      [TASK_CREATE_TOOL, { ...base, spec: "label" }],
      [TASK_CREATE_TOOL, { ...base, data: { prompts_file: "nope" } }],
      [TASK_CREATE_TOOL, { ...base, data: { prompts_file: FX.ids.file, dataset: { id: "a" } } }],
      [TASK_CREATE_TOOL, { ...base, options: { no_such_option: 1 } }],
      [TASK_CREATE_TOOL, { ...base, spend_cap_usd: 0 }],
      [TASK_CREATE_TOOL, { ...base, metadata: { k: 1 } }],
      [TASK_GET_TOOL, { task_id: "task-1" }],
      [TASK_GET_TOOL, { task_id: "../files" }],
      [TASK_LIST_TOOL, { limit: 101 }],
      [TASK_VERSIONS_TOOL, { task_id: TASK, before: 0 }],
      [TASK_VERSION_TOOL, { task_id: TASK, number: 0 }],
      [TASK_UPDATE_TOOL, { task_id: TASK, serving: "sometimes" }],
    ];
    for (const [tool, args] of bad) expect(accepts(tool, args)).toBe(false);
    expect(accepts(TASK_CREATE_TOOL, base)).toBe(true);
  });

  test("improve is a quote only: it always sends dry_run and cannot spend", async () => {
    expect(TASK_IMPROVE_TOOL.spends).toBe(false);
    expect(TASK_IMPROVE_TOOL.readOnly).toBe(false);
    expect(Object.keys(TASK_IMPROVE_TOOL.inputSchema)).not.toContain("confirm_spend");
    expect(Object.keys(TASK_IMPROVE_TOOL.inputSchema)).not.toContain("dry_run");
    for (const extra of [{}, { dry_run: false }, { dry_run: true }, { confirm_spend: true }]) {
      const { calls, client } = harness({
        [`POST /tasks/${TASK}/improve`]: IMPROVE_QUOTE,
      });
      const result = await callTool(TASK_IMPROVE_TOOL, client, {
        task_id: TASK,
        ...FX.improve_body,
        ...extra,
      });
      expect(parse(result)).toEqual(IMPROVE_QUOTE);
      expect(calls).toEqual([
        {
          method: "POST",
          path: `/tasks/${TASK}/improve`,
          body: { ...FX.improve_body, dry_run: true },
        },
      ]);
    }
    const { client } = harness();
    const wrong = await callTool(TASK_IMPROVE_TOOL, client, { task_id: TASK });
    expect(wrong.isError).toBe(true);
  });

  test("the spend cap range is the same on create and improve", () => {
    const limit = 10_000;
    for (const [tool, base] of [
      [TASK_CREATE_TOOL, createArgs()],
      [TASK_IMPROVE_TOOL, { task_id: TASK }],
    ] as const) {
      for (const cap of [limit + 1, 0, -1, Number.POSITIVE_INFINITY, Number.NaN])
        expect(accepts(tool, { ...base, spend_cap_usd: cap })).toBe(false);
      for (const cap of [limit, 0.01, 5])
        expect(accepts(tool, { ...base, spend_cap_usd: cap })).toBe(true);
    }
  });

  test("improve accepts a dataset or no data, never a well-formed file id", () => {
    const schema = z.object(TASK_IMPROVE_TOOL.inputSchema);
    expect(schema.safeParse({ task_id: TASK }).success).toBe(true);
    expect(schema.safeParse({ task_id: TASK, data: FX.dataset_data }).success).toBe(true);
    expect(schema.safeParse({ task_id: TASK, data: FX.data }).success).toBe(false);
  });

  test("improve refuses bad input in the schema and keeps refusals fixed", async () => {
    const schema = z.object(TASK_IMPROVE_TOOL.inputSchema);
    for (const bad of [
      { task_id: "task-1" },
      { task_id: TASK, data: { prompts_file: "x" } },
      { task_id: TASK, data: FX.data },
      { task_id: TASK, data: { dataset: { [FX.secret]: 1 } } },
      { task_id: TASK, options: { [FX.secret]: 1 } },
      { task_id: TASK, spend_cap_usd: 0 },
    ]) {
      const parsed = schema.safeParse(bad);
      expect(parsed.success).toBe(false);
      expect(JSON.stringify(parsed.error?.issues)).not.toContain(FX.secret);
    }
    for (const name of ["held_out_expired", "task_version_open", "credential_in_message"]) {
      const { client } = harness({ [`POST /tasks/${TASK}/improve`]: refusal(name) });
      const result = await callTool(TASK_IMPROVE_TOOL, client, { task_id: TASK });
      expect(result.isError).toBe(true);
      expect(parse(result).error.status).toBe(refusal(name).status);
      expect(JSON.stringify(result)).not.toContain(refusal(name).body.error.message);
      expect(JSON.stringify(result)).not.toContain(FX.secret);
    }
  });

  test("an empty update is refused before any call", async () => {
    const { calls, client } = harness();
    const result = await callTool(TASK_UPDATE_TOOL, client, { task_id: TASK });
    expect([result.isError, calls.length]).toEqual([true, 0]);
  });

  test("the server's refusals keep code, status and param with a fixed message", async () => {
    const cases: [string, string, (typeof TASK_TOOLS)[number], Record<string, unknown>][] = [
      ["flag_off", `GET /tasks/${TASK}`, TASK_GET_TOOL, { task_id: TASK }],
      ["task_not_found", `GET /tasks/${TASK}`, TASK_GET_TOOL, { task_id: TASK }],
      [
        "version_not_found",
        `GET /tasks/${TASK}/versions/1`,
        TASK_VERSION_TOOL,
        { task_id: TASK, number: 1 },
      ],
      ["task_limit", "POST /tasks", TASK_CREATE_TOOL, createArgs()],
      ["invalid_file", "POST /tasks", TASK_CREATE_TOOL, createArgs()],
      ["budget", "POST /tasks", TASK_CREATE_TOOL, createArgs()],
      ["task_version_open", `DELETE /tasks/${TASK}`, TASK_DELETE_TOOL, { task_id: TASK }],
    ];
    for (const [name, route, tool, args] of cases) {
      const { client } = harness({ [route]: refusal(name) });
      const result = await callTool(tool, client, args);
      const want = refusal(name);
      expect(result.isError).toBe(true);
      expect(parse(result).error).toMatchObject({
        status: want.status,
        code: want.body.error.code,
        param: want.body.error.param,
      });
      expect(parse(result).error.message).toContain(
        name === "budget"
          ? "This job can cost more than spend_cap_usd."
          : TASK_REFUSAL_MESSAGES[want.body.error.code],
      );
      expect(parse(result).error.message).not.toContain(want.body.error.message);
    }
  });

  test("a version is returned intact for every status; paused says what to do, the rest say why in a diagnostic", async () => {
    const table: [string, "plain" | "paused" | "diagnostic"][] = [
      ["queued", "plain"],
      ["running", "plain"],
      ["cancelling", "plain"],
      ["waiting_for_capacity", "plain"],
      ["succeeded", "plain"],
      ["awaiting_review", "paused"],
      ["awaiting_decision", "paused"],
      ["failed", "diagnostic"],
      ["cancelled", "diagnostic"],
      ["expired", "diagnostic"],
    ];
    for (const [status, want] of table) {
      const version = FX.versions[status];
      for (const [tool, args, route, answer] of [
        [TASK_VERSION_TOOL, { task_id: TASK, number: 1 }, `GET /tasks/${TASK}/versions/1`, version],
        [TASK_CREATE_TOOL, createArgs(), "POST /tasks", { ...FX.task, latest_version: version }],
      ] as const) {
        const { client } = harness({ [route]: answer });
        const result = await callTool(tool, client, { ...args });
        expect(result.isError).toBeUndefined();
        const body = parse(result);
        const shown = tool === TASK_VERSION_TOOL ? body : body.latest_version;
        expect(shown).toMatchObject(version);
        expect(shown.state).toBe(
          want === "plain"
            ? undefined
            : status === "expired"
              ? "unknown"
              : want === "paused"
                ? "paused"
                : "terminal",
        );
        if (want === "paused") {
          expect(shown.action).toContain(FX.ids.job);
          expect(shown.action).not.toContain("review_distillation");
        }
        if (want === "diagnostic") {
          expect(shown.diagnostic).toContain(FX.ids.job);
          if (status !== "expired") expect(shown.diagnostic).toContain(status);
          else expect(shown.diagnostic).not.toContain(status);
        }
        if (tool === TASK_CREATE_TOOL)
          expect(body).toMatchObject({ ...FX.task, latest_version: version });
      }
    }
  });

  test("the destructive hint reaches the client for exactly the tools that can replace, delete or spend", async () => {
    const server = createServer(
      createClient({
        token: "glk_test_tasks",
        baseUrl: DEFAULT_BASE_URL,
        fetch: async () => Response.json({}),
      }),
      undefined,
      [],
      { tools: TASK_TOOLS },
    );
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const { tools } = await client.listTools();
    expect(tools.map((t) => [t.name, t.annotations?.destructiveHint])).toEqual(
      TASK_TOOLS.map((t) => [t.name, t.destructive === true || t.spends]),
    );
  });

  test("an answer of the wrong object is a contract error", async () => {
    const { client } = harness({
      [`GET /tasks/${TASK}`]: FX.version,
      [`DELETE /tasks/${TASK}`]: { ...FX.deleted, deleted: false },
    });
    for (const [tool, args] of [
      [TASK_GET_TOOL, { task_id: TASK }],
      [TASK_DELETE_TOOL, { task_id: TASK }],
    ] as const)
      expect(parse(await callTool(tool, client, args)).error.code).toBe("remote_contract_invalid");
  });

  test("a provider key is refused by the schema and never echoed", async () => {
    const secret: string = FX.secret;
    const leaks: Record<string, unknown>[] = [
      { options: { frontier_api_key: secret } },
      { options: { [secret]: 1 } },
      { data: { [secret]: FX.ids.file } },
      { data: { dataset: { [secret]: "x" } } },
      { data: { dataset: { id: secret } } },
      { data: { prompts_file: secret } },
      { metadata: { [secret.repeat(3)]: "v" } },
      { metadata: { [secret]: 1 } },
      { metadata: { team: { [secret]: 1 } } },
      { metadata: { frontier_api_key: secret } },
      { metadata: { team: "x", Frontier_Key: secret } },
      { metadata: { k: secret.repeat(20) } },
      { name: secret.repeat(5) },
      { spec: { ...FX.spec, [secret]: 1 } },
      { spec: { ...FX.spec, output: { ...FX.spec.output, [secret]: 1 } } },
      { spec: { ...FX.spec, examples: [{ input: "a", output: "bug", [secret]: 1 }] } },
      { spec: { ...FX.spec, output: { type: secret } } },
      { spec: { ...FX.spec, output: { type: "constructor" } } },
    ];
    const update = z.object(TASK_UPDATE_TOOL.inputSchema);
    for (const metadata of [{ frontier_api_key: secret }, { [secret]: 1 }]) {
      const parsed = update.safeParse({ task_id: TASK, metadata });
      expect(parsed.success).toBe(false);
      expect(JSON.stringify(parsed.error?.issues)).not.toContain(secret);
    }
    for (const extra of leaks) {
      const parsed = z.object(TASK_CREATE_TOOL.inputSchema).safeParse(createArgs(extra));
      expect(parsed.success).toBe(false);
      expect(JSON.stringify(parsed.error?.issues)).not.toContain(secret);
    }
    const { calls, client } = harness({ [`GET /tasks/${TASK}`]: refusal("task_not_found") });
    const result = await callTool(TASK_GET_TOOL, client, { task_id: TASK });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(calls)).not.toContain(secret);
    for (const tool of TASK_TOOLS)
      expect(Object.keys(tool.inputSchema).filter((name) => /frontier|key/i.test(name))).toEqual(
        tool.name === "task_create" ? ["idempotency_key"] : [],
      );
  });

  test("ordinary metadata labels stay usable and credential-named ones are refused", () => {
    const ok = [
      "tokenizer_revision",
      "frontier_model",
      "max_tokens",
      "team",
      "keyboard",
      "secretariat",
    ];
    const bad = [
      "frontier_api_key",
      "Frontier_Key",
      "api-key",
      "openai_api_key",
      "access_token",
      "token",
      "password",
      "team_secret",
      "Authorization",
      "credentials",
      "openaiApiKey",
      "OpenAIApiKey",
      "openaiapikey",
      "frontierApiKey",
      "accessToken",
    ];
    for (const key of ok)
      expect(accepts(TASK_UPDATE_TOOL, { task_id: TASK, metadata: { [key]: "v2" } })).toBe(true);
    for (const key of bad)
      expect(accepts(TASK_UPDATE_TOOL, { task_id: TASK, metadata: { [key]: "v2" } })).toBe(false);
  });

  test("a task that already holds a credential is redacted on every read", async () => {
    const secret: string = FX.secret;
    const leaked = {
      ...FX.task,
      metadata: { frontier_api_key: secret, openaiApiKey: secret, team: "support" },
    };
    const shown = {
      ...FX.task,
      metadata: { frontier_api_key: REDACTED, openaiApiKey: REDACTED, team: "support" },
    };
    const { client } = harness({
      "GET /tasks": { ...FX.list, data: [leaked] },
      [`GET /tasks/${TASK}`]: leaked,
      [`PATCH /tasks/${TASK}`]: leaked,
      "POST /tasks": leaked,
    });
    const run = async (tool: (typeof TASK_TOOLS)[number], args: Record<string, unknown>) =>
      parse(await callTool(tool, client, args));
    expect(await run(TASK_GET_TOOL, { task_id: TASK })).toEqual(shown);
    expect((await run(TASK_LIST_TOOL, {})).data).toEqual([shown]);
    expect(await run(TASK_UPDATE_TOOL, { task_id: TASK, name: "n" })).toEqual(shown);
    expect(await run(TASK_CREATE_TOOL, createArgs())).toEqual(shown);
  });

  test("no tool shows a server message, param, code or status that can carry a credential", async () => {
    const secret: string = FX.secret;
    const calls: [string, (typeof TASK_TOOLS)[number], Record<string, unknown>][] = [
      ["POST /tasks", TASK_CREATE_TOOL, createArgs()],
      ["GET /tasks", TASK_LIST_TOOL, {}],
      [`GET /tasks/${TASK}`, TASK_GET_TOOL, { task_id: TASK }],
      [`PATCH /tasks/${TASK}`, TASK_UPDATE_TOOL, { task_id: TASK, name: "n" }],
      [`DELETE /tasks/${TASK}`, TASK_DELETE_TOOL, { task_id: TASK }],
      [`GET /tasks/${TASK}/versions`, TASK_VERSIONS_TOOL, { task_id: TASK }],
      [`GET /tasks/${TASK}/versions/1`, TASK_VERSION_TOOL, { task_id: TASK, number: 1 }],
      [`POST /tasks/${TASK}/improve`, TASK_IMPROVE_TOOL, { task_id: TASK }],
      ["GET /datasets", DATASETS_LIST_TOOL, {}],
    ];
    for (const name of ["credential_in_message", "credential_unknown_code", "schema_keyword"]) {
      for (const [route, tool, args] of calls) {
        const { client } = harness({ [route]: refusal(name) });
        const result = await callTool(tool, client, args);
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).not.toContain(secret);
        expect(Object.keys(TASK_REFUSAL_MESSAGES)).toContain(parse(result).error.code);
        expect(parse(result).error.status).toBe(refusal(name).status);
      }
    }
    const weird = {
      ...FX.version,
      status: secret,
      task: secret,
      distillation_job: secret,
      number: secret,
    };
    const { client } = harness({ [`GET /tasks/${TASK}/versions/1`]: weird });
    const result = await callTool(TASK_VERSION_TOOL, client, { task_id: TASK, number: 1 });
    expect(parse(result).diagnostic).not.toContain(secret);
  });

  test("a refusal without a known code is judged by its status, as in the SDK", async () => {
    const want: Record<number, string> = {
      401: "invalid_api_key",
      403: "permission_denied",
      404: "not_found",
      409: "invalid_state",
      429: "rate_limit_exceeded",
      500: "server_error",
      503: "server_error",
      400: "invalid_request",
      418: "invalid_request",
    };
    for (const [status, code] of Object.entries(want)) {
      for (const body of [{}, { error: { message: FX.secret, code: FX.secret } }]) {
        const { client } = harness({ [`GET /tasks/${TASK}`]: { status: Number(status), body } });
        const result = await callTool(TASK_GET_TOOL, client, { task_id: TASK });
        expect(parse(result).error).toMatchObject({ status: Number(status), code });
        expect(JSON.stringify(result)).not.toContain(FX.secret);
      }
    }
  });

  test("known server codes keep their signal with a fixed message", async () => {
    for (const code of [
      "invalid_file_format",
      "storage_limit_exceeded",
      "limit_unenforceable",
      "adapter_invalid",
      "model_retired",
    ]) {
      const { client } = harness({
        "POST /tasks": {
          status: 400,
          body: { error: { message: FX.secret, code, param: "prompts_file" } },
        },
      });
      const result = await callTool(TASK_CREATE_TOOL, client, createArgs());
      expect(parse(result).error).toMatchObject({ code, param: "prompts_file" });
      expect(parse(result).error.message).toContain(TASK_REFUSAL_MESSAGES[code]);
      expect(JSON.stringify(result)).not.toContain(FX.secret);
    }
  });

  test("a non-JSON refusal is judged by its status", async () => {
    const fetch: FetchLike = async () => new Response(`<html>${FX.secret}</html>`, { status: 429 });
    const client = createClient({ token: "glk_test_tasks", baseUrl: DEFAULT_BASE_URL, fetch });
    const result = await callTool(TASK_GET_TOOL, client, { task_id: TASK });
    expect(parse(result).error).toMatchObject({ status: 429, code: "rate_limit_exceeded" });
    expect(JSON.stringify(result)).not.toContain(FX.secret);
  });

  test("with no token the local not_logged_in signal survives with a safe login message", async () => {
    let called = 0;
    const fetch: FetchLike = async () => {
      called += 1;
      return Response.json({});
    };
    const client = createClient({ token: null, baseUrl: DEFAULT_BASE_URL, fetch });
    for (const [tool, args] of [
      [TASK_GET_TOOL, { task_id: TASK }],
      [TASK_LIST_TOOL, {}],
      [TASK_DELETE_TOOL, { task_id: TASK }],
      [TASK_UPDATE_TOOL, { task_id: TASK, name: "n" }],
    ] as const) {
      const result = await callTool(tool, client, { ...args });
      expect(result.isError).toBe(true);
      expect(parse(result).error).toMatchObject({
        status: 401,
        code: "not_logged_in",
        message: TASK_NOT_LOGGED_IN,
      });
    }
    expect(called).toBe(0);
  });

  test("no fixed message advises deleting anything", () => {
    for (const [code, message] of Object.entries(TASK_REFUSAL_MESSAGES))
      expect([code, message.toLowerCase().includes("delete")]).toEqual([code, false]);
  });

  test("a schema refusal keeps status, code and param but not the server's message", async () => {
    const secret: string = FX.secret;
    const refused = refusal("schema_keyword");
    expect(refused.body.error.message).toContain(secret);
    for (const dry_run of [false, true]) {
      const { client } = harness({ "POST /tasks": refused });
      const result = await callTool(TASK_CREATE_TOOL, client, createArgs({ dry_run }));
      expect(result.isError).toBe(true);
      expect(parse(result).error).toMatchObject({
        status: refused.status,
        code: refused.body.error.code,
        param: refused.body.error.param,
      });
      expect(parse(result).error.message).toContain(TASK_REFUSAL_MESSAGES.invalid_request);
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  });

  test("the local server lists the task tools; the hosted one only when its flags add them", () => {
    const names = TASK_TOOLS.map((t) => t.name);
    expect(LOCAL_TOOLS.map((t) => t.name).filter((n) => names.includes(n))).toEqual(names);
    expect([...TOOLS, ...REMOTE_TOOLS].map((t) => t.name).filter((n) => names.includes(n))).toEqual(
      [],
    );
  });
});

describe("a quote is bound to its request", () => {
  type Shown = {
    code: string;
    message: string;
    status: number;
    param: string | null;
    type: string | null;
  } | null;
  const ask = async (
    route: string,
    tool: (typeof TASK_TOOLS)[number],
    answer: unknown,
    args: Record<string, unknown>,
  ) => {
    const { calls, client } = harness({ [route]: answer });
    const result = await callTool(tool, client, args);
    return { result, calls, error: (result.isError ? parse(result).error : null) as Shown };
  };
  const create = (answer: unknown, extra: Record<string, unknown> = {}) => {
    const { confirm_spend: _drop, ...args } = createArgs({ dry_run: true, ...extra });
    return ask("POST /tasks", TASK_CREATE_TOOL, answer, args);
  };
  const improve = (answer: unknown, extra: Record<string, unknown> = {}) =>
    ask(`POST /tasks/${TASK}/improve`, TASK_IMPROVE_TOOL, answer, {
      task_id: TASK,
      ...FX.improve_body,
      ...extra,
    });
  const NO_JOB = "It is marked as a dry run, so it started no job.";
  const UNMARKED = "so this tool cannot tell that no job started";

  test("a matched quote comes back whole, with its warnings, credit and advice", async () => {
    const version = {
      ...QUOTE,
      warnings: [
        {
          code: "teacher_answers_may_be_cut",
          message: "Some teacher answers may be cut at max_tokens.",
        },
      ],
      credit: {
        available_usd: "10.000000",
        needed_usd: "1.250000",
        enough: true,
        message: "The account's available credit, $10.00, covers this quote.",
      },
    };
    const created = { ...CREATE_QUOTE, version };
    const made = await create(created);
    expect([made.error, parse(made.result)]).toEqual([null, created]);
    const improved = {
      ...IMPROVE_QUOTE,
      version,
      advice: [{ code: "labels_unused", message: "You have 300 labelled rows; ..." }],
    };
    const quoted = await improve(improved);
    expect([quoted.error, parse(quoted.result)]).toEqual([null, improved]);
  });

  test("an omitted dataset version or data binds to what the server chose", async () => {
    const dataset = { kind: "dataset", id: "tickets", version: "v1" };
    for (const pending of [
      improve(IMPROVE_QUOTE, { data: { dataset: { id: "tickets" } } }),
      improve(IMPROVE_QUOTE, { data: { dataset: { id: "tickets", version: null } } }),
      improve(IMPROVE_QUOTE, { data: undefined }),
      create({ ...CREATE_QUOTE, input: dataset }, { data: { dataset: { id: "tickets" } } }),
      create({ ...CREATE_QUOTE, input: dataset }, { data: FX.dataset_data }),
      create(
        { ...CREATE_QUOTE, version: { ...QUOTE, max_total_usd: "9.000000", spend_cap_usd: null } },
        {
          spend_cap_usd: undefined,
        },
      ),
    ])
      expect((await pending).error).toBeNull();
  });

  test("a quote for another task, dataset, version, file or name is refused, once", async () => {
    const other = `task-${"b".repeat(32)}`;
    const otherFile = `file-${"e".repeat(32)}`;
    const cases: [Promise<{ error: Shown; calls: unknown[] }>, string][] = [
      [improve({ ...IMPROVE_QUOTE, task: other }), "is for a different task than task_id"],
      [
        improve({ ...IMPROVE_QUOTE, input: { dataset: { id: "billing", version: "v1" } } }),
        "is for a different dataset than data.dataset.id",
      ],
      [
        improve({ ...IMPROVE_QUOTE, input: { dataset: { id: "tickets", version: "v7" } } }),
        "is for a different dataset version than data.dataset.version",
      ],
      [
        improve({ ...IMPROVE_QUOTE, input: { prompts_file: FX.ids.file } }, { data: undefined }),
        "names no dataset id and version (input)",
      ],
      [create({ ...CREATE_QUOTE, name: "billing" }), "does not carry the name you sent (name)"],
      [
        create({ ...CREATE_QUOTE, input: { kind: "prompts_file", file: otherFile } }),
        "is for different data than data.prompts_file",
      ],
      [
        create(
          { ...CREATE_QUOTE, input: { kind: "dataset", id: "tickets", version: "v1" } },
          { data: { dataset: { id: "tickets", version: "v7" } } },
        ),
        "is for a different dataset version than data.dataset.version",
      ],
      [create(CREATE_QUOTE, { data: FX.dataset_data }), "is for different data than data.dataset"],
    ];
    for (const [pending, said] of cases) {
      const { error, calls } = await pending;
      expect(error?.code).toBe("remote_contract_invalid");
      expect(error?.message).toContain(said);
      expect(error?.message).toContain(NO_JOB);
      expect(error?.message).toContain("this tool does not retry on its own.");
      for (const echoed of [other, otherFile, "billing", "v7"])
        expect(error?.message).not.toContain(echoed);
      expect(calls).toHaveLength(1);
    }
    const { error } = await improve({ ...IMPROVE_QUOTE, task: other });
    expect(error?.message).toBe(
      `The task.improve.dry_run quote is for a different task than task_id, so it cannot be used. ${NO_JOB} Re-read the task with task_get, then run task_improve again with the same inputs; this tool does not retry on its own.`,
    );
  });

  test("refuses an invalid ceiling or mismatched job and keeps a valid over-cap quote", async () => {
    const { max_total_usd: _drop, ...noCeiling } = QUOTE;
    const bad = [1.25, "-1.000000", "NaN", "Infinity", "1e3", "", "1.2345678", "9".repeat(400)];
    for (const version of [noCeiling, ...bad.map((max_total_usd) => ({ ...QUOTE, max_total_usd }))])
      for (const pending of [
        create({ ...CREATE_QUOTE, version }),
        improve({ ...IMPROVE_QUOTE, version }),
      ]) {
        const { error, calls } = await pending;
        expect(error?.code).toBe("remote_contract_invalid");
        expect(error?.message).toContain(
          "has no valid cost ceiling (version.max_total_usd, US dollars as a decimal string)",
        );
        expect(calls).toHaveLength(1);
      }
    const overCap = await create({
      ...CREATE_QUOTE,
      version: { ...QUOTE, max_total_usd: "5.000001" },
    });
    const outside = await improve({ ...IMPROVE_QUOTE, version: { ...QUOTE, within_cap: false } });
    for (const { result, calls, error } of [overCap, outside]) {
      expect(error).toBeNull();
      expect(parse(result).spend_cap_warning).toContain("No job started.");
      expect(calls).toHaveLength(1);
    }
    expect(parse(overCap.result).version.max_total_usd).toBe("5.000001");
    expect(parse(outside.result).version.within_cap).toBe(false);
    const mismatch = await improve({
      ...IMPROVE_QUOTE,
      task: "other",
      version: { ...QUOTE, within_cap: false },
    });
    expect(mismatch.error?.message).toContain("is for a different task");
    const exact = await create({
      ...CREATE_QUOTE,
      version: { ...QUOTE, max_total_usd: "5.000000" },
    });
    expect(exact.error).toBeNull();
    expect(parse(exact.result).spend_cap_warning).toBeUndefined();
    const version = { ...QUOTE, max_total_usd: "5.000000" };
    for (const [call, quote] of [
      [create, { ...CREATE_QUOTE, version }],
      [improve, { ...IMPROVE_QUOTE, version }],
    ] as const) {
      const near = await call(quote, { spend_cap_usd: 4.9999999999995 });
      expect(near.error).toBeNull();
      expect(parse(near.result).spend_cap_warning).toBeUndefined();
      const below = await call(quote, { spend_cap_usd: 4.999999999998 });
      expect(below.error).toBeNull();
      expect(parse(below.result).spend_cap_warning).toContain("exceeds spend_cap_usd");
    }
  });

  test("a started job never passes as a quote, and its job is named so it can be cancelled", async () => {
    const improved = await improve(FX.improved_task);
    expect(improved.error).toEqual({
      code: "quote_started_job",
      message: `task_improve asked for a quote only, but Gridline answered with a started job (task ${TASK}, version 2, job ${FX.ids.job}, status queued). It may be billed. Check it with get_distillation (id ${FX.ids.job}) or task_version_get, and cancel it with cancel_distillation if it should not run. Do not run the dry run again until you have checked.`,
      status: 502,
      param: null,
      type: null,
    });
    const created = await create(FX.task);
    expect(created.error?.message).toContain(
      `task_create asked for a quote only, but Gridline answered with a started job (task ${TASK}, version 1, job ${FX.ids.job}, status succeeded).`,
    );
    const secret: string = FX.secret;
    const hybrids: [Promise<{ error: Shown; calls: unknown[] }>, string][] = [
      [
        improve({ ...IMPROVE_QUOTE, version: { ...QUOTE, dry_run: false } }),
        `(task ${TASK}, version 2, job ?). It may be billed. Find the job with list_distillations or task_list`,
      ],
      [
        improve({
          ...IMPROVE_QUOTE,
          version: { ...QUOTE, distillation_job: FX.ids.job, status: "running" },
        }),
        `(task ${TASK}, version 2, job ${FX.ids.job}, status running)`,
      ],
      [
        create({ ...CREATE_QUOTE, latest_version: FX.task.latest_version }),
        `(task ${TASK}, version 1, job ${FX.ids.job}, status succeeded)`,
      ],
      [create({ ...CREATE_QUOTE, version: { ...QUOTE, id: FX.ids.job } }), `job ${FX.ids.job})`],
      [create(FX.version), `(task ${TASK}, version 1, job ${FX.ids.job}, status succeeded)`],
      [
        improve({
          ...FX.improved_task,
          id: secret,
          latest_version: {
            ...FX.improved_task.latest_version,
            distillation_job: secret,
            status: secret,
          },
        }),
        `(task ${TASK}, version 2, job ?)`,
      ],
    ];
    for (const [pending, said] of hybrids) {
      const { error, calls } = await pending;
      expect(error?.code).toBe("quote_started_job");
      expect(error?.message).toContain(said);
      expect(error?.message).toContain("cancel it with cancel_distillation");
      expect(error?.message).not.toContain(secret);
      expect(calls).toHaveLength(1);
    }
  });

  test("a gold held-out set naming the first job is still a quote", async () => {
    expect(IMPROVE_QUOTE.held_out.gold.job).toBe(FX.ids.job);
    expect((await improve(IMPROVE_QUOTE)).error).toBeNull();
  });

  test("an unmarked or incomplete reply is refused, without a retry", async () => {
    const { held_out: _held, ...noHeldOut } = IMPROVE_QUOTE;
    const { number: _number, ...noNumber } = IMPROVE_QUOTE;
    const { input: _input, ...noInput } = IMPROVE_QUOTE;
    const { dry_run: _dry, ...unmarked } = QUOTE;
    const { name: _name, ...noName } = CREATE_QUOTE;
    const cases: [Promise<{ error: Shown; calls: unknown[] }>, string][] = [
      [improve({}), UNMARKED],
      [improve(null), UNMARKED],
      [improve({ object: "task.improve.dry_run" }), UNMARKED],
      [improve({ ...IMPROVE_QUOTE, object: "task.dry_run" }), UNMARKED],
      [improve({ ...IMPROVE_QUOTE, version: unmarked }), UNMARKED],
      [improve({ ...IMPROVE_QUOTE, version: { ...QUOTE, object: "batch.quote" } }), UNMARKED],
      [create({ ...CREATE_QUOTE, version: unmarked }), UNMARKED],
      [improve(noHeldOut), "has no frozen held-out set (held_out)"],
      [improve({ ...noNumber, number: 0 }), "has no version number (number)"],
      [improve(noNumber), "has no version number (number)"],
      [improve(noInput), "names no dataset id and version (input)"],
      [create(noName), "does not carry the name you sent (name)"],
    ];
    for (const [pending, said] of cases) {
      const { error, calls } = await pending;
      expect(error?.code).toBe("remote_contract_invalid");
      expect(error?.message).toContain(said);
      expect(calls).toHaveLength(1);
    }
    expect((await improve({})).error?.message).toBe(
      "The answer is not a task.improve.dry_run quote marked dry_run: true, so this tool cannot tell that no job started. Check list_distillations for a job you did not mean to start and cancel it with cancel_distillation; run the dry run again only after that.",
    );
  });

});

describe("task fields", () => {
  test("name and metadata are sent as given on create and update", async () => {
    const { calls, client } = harness();
    await callTool(TASK_UPDATE_TOOL, client, { task_id: TASK, name: " tickets " });
    await callTool(TASK_CREATE_TOOL, client, createArgs({ name: " tickets ", dry_run: true }));
    expect(calls.map((call) => (call.body as { name: string }).name)).toEqual([
      " tickets ",
      " tickets ",
    ]);
  });
});

describe("datasets_list reads GET /datasets", () => {
  const LISTED = {
    object: "list",
    data: [
      {
        object: "dataset",
        id: "tickets",
        version: "v1",
        file: FX.ids.file,
        source_format: "csv",
        rows: 120,
        train_rows: 100,
        validation_rows: 20,
        created_at: 1_765_000_000,
        expires_at: 1_767_592_000,
      },
    ],
    first_id: "tickets",
    last_id: "tickets",
    has_more: false,
  };

  test("one page comes back as the server sent it, with limit and after on the wire", async () => {
    const { calls, client } = harness({ "GET /datasets": LISTED });
    const result = await callTool(DATASETS_LIST_TOOL, client, { limit: 5, after: "tickets" });
    expect(parse(result)).toEqual(LISTED);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /datasets?limit=5&after=tickets",
    ]);
  });

  test("bad input fails the schema, and an answer that is not a list is a contract error", async () => {
    for (const args of [{ limit: 0 }, { limit: TASK_LIMIT_MAX + 1 }, { after: "../files" }])
      expect(accepts(DATASETS_LIST_TOOL, args)).toBe(false);
    expect(accepts(DATASETS_LIST_TOOL, {})).toBe(true);
    const { client } = harness({ "GET /datasets": { object: "dataset" } });
    const result = await callTool(DATASETS_LIST_TOOL, client, {});
    expect(parse(result).error.code).toBe("remote_contract_invalid");
  });
});

describe("no teacher for a fully labelled dataset", () => {
  const { teacher: _teacher, ...noTeacher } = createArgs({ data: FX.dataset_data });
  test("dataset create omits teacher on the wire", async () => {
    const { calls, client } = harness();
    expect((await callTool(TASK_CREATE_TOOL, client, noTeacher)).isError).toBeUndefined();
    expect(calls[0]?.body).toMatchObject({ data: FX.dataset_data });
    expect(calls[0]?.body).not.toHaveProperty("teacher");
  });

  test("the server's no-teacher refusals keep status, code and param; only exact teacher refusals are shown", async () => {
    const counted =
      "No teacher was named and 30 rows of this dataset have no label. Name a teacher to answer them, or send a fully labelled dataset.";
    const secret: string = FX.secret;
    const prefix = "Gridline refused the request (HTTP 400, invalid_request): ";
    const fixed = `${prefix}${TASK_REFUSAL_MESSAGES.invalid_request}`;
    const { teacher: _file, ...fileNoTeacher } = createArgs();
    const cases: [Record<string, unknown>, string, string, string][] = [
      [noTeacher, counted, "teacher", `${prefix}${counted}`],
      [fileNoTeacher, "teacher is a model id.", "teacher", `${prefix}teacher is a model id.`],
      [
        fileNoTeacher,
        "teacher is required: send a model id. GET /v1/models lists the models for this account.",
        "teacher",
        `${prefix}teacher is required: send a model id. GET /v1/models lists the models for this account.`,
      ],
      [noTeacher, counted.replace("30", secret), "teacher", fixed],
      [noTeacher, `${counted}\n${secret}`, "teacher", fixed],
      [noTeacher, counted, "data", fixed],
    ];
    for (const [args, message, param, shown] of cases)
      for (const dry_run of [false, true]) {
        const error = { message, type: "invalid_request_error", param, code: "invalid_request" };
        const { calls, client } = harness({ "POST /tasks": { status: 400, body: { error } } });
        const result = await callTool(TASK_CREATE_TOOL, client, { ...args, dry_run });
        expect(parse(result).error).toMatchObject({
          status: 400,
          code: "invalid_request",
          param,
          message: dry_run ? shown : `${shown} This request started no billed version.`,
        });
        expect(JSON.stringify(result)).not.toContain(secret);
        expect([calls.length, Object.hasOwn((calls[0]?.body ?? {}) as object, "teacher")]).toEqual([
          1,
          false,
        ]);
      }
  });
});
