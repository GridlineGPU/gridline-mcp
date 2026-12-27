import { lstat, readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { z } from "zod";
import { strictInput } from "./arguments.ts";
import { GridlineApiError, type GridlineClient, seg } from "./client.ts";
import { saveDownload } from "./download.ts";
import { idempotencyKey, paidStart } from "./paid-start.ts";

export type ToolResult = Readonly<{
  content: ReadonlyArray<{ type: "text"; text: string }>;
  isError?: boolean;
}>;

export type ToolDef = Readonly<{
  name: string;
  title: string;
  description: string;
  spends: boolean;
  readOnly: boolean;
  destructive?: boolean;
  inputSchema: z.ZodRawShape;
  run: (client: GridlineClient, args: Record<string, unknown>) => Promise<unknown>;
}>;

export const PRICING_URL = "https://gridlinegpu.com/pricing";

const COST_FINE_TUNE = `Costs credit: a fine-tune is charged per 1M trained tokens (training tokens × epochs) at the base model's published fine-tuning price, with the per-job minimum (${PRICING_URL}). When the job starts, its maximum possible cost is held from your credit and the unused part is returned when it ends; a job your credit cannot cover does not start (insufficient_quota). The created job object carries Gridline's quote (an upper bound). Jobs stopped by a platform fault or the time limit are not charged.`;
const COST_BATCH = `Costs credit: a batch is charged per 1M input and output tokens at the model's published batch price, and at least the model's per-batch minimum (${PRICING_URL}). A batch whose upper bound your credit cannot cover is refused before it runs. A "72h" batch first waits up to 48 hours for a top-up.`;
const COST_EVAL_RUN = `Costs credit unless dry_run is true: an eval run is billed as ordinary batches at published batch prices, each at least its model's per-batch minimum (${PRICING_URL}). A run that only uses string_check and text_similarity on a file's own answers creates no batch and costs nothing. Send dry_run: true first to get the quote.`;
const COST_DISTILLATION = `Costs credit unless dry_run is true: a distillation job runs three stages, each billed as the ordinary batch or fine-tune it is: the teacher's batch over your prompts (batch price, per-batch minimum), the student fine-tune (per trained token, per-job minimum) and, unless run_student_batch is false, a student batch over the held-out prompts (${PRICING_URL}). Send dry_run: true first: it returns the quote (object distillation.quote, with max_total_usd, the sum of each stage's maximum, and each stage's bound) and creates nothing. If spend_cap_usd is below the full price, Gridline trains on fewer rows, or refuses the request when too few fit (spend_cap_exceeded). A dry run with a cap does the same, so leave the cap out to see the full price.`;
const FREE = "Free: no charge.";

export const STUDENT_SYSTEM_BYTES = 2_048;
export const PROMPTS_FILE_BYTES = 64 * 1_048_576;
const DISTILLATION_JOB_ID = /^distjob-[0-9a-f]{32}$/;
const PY_SPACE = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001,
  0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f,
  0x205f, 0x3000,
]);

export function studentSystemProblem(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string")
    return 'student_system is text: the student\'s system message, or "" for none.';
  if (/[\u0000\p{Surrogate}]/u.test(value))
    return "student_system is text without NUL characters or unpaired surrogates.";
  let start = 0;
  while (start < value.length && PY_SPACE.has(value.charCodeAt(start))) start += 1;
  if (start === value.length)
    return 'student_system is "" (no system message) or text that is not blank.';
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength - 2 > STUDENT_SYSTEM_BYTES)
    return `student_system is at most ${STUDENT_SYSTEM_BYTES.toLocaleString("en-US")} bytes (a newline counts 2).`;
  return null;
}

async function uploadPrompts(client: GridlineClient, rawPath: string): Promise<string> {
  const path = resolve(rawPath);
  const info = await lstat(path).catch(() => null);
  if (info === null || info.isSymbolicLink() || !info.isFile())
    throw new GridlineApiError("The prompts file must be a readable regular file.", 400, {
      param: "prompts",
    });
  if (info.size < 2 || info.size > PROMPTS_FILE_BYTES)
    throw new GridlineApiError(
      `The prompts file is empty or over ${PROMPTS_FILE_BYTES} bytes.`,
      400,
      { param: "prompts" },
    );
  const form = new FormData();
  form.set("purpose", "batch");
  form.set("file", new Blob([await readFile(path)], { type: "application/jsonl" }), basename(path));
  const file = (await client.postForm("/files", form)) as Record<string, unknown>;
  if (typeof file.id !== "string" || file.id === "")
    throw new GridlineApiError("The upload answered without a file id.", 502, { param: "prompts" });
  return file.id;
}

export const SPEND_GUARD_MESSAGE = `This call can spend credit. If the tool supports dry_run, set it to true first for a quote. Otherwise, check the price at ${PRICING_URL}. To accept the cost, call again with confirm_spend: true.`;

const id = (what: string) => z.string().min(1).max(200).describe(what);
const stringMetadata = z
  .record(z.string(), z.unknown())
  .refine(
    (value) => Object.values(value).every((item) => typeof item === "string"),
    "Metadata values must be strings.",
  )
  .meta({ additionalProperties: { type: "string" } });
const distillationJobId = z
  .string()
  .regex(DISTILLATION_JOB_ID)
  .describe("Distillation job id (distjob-...).");
const pageArgs = {
  after: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("Cursor: the last id of the previous page."),
  limit: z.number().int().min(1).max(100).optional().describe("Page size, 1 to 100."),
};
const confirmSpend = z
  .boolean()
  .optional()
  .describe(
    "Must be true for this call to run: you have read the quote or price and accept the charge.",
  );

const LOCAL_ARGS = ["confirm_spend", "idempotency_key"];
function body(
  args: Record<string, unknown>,
  omit: readonly string[] = [],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args))
    if (value !== undefined && !LOCAL_ARGS.includes(key) && !omit.includes(key)) out[key] = value;
  return out;
}

const str = (value: unknown): string => String(value);

const LIST_TOOL_LIST: ToolDef[] = [
  {
    name: "list_batches",
    title: "List batches",
    description: `List your batches, newest first. ${FREE}`,
    spends: false,
    readOnly: true,
    inputSchema: { ...pageArgs },
    run: (client, args) =>
      client.get("/batches", {
        after: args.after as string | undefined,
        limit: args.limit as number | undefined,
      }),
  },
  {
    name: "list_eval_runs",
    title: "List an eval's runs",
    description: `List an eval's runs, newest first. ${FREE}`,
    spends: false,
    readOnly: true,
    inputSchema: { eval_id: id("Eval id (eval_...)."), ...pageArgs },
    run: (client, args) =>
      client.get(`/evals/${seg(str(args.eval_id))}/runs`, {
        order: "desc",
        after: args.after as string | undefined,
        limit: args.limit as number | undefined,
      }),
  },
];

export const LIST_TOOLS: readonly ToolDef[] = Object.freeze(LIST_TOOL_LIST);

const TOOL_LIST: ToolDef[] = [
  {
    name: "list_models",
    title: "List models",
    description: `List the base models you can batch or fine-tune on, and your own ft: models. ${FREE}`,
    spends: false,
    readOnly: true,
    inputSchema: {},
    run: (client) => client.get("/models"),
  },
  {
    name: "upload_file",
    title: "Upload a file",
    description: `Upload a local JSONL file to the Files API. purpose "fine-tune" for training/validation data (OpenAI chat format; DPO preference rows for DPO), "batch" for a batch input file (one request per line). At most 200 MB. Returns the file object; use its id in create_fine_tune, create_batch or an eval run. ${FREE} Stored files count toward your storage limits.`,
    spends: false,
    readOnly: false,
    inputSchema: {
      path: z.string().min(1).describe("Local path of the JSONL file to upload."),
      purpose: z.enum(["fine-tune", "batch"]).describe('"fine-tune" or "batch".'),
    },
    run: async (client, args) => {
      const path = resolve(str(args.path));
      const bytes = await readFile(path);
      const form = new FormData();
      form.set("purpose", str(args.purpose));
      form.set("file", new Blob([bytes], { type: "application/jsonl" }), basename(path));
      return client.postForm("/files", form);
    },
  },
  {
    name: "create_fine_tune",
    title: "Create a fine-tuning job",
    description: `Start a fine-tuning job (OpenAI's /fine_tuning/jobs shape) that trains a LoRA or QLoRA adapter on an open base model and names the result with an ft: id, or quote it with dry_run: true. method: "lora" or "qlora" as a string, or OpenAI's {"type": "supervised", "supervised": {"adapter": "lora", "hyperparameters": {...}}} or {"type": "dpo", "dpo": {"hyperparameters": {"beta": ...}}}. Hyperparameters (n_epochs, batch_size, learning_rate_multiplier, lora_rank, lora_alpha, max_seq_length) go in hyperparameters or inside method, once. ${COST_FINE_TUNE} Creating a job starts it, so send dry_run: true first: it runs the same checks and returns the same quote (object fine_tuning.job.quote, with quote.per_token.max_charge_usd and credit_check) and creates nothing. Requires confirm_spend: true unless dry_run is true.`,
    spends: true,
    readOnly: false,
    inputSchema: {
      model: z.string().min(1).describe("Base model id, e.g. qwen3.5-9b (see list_models)."),
      training_file: id("File id of the training data (purpose fine-tune)."),
      validation_file: id("Optional validation file id.").optional(),
      max_charge_usd: z.string().min(1).optional(),
      integrations: z.array(z.unknown()).max(0).nullable().optional(),
      method: z
        .union([z.enum(["lora", "qlora"]), z.record(z.string(), z.unknown())])
        .optional()
        .describe('"lora", "qlora", or an OpenAI method object (supervised or dpo).'),
      hyperparameters: z.record(z.string(), z.unknown()).optional().describe("Training settings."),
      suffix: z
        .string()
        .max(64)
        .optional()
        .describe("A short label saved on the job. Gridline leaves it out of the model name."),
      seed: z.number().int().optional(),
      metadata: stringMetadata.optional(),
      dry_run: z
        .boolean()
        .optional()
        .describe(
          "true: return the quote and the credit check only; nothing is created or charged.",
        ),
      confirm_spend: confirmSpend,
      idempotency_key: idempotencyKey,
    },
    run: (client, args) =>
      paidStart(client, args, {
        path: "/fine_tuning/jobs",
        body: body(args),
        what: "fine-tuning job",
        check: "list_fine_tunes",
      }),
  },
  {
    name: "list_fine_tunes",
    title: "List fine-tuning jobs",
    description: `List your fine-tuning jobs, newest first. ${FREE}`,
    spends: false,
    readOnly: true,
    inputSchema: { ...pageArgs },
    run: (client, args) =>
      client.get("/fine_tuning/jobs", {
        after: args.after as string | undefined,
        limit: args.limit as number | undefined,
      }),
  },
  {
    name: "get_fine_tune",
    title: "Get a fine-tuning job",
    description: `A fine-tuning job's status, its quote and, once it succeeds, its ft: model. ${FREE}`,
    spends: false,
    readOnly: true,
    inputSchema: { id: id("Fine-tuning job id (ftjob-...).") },
    run: (client, args) => client.get(`/fine_tuning/jobs/${seg(str(args.id))}`),
  },
  {
    name: "list_fine_tune_events",
    title: "Fine-tuning job events",
    description: `A fine-tuning job's events: progress, training and validation loss, warnings and errors. ${FREE}`,
    spends: false,
    readOnly: true,
    inputSchema: { id: id("Fine-tuning job id."), ...pageArgs },
    run: (client, args) =>
      client.get(`/fine_tuning/jobs/${seg(str(args.id))}/events`, {
        after: args.after as string | undefined,
        limit: args.limit as number | undefined,
      }),
  },
  {
    name: "cancel_fine_tune",
    title: "Cancel a fine-tuning job",
    description: `Cancel a fine-tuning job. It stops the job; read the job afterwards (get_fine_tune) for its final state and charge. ${FREE}`,
    spends: false,
    readOnly: false,
    inputSchema: { id: id("Fine-tuning job id.") },
    run: (client, args) => client.post(`/fine_tuning/jobs/${seg(str(args.id))}/cancel`),
  },
  {
    name: "create_batch",
    title: "Create a batch",
    description: `Run a batch (OpenAI's /batches shape) over an uploaded batch file on a base model or your ft: model. endpoint: "/v1/chat/completions" (default) or "/v1/embeddings". completion_window: "24h" (default) or Gridline's looser "72h". ${COST_BATCH} Requires confirm_spend: true.`,
    spends: true,
    readOnly: false,
    inputSchema: {
      input_file_id: id("File id of the batch input (purpose batch)."),
      endpoint: z
        .enum(["/v1/chat/completions", "/v1/embeddings"])
        .optional()
        .describe('Default "/v1/chat/completions".'),
      completion_window: z.enum(["24h", "72h"]).optional().describe('Default "24h".'),
      metadata: stringMetadata.optional(),
      confirm_spend: confirmSpend,
      idempotency_key: idempotencyKey,
    },
    run: (client, args) =>
      paidStart(client, args, {
        path: "/batches",
        body: {
          endpoint: "/v1/chat/completions",
          completion_window: "24h",
          ...body(args),
        },
        what: "batch",
        check: "list_batches",
      }),
  },
  {
    name: "get_batch",
    title: "Get a batch",
    description: `A batch's status, request counts, cost and its output/error file ids. ${FREE}`,
    spends: false,
    readOnly: true,
    inputSchema: { id: id("Batch id (batch_...).") },
    run: (client, args) => client.get(`/batches/${seg(str(args.id))}`),
  },
  {
    name: "cancel_batch",
    title: "Cancel a batch",
    description: `Cancel a batch. A cancelled batch still delivers, and charges for, the requests that completed; the rest are not run. ${FREE}`,
    spends: false,
    readOnly: false,
    inputSchema: { id: id("Batch id.") },
    run: (client, args) => client.post(`/batches/${seg(str(args.id))}/cancel`),
  },
  {
    name: "download_results",
    title: "Download batch results",
    description: `Save a batch's output (or error) file to a local path. Give batch_id (which: "output" or "error") or a file_id. By default, the download stops if the path already exists. Set overwrite to true to replace a regular file. ${FREE}`,
    spends: false,
    readOnly: false,
    destructive: true,
    inputSchema: {
      batch_id: id("Batch id.").optional(),
      file_id: id("A file id to download instead of a batch's.").optional(),
      which: z.enum(["output", "error"]).optional().describe('Default "output".'),
      output_path: z.string().min(1).describe("Local path to write the JSONL to."),
      overwrite: z
        .boolean()
        .optional()
        .describe("Replace an existing regular file. Defaults to false."),
    },
    run: async (client, args) => {
      let fileId = args.file_id === undefined ? null : str(args.file_id);
      if (fileId === null) {
        if (args.batch_id === undefined)
          throw new GridlineApiError("Give batch_id or file_id.", 400, { param: "batch_id" });
        const batch = (await client.get(`/batches/${seg(str(args.batch_id))}`)) as Record<
          string,
          unknown
        >;
        const key = args.which === "error" ? "error_file_id" : "output_file_id";
        const value = batch[key];
        if (typeof value !== "string" || value === "")
          throw new GridlineApiError(
            `The batch has no ${key} yet (status: ${String(batch.status)}).`,
            409,
            { param: "batch_id" },
          );
        fileId = value;
      }
      const path = resolve(str(args.output_path));
      const url = `/files/${seg(fileId)}/content`;
      const bytes = await saveDownload(path, args.overwrite === true, () => client.getBytes(url));
      return { file_id: fileId, path, bytes };
    },
  },
  {
    name: "create_eval",
    title: "Create an eval",
    description: `Define an eval (OpenAI's Evals API): data_source_config (the item schema) and testing_criteria (graders: string_check, text_similarity, score_model). Defining it is free; runs cost credit (see create_eval_run).`,
    spends: false,
    readOnly: false,
    inputSchema: {
      name: z.string().min(1).max(200).optional(),
      data_source_config: z.record(z.string(), z.unknown()).describe("OpenAI data_source_config."),
      testing_criteria: z
        .array(z.record(z.string(), z.unknown()))
        .min(1)
        .describe("Graders, OpenAI's shape."),
      metadata: stringMetadata.optional(),
    },
    run: (client, args) => client.post("/evals", body(args)),
  },
  {
    name: "create_eval_run",
    title: "Run an eval",
    description: `Run an eval over a data source: a file of items, or completions sampled from a model (a base model or your ft: model, to compare them). A run uses up to 500 valid rows from the first 10,000 lines. Scanning can stop sooner at the input size limit. The skipped counts exclude rows the scan never reached. ${COST_EVAL_RUN} Requires confirm_spend: true unless dry_run is true.`,
    spends: true,
    readOnly: false,
    inputSchema: {
      eval_id: id("Eval id (eval_...)."),
      name: z.string().min(1).max(200).optional(),
      data_source: z.record(z.string(), z.unknown()).describe("OpenAI eval run data_source."),
      dry_run: z.boolean().optional().describe("true: return the quote only; nothing runs."),
      max_charge_usd: z
        .string()
        .min(1)
        .optional()
        .describe("The highest charge you accept, from the quote."),
      metadata: stringMetadata.optional(),
      confirm_spend: confirmSpend,
      idempotency_key: idempotencyKey,
    },
    run: (client, args) =>
      paidStart(client, args, {
        path: `/evals/${seg(str(args.eval_id))}/runs`,
        body: body(args, ["eval_id"]),
        what: "eval run",
        check: "list_eval_runs for this eval",
      }),
  },
  {
    name: "get_eval_run",
    title: "Get an eval run",
    description: `An eval run's status, per-grader results, cost and its results file. ${FREE}`,
    spends: false,
    readOnly: true,
    inputSchema: { eval_id: id("Eval id."), run_id: id("Run id (evalrun_...).") },
    run: (client, args) =>
      client.get(`/evals/${seg(str(args.eval_id))}/runs/${seg(str(args.run_id))}`),
  },
  {
    name: "list_output_items",
    title: "Eval run output items",
    description: `An eval run's graded items: each sample and every grader's result. ${FREE}`,
    spends: false,
    readOnly: true,
    inputSchema: { eval_id: id("Eval id."), run_id: id("Run id."), ...pageArgs },
    run: (client, args) =>
      client.get(`/evals/${seg(str(args.eval_id))}/runs/${seg(str(args.run_id))}/output_items`, {
        after: args.after as string | undefined,
        limit: args.limit as number | undefined,
      }),
  },
  {
    name: "create_distillation",
    title: "Create a distillation job",
    description: `Run one-call distillation (Gridline's /distillation/jobs): the teacher model answers your prompts in a batch, the answers become a fine-tuning file with held-out rows, the student base is fine-tuned on it, and (unless run_student_batch is false) the new ft: model answers the held-out prompts so you can compare it with the teacher. Give your prompts as prompts_file (a file id from upload_file, purpose "batch") or prompts (a local JSONL path this tool uploads first), not both; one prompt a line: {"messages": [...]} ending with the user's turn, or an OpenAI batch request line. Prompt baking: student_system trains the student on a shorter prompt than the teacher saw, so each request it serves later carries fewer input tokens. Omit it (or null) to keep the full prompt, "" to train with no system message, or text (at most ${STUDENT_SYSTEM_BYTES.toLocaleString("en-US")} bytes, not blank) as the student's short system line; the held-out student batch asks the same shorter prompt and the quote counts it. Unset options take the server's defaults. ${COST_DISTILLATION} Requires confirm_spend: true unless dry_run is true. Then poll get_distillation.`,
    spends: true,
    readOnly: false,
    inputSchema: {
      teacher: z
        .string()
        .min(1)
        .max(128)
        .describe("Teacher model id: any chat model list_models shows for you."),
      student: z.string().min(1).max(128).describe("Student base model id (a fine-tune base)."),
      prompts_file: id("File id of the prompts (purpose batch, from upload_file).").optional(),
      prompts: z
        .string()
        .min(1)
        .optional()
        .describe("Local path of a prompts JSONL to upload instead of prompts_file."),
      student_system: z
        .string()
        .nullable()
        .optional()
        .describe(
          'Prompt baking. Omit or null: the student trains on the prompt as the teacher saw it. "": no system message. Text: this short system message instead of yours.',
        ),
      n_epochs: z
        .number()
        .int()
        .optional()
        .describe("Fine-tuning epochs (default: the student's)."),
      method: z.enum(["lora", "qlora"]).optional().describe('"lora" or "qlora".'),
      lora_rank: z.number().int().optional().describe("LoRA rank."),
      max_tokens: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("Teacher answer limit (default 1,024 or the teacher's own limit)."),
      temperature: z
        .number()
        .min(0)
        .max(2)
        .optional()
        .describe("Teacher and student batch temperature, 0 to 2; 0 when left out."),
      validation_split: z
        .number()
        .min(0)
        .lt(1)
        .optional()
        .describe("Share of prompts held out, 0 up to 1 (default 0.1)."),
      run_student_batch: z
        .boolean()
        .optional()
        .describe("Run the ft: model on the held-out prompts (default true)."),
      keep_truncated: z
        .boolean()
        .optional()
        .describe(
          "Keep teacher answers cut at max_tokens in the training file (default false: they are left out, still billed).",
        ),
      capacity_wait_hours: z
        .number()
        .int()
        .min(1)
        .max(72)
        .nullable()
        .optional()
        .describe(
          "How many hours to wait for a GPU after a fine-tune cannot get one. This setting currently affects only Gridline test accounts.",
        ),
      spend_cap_usd: z
        .number()
        .positive()
        .max(10_000)
        .optional()
        .describe(
          "If this is below the full price, Gridline trains on fewer rows, or refuses the request when too few fit (spend_cap_exceeded).",
        ),
      metadata: stringMetadata.optional(),
      dry_run: z
        .boolean()
        .optional()
        .describe(
          "true: return the quote only; no job is created and nothing is charged (a local prompts file is still uploaded, free).",
        ),
      confirm_spend: confirmSpend,
      idempotency_key: idempotencyKey,
    },
    run: async (client, args) => {
      const problem = studentSystemProblem(args.student_system);
      if (problem !== null) throw new GridlineApiError(problem, 400, { param: "student_system" });
      if ((args.prompts === undefined) === (args.prompts_file === undefined))
        throw new GridlineApiError(
          "Give prompts (a local file) or prompts_file (a file id), not both.",
          400,
          { param: "prompts_file" },
        );
      const fileId =
        args.prompts === undefined
          ? str(args.prompts_file)
          : await uploadPrompts(client, str(args.prompts));
      const answer = await paidStart(client, args, {
        path: "/distillation/jobs",
        body: body({ ...args, prompts_file: fileId }, ["prompts"]),
        what: "distillation job",
        check: "list_distillations",
        ...(args.prompts === undefined
          ? {}
          : {
              note: `(your prompts were uploaded as ${fileId}; to repeat this exact request, send that id as prompts_file instead of prompts, with the same key)`,
            }),
      });
      if (
        args.dry_run === true &&
        typeof answer === "object" &&
        answer !== null &&
        (answer as Record<string, unknown>).object === "distillation.quote" &&
        (answer as Record<string, unknown>).prompts_file === undefined
      )
        return { ...answer, prompts_file: fileId };
      return answer;
    },
  },
  {
    name: "list_distillations",
    title: "List distillation jobs",
    description: `List your distillation jobs, newest first. ${FREE}`,
    spends: false,
    readOnly: true,
    inputSchema: { ...pageArgs },
    run: (client, args) =>
      client.get("/distillation/jobs", {
        after: args.after as string | undefined,
        limit: args.limit as number | undefined,
      }),
  },
  {
    name: "get_distillation",
    title: "Get a distillation job",
    description: `A distillation job's status and stage, its stages' batch and fine-tune ids, costs, and the ft: model once it succeeds. ${FREE}`,
    spends: false,
    readOnly: true,
    inputSchema: { id: distillationJobId },
    run: (client, args) => client.get(`/distillation/jobs/${seg(str(args.id))}`),
  },
  {
    name: "list_distillation_events",
    title: "Distillation job events",
    description: `A distillation job's stage events (transitions, newest first). ${FREE}`,
    spends: false,
    readOnly: true,
    inputSchema: { id: distillationJobId, ...pageArgs },
    run: (client, args) =>
      client.get(`/distillation/jobs/${seg(str(args.id))}/events`, {
        after: args.after as string | undefined,
        limit: args.limit as number | undefined,
      }),
  },
  {
    name: "cancel_distillation",
    title: "Cancel a distillation job",
    description: `Cancel a distillation job; its current stage (a batch or fine-tune) is cancelled too. Stages already billed stay billed: read the job afterwards (get_distillation) for its final state and costs. ${FREE}`,
    spends: false,
    readOnly: false,
    inputSchema: { id: distillationJobId },
    run: (client, args) => client.post(`/distillation/jobs/${seg(str(args.id))}/cancel`),
  },
  {
    name: "request_merged_weights",
    title: "Export merged weights",
    description:
      "Ask for an ft: model merged into its base as full safetensors. Free: the merge and download are at no charge; the export is kept 7 days. Poll get_merged_weights until it succeeds.",
    spends: false,
    readOnly: false,
    inputSchema: { model: id("Your ft: model id.") },
    run: (client, args) => client.post(`/gridline/adapters/${seg(str(args.model))}/merged`),
  },
  {
    name: "get_merged_weights",
    title: "Merged weights status",
    description: `A merged-weights export's status and its file list. ${FREE}`,
    spends: false,
    readOnly: true,
    inputSchema: { model: id("Your ft: model id.") },
    run: (client, args) => client.get(`/gridline/adapters/${seg(str(args.model))}/merged`),
  },
  {
    name: "get_merged_file_url",
    title: "Merged weights download URL",
    description: `Get a download URL for a path in files or serving_configs. A stored file's signed URL lasts 15 minutes and needs no credentials. For a generated config, requires_authorization is true: download from the Gridline API with your API key. ${FREE}`,
    spends: false,
    readOnly: true,
    inputSchema: {
      model: id("Your ft: model id."),
      path: z.string().min(1).max(500).describe("File path from get_merged_weights."),
    },
    run: (client, args) =>
      client.getMergedFileUrl(
        `/gridline/adapters/${seg(str(args.model))}/merged/files/${seg(str(args.path))}`,
      ),
  },
];

export const TOOLS: readonly ToolDef[] = Object.freeze(TOOL_LIST);

const DRY_RUN_TOOLS: ReadonlySet<string> = new Set([
  "compare_fine_tune",
  "create_fine_tune",
  "create_eval_run",
  "create_distillation",
  "task_create",
]);

export function needsConfirm(tool: ToolDef, args: Record<string, unknown>): boolean {
  if (!tool.spends) return false;
  if (DRY_RUN_TOOLS.has(tool.name) && args.dry_run === true) return false;
  return args.confirm_spend !== true;
}

const text = (value: unknown): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
});

export async function callTool(
  tool: ToolDef,
  client: GridlineClient,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  if (needsConfirm(tool, args))
    return {
      ...text({ error: { code: "confirm_spend_required", message: SPEND_GUARD_MESSAGE } }),
      isError: true,
    };
  try {
    return text(await tool.run(client, args));
  } catch (error) {
    if (error instanceof GridlineApiError) return { ...text(error.toJSON()), isError: true };
    const message = error instanceof Error ? error.message : String(error);
    return { ...text({ error: { message, status: null } }), isError: true };
  }
}
