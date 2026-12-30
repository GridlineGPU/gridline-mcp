import { afterAll, describe, expect, spyOn, test } from "bun:test";
import {
  linkSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as files from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createClient, DEFAULT_BASE_URL, type FetchLike } from "./client.ts";
import { saveDownload } from "./download.ts";
import { COMPARE_TOOLS } from "./loop-tools.ts";
import { REMOTE_TOOLS } from "./remote-tools.ts";
import { TASK_CREATE_TOOL } from "./task-tools.ts";
import {
  callTool,
  needsConfirm,
  SPEND_GUARD_MESSAGE,
  studentSystemProblem,
  TOOLS,
  type ToolDef,
} from "./tools.ts";

const TOKEN = "glk_test_tools_0123456789";
const dir = mkdtempSync(join(tmpdir(), "gridline-mcp-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Call = { method: string; url: string; body: unknown; form: FormData | null };

function api(answer: (call: Call) => unknown = () => ({ ok: true })) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init = {}) => {
    const raw = init.body;
    const form = raw instanceof FormData ? raw : null;
    const body = typeof raw === "string" ? JSON.parse(raw) : null;
    const call = { method: init.method ?? "GET", url, body, form };
    calls.push(call);
    const value = answer(call);
    return value instanceof Uint8Array
      ? new Response(new Blob([value as Uint8Array<ArrayBuffer>]))
      : Response.json(value);
  };
  return { calls, client: createClient({ token: TOKEN, baseUrl: DEFAULT_BASE_URL, fetch }) };
}

const tool = (name: string): ToolDef => {
  const found = TOOLS.find((t) => t.name === name);
  if (found === undefined) throw new Error(`no tool ${name}`);
  return found;
};
const parse = (result: { content: ReadonlyArray<{ text: string }> }) =>
  JSON.parse(result.content[0]?.text ?? "null");
const FILE = `file-${"a".repeat(32)}`;
const JOB = `distjob-${"b".repeat(32)}`;
const path = (call: Call | undefined) => (call === undefined ? "" : new URL(call.url).pathname);

describe("tool limits and spend guidance", () => {
  test("the evaluation tool states its row and line limits", () => {
    for (const tools of [TOOLS, REMOTE_TOOLS]) {
      const run = tools.find((t) => t.name === "create_eval_run");
      expect(run?.description).toContain("up to 500 valid rows from the first 10,000 lines");
      expect(run?.description).toContain("The skipped counts exclude rows the scan never reached.");
    }
  });

  test("a distillation cap below the full price means fewer rows, in task_create's words", () => {
    const words =
      "If spend_cap_usd is below the full price, Gridline trains on fewer rows, or refuses the request when too few fit (spend_cap_exceeded). A dry run with a cap does the same, so leave the cap out to see the full price.";
    for (const { description } of [tool("create_distillation"), TASK_CREATE_TOOL])
      expect(description).toContain(words);
    expect(tool("create_distillation").inputSchema.spend_cap_usd).toHaveProperty(
      "description",
      "If this is below the full price, Gridline trains on fewer rows, or refuses the request when too few fit (spend_cap_exceeded).",
    );
  });

  test("the batch tool says a 72h batch waits for credit before it is refused", () => {
    expect(tool("create_batch").description).toContain(
      'A batch whose upper bound your credit cannot cover is refused before it runs. A "72h" batch first waits up to 48 hours for a top-up.',
    );
  });

  test("the comparison tool describes its actual default and ceiling", () => {
    const compare = COMPARE_TOOLS.find((t) => t.name === "compare_fine_tune");
    const limits = "Compare up to 100 rows by default. Set max_rows to compare up to 200.";
    expect(compare?.description).toContain(limits);
    expect(compare?.inputSchema.max_rows).toHaveProperty("description", limits);
  });

  test("the label is stored on the job and the price comes from a quote or pricing", () => {
    expect(tool("create_fine_tune").inputSchema.suffix).toHaveProperty(
      "description",
      "A short label saved on the job. Gridline leaves it out of the model name.",
    );
    expect(SPEND_GUARD_MESSAGE).not.toContain("list_models");
    expect(SPEND_GUARD_MESSAGE).toContain("https://gridlinegpu.com/pricing");
    expect(SPEND_GUARD_MESSAGE).toContain("dry_run");
  });
});

describe("local result files", () => {
  const download = tool("download_results");
  const bytes = new TextEncoder().encode("new\n");

  test("preserve an existing file unless overwrite is explicitly true", async () => {
    const { calls, client } = api(() => bytes);
    const out = join(dir, "existing.jsonl");
    const args = { file_id: FILE, output_path: out };
    writeFileSync(out, "previous");
    for (const input of [args, { ...args, overwrite: false }]) {
      const result = await callTool(download, client, input);
      expect(result.isError).toBe(true);
      expect(parse(result).error.message).toBe(
        "The output path already exists. Choose a new path or set overwrite to true to replace the file.",
      );
      expect(readFileSync(out, "utf8")).toBe("previous");
    }
    expect(calls).toHaveLength(0);
    const original = statSync(out, { bigint: true });
    const replaced = await callTool(download, client, { ...args, overwrite: true });
    expect(parse(replaced)).toEqual({ file_id: FILE, path: out, bytes: bytes.byteLength });
    expect(readFileSync(out, "utf8")).toBe("new\n");
    expect(statSync(out, { bigint: true }).ino).toBe(original.ino);
    if (process.platform !== "win32") expect(statSync(out).mode & 0o777).toBe(0o600);
  });

  test("concurrent overwrites cannot mix two results and a later download still works", async () => {
    const folder = mkdtempSync(join(dir, "busy-"));
    const out = join(folder, "result.jsonl");
    writeFileSync(out, "previous");
    const first = await saveDownload(out, true, async () => {
      let reads = 0;
      const second = saveDownload(out, true, async () => {
        reads++;
        return new Uint8Array(2048);
      });
      await expect(second).rejects.toMatchObject({
        status: 409,
        message: "Choose a different output path.",
      });
      expect(reads).toBe(0);
      expect(readFileSync(out, "utf8")).toBe("previous");
      return bytes;
    });
    expect(first).toBe(bytes.byteLength);
    expect(readFileSync(out, "utf8")).toBe("new\n");
    expect(await saveDownload(out, true, async () => new Uint8Array())).toBe(0);
    expect(readFileSync(out).byteLength).toBe(0);
  });

  test("a disk without hard links refuses the download before reading any bytes", async () => {
    const folder = mkdtempSync(join(dir, "no-links-"));
    const out = join(folder, "result.jsonl");
    const { calls, client } = api(() => bytes);
    const noLinks = spyOn(files, "link").mockRejectedValue(
      Object.assign(new Error("cannot link"), { code: "ENOTSUP" }),
    );
    try {
      const result = await callTool(download, client, { file_id: FILE, output_path: out });
      expect(parse(result).error.message).toBe("Choose a different output path.");
      expect(calls).toHaveLength(0);
      expect(readdirSync(folder)).toEqual([]);
    } finally {
      noLinks.mockRestore();
    }
  });

  test("overwrite leaves other links to the original file unchanged", async () => {
    const folder = mkdtempSync(join(dir, "alias-"));
    const out = join(folder, "result.jsonl");
    const other = join(folder, "other.jsonl");
    writeFileSync(other, "previous");
    linkSync(other, out);
    const { client, calls } = api(() => bytes);
    const result = await callTool(download, client, {
      file_id: FILE,
      output_path: out,
      overwrite: true,
    });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
    expect(readFileSync(other, "utf8")).toBe("previous");
    expect(readFileSync(out, "utf8")).toBe("previous");
  });

  test.skipIf(process.platform === "win32")(
    "overwrite leaves a file swapped in during the download untouched",
    async () => {
      const folder = mkdtempSync(join(dir, "moved-"));
      const out = join(folder, "result.jsonl");
      const moved = join(folder, "moved.jsonl");
      writeFileSync(out, "previous");
      const { client } = api(() => {
        renameSync(out, moved);
        writeFileSync(out, "other");
        return bytes;
      });
      const result = await callTool(download, client, {
        file_id: FILE,
        output_path: out,
        overwrite: true,
      });
      expect(result.isError).toBe(true);
      expect(readFileSync(out, "utf8")).toBe("other");
      expect(parse(result).error.message).toBe("Choose a different output path.");
      expect(readFileSync(moved, "utf8")).toBe("previous");
    },
  );

  test("the overwrite option accepts only booleans", () => {
    const schema = z.object(download.inputSchema);
    const args = { file_id: FILE, output_path: "result.jsonl" };
    expect(schema.parse(args).overwrite).toBeUndefined();
    for (const overwrite of [true, false]) {
      expect(schema.parse({ ...args, overwrite }).overwrite).toBe(overwrite);
    }
    for (const overwrite of ["true", 1, null]) {
      expect(schema.safeParse({ ...args, overwrite }).success).toBe(false);
    }
  });

  test("a failed download keeps the original even with overwrite enabled", async () => {
    const folder = mkdtempSync(join(dir, "failed-"));
    const out = join(folder, "result.jsonl");
    writeFileSync(out, "previous");
    const { client } = api(() => {
      throw new Error("connection lost");
    });
    const result = await callTool(download, client, {
      file_id: FILE,
      output_path: out,
      overwrite: true,
    });
    expect(result.isError).toBe(true);
    expect(readFileSync(out, "utf8")).toBe("previous");
    expect(readdirSync(folder)).toEqual(["result.jsonl"]);
    expect(await saveDownload(out, true, async () => bytes)).toBe(bytes.byteLength);
    expect(readFileSync(out, "utf8")).toBe("new\n");
  });

  test("keep a file that appeared while fetching the bytes", async () => {
    const folder = mkdtempSync(join(dir, "new-"));
    const out = join(folder, "result.jsonl");
    const { client } = api(() => {
      writeFileSync(out, "new owner");
      return bytes;
    });
    const result = await callTool(download, client, { file_id: FILE, output_path: out });
    expect(parse(result).error.status).toBe(409);
    expect(readFileSync(out, "utf8")).toBe("new owner");
    expect(readdirSync(folder)).toEqual(["result.jsonl"]);
  });

  test("two downloads to an absent path have one winner and leave no partial file", async () => {
    const folder = mkdtempSync(join(dir, "race-"));
    const out = join(folder, "result.jsonl");
    const results = await Promise.all(
      ["first", "second"].map((text) =>
        callTool(download, api(() => new TextEncoder().encode(text)).client, {
          file_id: FILE,
          output_path: out,
        }),
      ),
    );
    expect(results.filter((r) => r.isError)).toHaveLength(1);
    expect(readFileSync(out, "utf8")).toBe(results[0]?.isError ? "second" : "first");
    expect(readdirSync(folder)).toEqual(["result.jsonl"]);
  });

  test.skipIf(process.platform === "win32")(
    "overwrite refuses links, broken links and directories",
    async () => {
      const folder = mkdtempSync(join(dir, "paths-"));
      const target = join(folder, "target");
      const link = join(folder, "link");
      const broken = join(folder, "broken");
      writeFileSync(target, "previous");
      symlinkSync(target, link);
      symlinkSync(join(folder, "missing"), broken);
      const { calls, client } = api(() => bytes);
      for (const output_path of [folder, link, broken]) {
        const result = await callTool(download, client, {
          file_id: FILE,
          output_path,
          overwrite: true,
        });
        expect(parse(result).error.message).toBe(
          "Choose a different output path. Gridline can replace only a regular file.",
        );
      }
      expect(calls).toHaveLength(0);
      expect(readFileSync(target, "utf8")).toBe("previous");
      expect(readdirSync(folder).sort()).toEqual(["broken", "link", "target"]);
    },
  );

  test.skipIf(process.platform === "win32")(
    "recheck the output path after retrieving the bytes",
    async () => {
      const folder = mkdtempSync(join(dir, "during-"));
      const out = join(folder, "result");
      const target = join(folder, "target");
      writeFileSync(target, "previous");
      const { client } = api(() => {
        symlinkSync(target, out);
        return bytes;
      });
      const result = await callTool(download, client, {
        file_id: FILE,
        output_path: out,
        overwrite: true,
      });
      expect(result.isError).toBe(true);
      expect(lstatSync(out).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("previous");
      expect(readdirSync(folder).sort()).toEqual(["result", "target"]);
    },
  );
});

describe("tool catalogue", () => {
  test("unique names; every tool has a title, a description and a schema", () => {
    const names = TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual([
      "list_models",
      "upload_file",
      "create_fine_tune",
      "list_fine_tunes",
      "get_fine_tune",
      "list_fine_tune_events",
      "cancel_fine_tune",
      "create_batch",
      "get_batch",
      "cancel_batch",
      "download_results",
      "create_eval",
      "create_eval_run",
      "get_eval_run",
      "list_output_items",
      "create_distillation",
      "list_distillations",
      "get_distillation",
      "list_distillation_events",
      "cancel_distillation",
      "request_merged_weights",
      "get_merged_weights",
      "get_merged_file_url",
    ]);
    for (const t of TOOLS) {
      expect(t.title.length).toBeGreaterThan(0);
      expect(t.description.length).toBeGreaterThan(40);
      expect(typeof t.inputSchema).toBe("object");
    }
  });

  test("exactly the four spending tools carry the guard, and say what they cost", () => {
    const spending = TOOLS.filter((t) => t.spends).map((t) => t.name);
    expect(spending).toEqual([
      "create_fine_tune",
      "create_batch",
      "create_eval_run",
      "create_distillation",
    ]);
    for (const name of spending) {
      const t = tool(name);
      expect(t.description).toContain("Costs credit");
      expect(t.description).toContain("confirm_spend: true");
      expect(t.description).toContain("https://gridlinegpu.com/pricing");
      expect(Object.keys(t.inputSchema)).toContain("confirm_spend");
    }
    for (const t of TOOLS.filter((x) => !x.spends))
      expect(t.description).toMatch(/Free|free|no charge|runs cost credit/);
  });

  test("no price is typed into a description: costs point at the pricing page", () => {
    for (const t of TOOLS) expect(t.description).not.toMatch(/\$\s?\d/);
  });

  test("the package never writes to the console (stdout is the protocol)", () => {
    for (const file of ["client.ts", "tools.ts", "server.ts", "main.ts", "version.ts"]) {
      const text = readFileSync(new URL(file, import.meta.url), "utf8");
      expect(text).not.toMatch(/console\.(log|info|warn|error|debug)/);
    }
  });
});

describe("spend guard", () => {
  test("a spending call without confirm_spend: true sends nothing and explains why", async () => {
    for (const [name, args] of [
      ["create_fine_tune", { model: "qwen2.5-7b-instruct", training_file: "file-1" }],
      ["create_fine_tune", { model: "m", training_file: "f", confirm_spend: false }],
      ["create_batch", { input_file_id: "file-2" }],
      ["create_eval_run", { eval_id: "eval_1", data_source: { type: "jsonl" } }],
      ["create_distillation", { teacher: "t", student: "s", prompts_file: FILE }],
    ] as const) {
      const { calls, client } = api();
      const result = await callTool(tool(name), client, { ...args });
      expect(result.isError).toBe(true);
      expect(parse(result)).toEqual({
        error: { code: "confirm_spend_required", message: SPEND_GUARD_MESSAGE },
      });
      expect(calls).toHaveLength(0);
    }
  });

  test("dry_run eval runs and fine-tunes (GRI-710) are quotes: no confirmation needed", () => {
    for (const name of ["create_eval_run", "create_fine_tune", "create_distillation"]) {
      expect(needsConfirm(tool(name), { dry_run: true })).toBe(false);
      expect(needsConfirm(tool(name), { dry_run: false })).toBe(true);
      expect(needsConfirm(tool(name), {})).toBe(true);
    }
    expect(needsConfirm(tool("create_batch"), { dry_run: true })).toBe(true);
    expect(needsConfirm(tool("list_models"), {})).toBe(false);
    expect(Object.keys(tool("create_fine_tune").inputSchema)).toContain("dry_run");
    expect(tool("create_fine_tune").description).toContain("dry_run: true");
  });

  test("a fine-tune dry run is sent with dry_run and without confirm_spend", async () => {
    const quote = { object: "fine_tuning.job.quote", dry_run: true };
    const { calls, client } = api(() => quote);
    const result = await callTool(tool("create_fine_tune"), client, {
      model: "qwen3.5-9b",
      training_file: "file-1",
      dry_run: true,
    });
    expect(result.isError).toBeUndefined();
    expect(parse(result)).toEqual(quote);
    expect(calls).toHaveLength(1);
    expect(path(calls[0])).toBe("/openai/v1/fine_tuning/jobs");
    expect(calls[0]?.body).toEqual({ model: "qwen3.5-9b", training_file: "file-1", dry_run: true });
  });

  test("with confirm_spend: true the request is sent, without the guard flag", async () => {
    const { calls, client } = api(() => ({ id: "ftjob-1", object: "fine_tuning.job" }));
    const result = await callTool(tool("create_fine_tune"), client, {
      model: "qwen2.5-7b-instruct",
      training_file: "file-1",
      method: "qlora",
      hyperparameters: { n_epochs: 2 },
      confirm_spend: true,
    });
    expect(result.isError).toBeUndefined();
    expect(parse(result)).toEqual({ id: "ftjob-1", object: "fine_tuning.job" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("POST");
    expect(path(calls[0])).toBe("/openai/v1/fine_tuning/jobs");
    expect(calls[0]?.body).toEqual({
      model: "qwen2.5-7b-instruct",
      training_file: "file-1",
      method: "qlora",
      hyperparameters: { n_epochs: 2 },
    });
  });
});

describe("request shaping", () => {
  test("create_batch fills OpenAI's defaults and keeps what the caller set", async () => {
    const { calls, client } = api(() => ({ id: "batch_1" }));
    await callTool(tool("create_batch"), client, { input_file_id: "file-2", confirm_spend: true });
    expect(calls[0]?.body).toEqual({
      endpoint: "/v1/chat/completions",
      completion_window: "24h",
      input_file_id: "file-2",
    });
    await callTool(tool("create_batch"), client, {
      input_file_id: "file-3",
      endpoint: "/v1/embeddings",
      completion_window: "72h",
      confirm_spend: true,
    });
    expect(calls[1]?.body).toEqual({
      endpoint: "/v1/embeddings",
      completion_window: "72h",
      input_file_id: "file-3",
    });
  });

  test("create_eval_run posts to the eval's runs, dry_run passed through", async () => {
    const { calls, client } = api(() => ({ object: "eval.run.quote", id: "evalrun_1" }));
    await callTool(tool("create_eval_run"), client, {
      eval_id: "eval_1",
      data_source: { type: "completions", model: "ft:qwen" },
      dry_run: true,
    });
    expect(path(calls[0])).toBe("/openai/v1/evals/eval_1/runs");
    expect(calls[0]?.body).toEqual({
      data_source: { type: "completions", model: "ft:qwen" },
      dry_run: true,
    });
    const run = tool("create_eval_run");
    await run.run(
      client,
      z.object(run.inputSchema).parse({
        eval_id: "eval_1",
        data_source: { type: "jsonl" },
        max_charge_usd: "0.600000",
        confirm_spend: true,
      }),
    );
    expect(calls[1]?.body).toEqual({
      data_source: { type: "jsonl" },
      max_charge_usd: "0.600000",
    });
  });

  test("reads use GET with encoded ids and paging", async () => {
    const { calls, client } = api(() => ({ data: [] }));
    await callTool(tool("get_fine_tune"), client, { id: "ftjob-1" });
    await callTool(tool("list_fine_tune_events"), client, { id: "ftjob-1", limit: 10 });
    await callTool(tool("get_merged_weights"), client, { model: "ft:qwen2.5-7b:abc" });
    await callTool(tool("list_output_items"), client, { eval_id: "e", run_id: "r", after: "x" });
    expect(
      calls.map((c) => `${c.method} ${new URL(c.url).pathname}${new URL(c.url).search}`),
    ).toEqual([
      "GET /openai/v1/fine_tuning/jobs/ftjob-1",
      "GET /openai/v1/fine_tuning/jobs/ftjob-1/events?limit=10",
      "GET /openai/v1/gridline/adapters/ft%3Aqwen2.5-7b%3Aabc/merged",
      "GET /openai/v1/evals/e/runs/r/output_items?after=x",
    ]);
  });

  test("a dot-segment id is refused before any request", async () => {
    const { calls, client } = api();
    const result = await callTool(tool("get_batch"), client, { id: ".." });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("upload_file sends multipart with purpose and the file's bytes and name", async () => {
    const file = join(dir, "train.jsonl");
    writeFileSync(file, '{"messages":[]}\n');
    const { calls, client } = api(() => ({ id: "file-9", object: "file" }));
    const result = await callTool(tool("upload_file"), client, {
      path: file,
      purpose: "fine-tune",
    });
    expect(parse(result)).toEqual({ id: "file-9", object: "file" });
    expect(path(calls[0])).toBe("/openai/v1/files");
    const form = calls[0]?.form as FormData;
    expect(form.get("purpose")).toBe("fine-tune");
    const sent = form.get("file") as File;
    expect(sent.name).toBe("train.jsonl");
    expect(await sent.text()).toBe('{"messages":[]}\n');
  });

  test("a missing local file is a clear error, not a request", async () => {
    const { calls, client } = api();
    const result = await callTool(tool("upload_file"), client, {
      path: join(dir, "nope.jsonl"),
      purpose: "batch",
    });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("download_results finds the batch's output file and writes it locally", async () => {
    const bytes = new TextEncoder().encode('{"id":"r1"}\n');
    const { calls, client } = api((call) =>
      new URL(call.url).pathname.endsWith("/content")
        ? bytes
        : { id: "batch_1", status: "completed", output_file_id: "file-out" },
    );
    const out = join(dir, "out.jsonl");
    const result = await callTool(tool("download_results"), client, {
      batch_id: "batch_1",
      output_path: out,
    });
    expect(parse(result)).toEqual({ file_id: "file-out", path: out, bytes: bytes.byteLength });
    expect(readFileSync(out, "utf8")).toBe('{"id":"r1"}\n');
    expect(calls.map((c) => path(c))).toEqual([
      "/openai/v1/batches/batch_1",
      "/openai/v1/files/file-out/content",
    ]);
  });

  test("download_results before the batch has output says so", async () => {
    const { client } = api(() => ({ id: "batch_1", status: "in_progress", output_file_id: null }));
    const result = await callTool(tool("download_results"), client, {
      batch_id: "batch_1",
      output_path: join(dir, "x.jsonl"),
    });
    expect(result.isError).toBe(true);
    expect(parse(result).error.message).toBe(
      "The batch has no output_file_id yet (status: in_progress).",
    );
  });

  test("no result ever contains the key", async () => {
    const { client } = api((call) => ({ echoed_url: call.url }));
    for (const t of TOOLS.filter((x) => x.readOnly && x.name !== "get_merged_file_url")) {
      const args: Record<string, unknown> = { id: "a", eval_id: "e", run_id: "r", model: "m" };
      const result = await callTool(t, client, args);
      expect(result.content[0]?.text).not.toContain(TOKEN);
    }
  });

  test("merged file URLs return after one authenticated request without reading file bytes", async () => {
    const model = "ft:qwen:abc";
    const signed = "https://objects.example/download?signature=a%2Fb";
    async function download(path: string, response: Response) {
      const requests: string[] = [];
      const client = createClient({
        token: TOKEN,
        baseUrl: DEFAULT_BASE_URL,
        fetch: async (url, init) => {
          requests.push(url);
          expect(init?.redirect).toBe("manual");
          expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
          return response;
        },
      });
      const result = await callTool(tool("get_merged_file_url"), client, { model, path });
      const url = `${DEFAULT_BASE_URL}/gridline/adapters/ft%3Aqwen%3Aabc/merged/files/${path}`;
      expect(requests).toEqual([url]);
      expect(result.content[0]?.text).not.toContain(TOKEN);
      return { url, result: parse(result) };
    }
    const shard = await download("model.safetensors", Response.redirect(signed, 302));
    expect(shard.result).toEqual({ url: signed, requires_authorization: false });
    let cancelled = false;
    const body = new ReadableStream(
      {
        pull() {
          throw new Error("read file contents");
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const config = await download(
      "vllm.yaml",
      new Response(body, { headers: { "content-type": "application/yaml" } }),
    );
    expect(cancelled).toBe(true);
    expect(config.result).toEqual({ url: config.url, requires_authorization: true });
    const missing = await download(
      "model.safetensors",
      Response.json({ error: { code: "file_not_found" } }, { status: 404 }),
    );
    expect(missing.result.error.code).toBe("file_not_found");
    for (const response of [
      new Response(null, { status: 302 }),
      Response.redirect("http://objects.example/download", 302),
      new Response(null, { headers: { "content-type": "application/octet-stream" } }),
    ]) {
      expect((await download("model.safetensors", response)).result.error.status).toBe(502);
    }
  });
});

describe("distillation tools (GRI-705 follow-up)", () => {
  test("a dry run sends every job field, with student_system, and needs no confirm_spend", async () => {
    const quote = { object: "distillation.quote", max_total_usd: 1.5 };
    const { calls, client } = api(() => quote);
    const result = await callTool(tool("create_distillation"), client, {
      teacher: "qwen3.8-27b",
      student: "qwen3.5-9b",
      prompts_file: FILE,
      student_system: "",
      n_epochs: 2,
      method: "lora",
      lora_rank: 16,
      max_tokens: 512,
      temperature: 0.2,
      validation_split: 0.2,
      run_student_batch: false,
      keep_truncated: true,
      spend_cap_usd: 5,
      metadata: { run: "x" },
      dry_run: true,
    });
    expect(result.isError).toBeUndefined();
    expect(parse(result)).toEqual({ ...quote, prompts_file: FILE });
    expect(calls).toHaveLength(1);
    expect(path(calls[0])).toBe("/openai/v1/distillation/jobs");
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.body).toEqual({
      teacher: "qwen3.8-27b",
      student: "qwen3.5-9b",
      prompts_file: FILE,
      student_system: "",
      n_epochs: 2,
      method: "lora",
      lora_rank: 16,
      max_tokens: 512,
      temperature: 0.2,
      validation_split: 0.2,
      run_student_batch: false,
      keep_truncated: true,
      spend_cap_usd: 5,
      metadata: { run: "x" },
      dry_run: true,
    });
  });

  test("student_system: null, empty and text pass through; unset is not sent", async () => {
    for (const [given, sent] of [
      [null, { student_system: null }],
      ["", { student_system: "" }],
      ["Answer in JSON.", { student_system: "Answer in JSON." }],
      ["\u{1F600}", { student_system: "\u{1F600}" }],
      [undefined, {}],
    ] as const) {
      const { calls, client } = api();
      await callTool(tool("create_distillation"), client, {
        teacher: "t",
        student: "s",
        prompts_file: FILE,
        student_system: given,
        confirm_spend: true,
      });
      expect(calls[0]?.body).toEqual({ teacher: "t", student: "s", prompts_file: FILE, ...sent });
    }
  });

  test("a bad student_system is refused with the core message, before any request", async () => {
    const huge = "x".repeat(2_049);
    for (const [value, message] of [
      ["   \t", 'student_system is "" (no system message) or text that is not blank.'],
      ["a\u0000b", "student_system is text without NUL characters or unpaired surrogates."],
      ["a\ud800", "student_system is text without NUL characters or unpaired surrogates."],
      ["\udc00b", "student_system is text without NUL characters or unpaired surrogates."],
      [huge, "student_system is at most 2,048 bytes (a newline counts 2)."],
      [7, 'student_system is text: the student\'s system message, or "" for none.'],
    ] as const) {
      const { calls, client } = api();
      const result = await callTool(tool("create_distillation"), client, {
        teacher: "t",
        student: "s",
        prompts_file: FILE,
        student_system: value,
        dry_run: true,
      });
      expect(result.isError).toBe(true);
      expect(parse(result).error.message).toBe(message);
      expect(parse(result).error.param).toBe("student_system");
      expect(calls).toHaveLength(0);
    }
    expect(studentSystemProblem("x".repeat(2_048))).toBeNull();
    expect(studentSystemProblem(`${"x".repeat(2_047)}\n`)).not.toBeNull();
    expect(studentSystemProblem("é".repeat(1_024))).toBeNull();
    expect(studentSystemProblem("é".repeat(1_025))).not.toBeNull();
  });

  test("prompts and prompts_file: exactly one", async () => {
    for (const extra of [{}, { prompts: "a.jsonl", prompts_file: FILE }]) {
      const { calls, client } = api();
      const result = await callTool(tool("create_distillation"), client, {
        teacher: "t",
        student: "s",
        dry_run: true,
        ...extra,
      });
      expect(result.isError).toBe(true);
      expect(calls).toHaveLength(0);
    }
  });

  test("a local prompts file is uploaded as purpose batch, then its id is used and returned", async () => {
    const file = join(dir, "prompts.jsonl");
    writeFileSync(file, '{"messages":[{"role":"user","content":"hi"}]}\n');
    const { calls, client } = api((call) =>
      path(call).endsWith("/files") ? { id: FILE } : { object: "distillation.quote" },
    );
    const result = await callTool(tool("create_distillation"), client, {
      teacher: "t",
      student: "s",
      prompts: file,
      student_system: "Be brief.",
      dry_run: true,
    });
    expect(parse(result)).toEqual({ object: "distillation.quote", prompts_file: FILE });
    expect(calls.map(path)).toEqual(["/openai/v1/files", "/openai/v1/distillation/jobs"]);
    expect(calls[0]?.form?.get("purpose")).toBe("batch");
    expect(calls[1]?.body).toEqual({
      teacher: "t",
      student: "s",
      prompts_file: FILE,
      student_system: "Be brief.",
      dry_run: true,
    });
  });

  test("a missing or empty prompts file is refused before any request", async () => {
    const empty = join(dir, "empty.jsonl");
    writeFileSync(empty, "");
    for (const prompts of [join(dir, "missing.jsonl"), empty, dir]) {
      const { calls, client } = api();
      const result = await callTool(tool("create_distillation"), client, {
        teacher: "t",
        student: "s",
        prompts,
        dry_run: true,
      });
      expect(result.isError).toBe(true);
      expect(calls).toHaveLength(0);
    }
  });

  test("get, list, events and cancel use the job routes; ids are checked", async () => {
    const { calls, client } = api();
    await callTool(tool("get_distillation"), client, { id: JOB });
    await callTool(tool("list_distillations"), client, { limit: 5, after: JOB });
    await callTool(tool("list_distillation_events"), client, { id: JOB, limit: 3 });
    await callTool(tool("cancel_distillation"), client, { id: JOB });
    expect(calls.map((c) => [c.method, path(c)])).toEqual([
      ["GET", `/openai/v1/distillation/jobs/${JOB}`],
      ["GET", "/openai/v1/distillation/jobs"],
      ["GET", `/openai/v1/distillation/jobs/${JOB}/events`],
      ["POST", `/openai/v1/distillation/jobs/${JOB}/cancel`],
    ]);
    expect(new URL(calls[1]?.url ?? "").searchParams.get("limit")).toBe("5");
    for (const name of ["get_distillation", "cancel_distillation", "list_distillation_events"])
      expect(tool(name).readOnly).toBe(name !== "cancel_distillation");
    expect(tool("create_distillation").spends).toBe(true);
    expect(tool("create_distillation").description).toContain("student_system");
    expect(tool("create_distillation").description).toContain("dry_run: true");
    const schema = z.object(tool("get_distillation").inputSchema);
    expect(schema.safeParse({ id: "../x" }).success).toBe(false);
    expect(schema.safeParse({ id: JOB }).success).toBe(true);
  });
});

test("compare_fine_tune forwards a held-out file for the quote and the run", async () => {
  const { calls, client } = api(() => ({ id: "ftcmp_1" }));
  const [compare] = COMPARE_TOOLS;
  const args = z.object(compare?.inputSchema ?? {});
  for (const given of [{ dry_run: true }, { confirm_spend: true, max_charge_usd: "0.600000" }])
    await compare?.run(client, args.parse({ id: "ftjob-1", file: "file-exam", ...given }));
  expect(calls.map((call) => call.body)).toEqual([
    { confirm: false, file: "file-exam" },
    { confirm: true, file: "file-exam", max_charge_usd: "0.600000" },
  ]);
});

test("compare_fine_tune cannot bill a dry run that also carries confirm", async () => {
  const { calls, client } = api();
  const [compare] = COMPARE_TOOLS;
  if (!compare) throw new Error("no compare tool");
  await callTool(compare, client, { id: "ftjob-1", dry_run: true, confirm: true, pilot: {} });
  expect(calls.map((call) => call.body)).toEqual([{ confirm: false }]);
});
