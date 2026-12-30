import { z } from "zod";
import { isCredentialKey, REDACTED, unknownFields } from "./arguments.ts";
import { GridlineApiError, type GridlineClient, seg } from "./client.ts";
import { idempotencyKey, paidStart } from "./paid-start.ts";
import { studentSystemProblem, type ToolDef } from "./tools.ts";

export { CREDENTIAL_KEY, isCredentialKey, REDACTED } from "./arguments.ts";

export const TASK_SERVING = ["batch"] as const;
export type TaskOptionRule =
  | readonly ["int", number, number]
  | readonly ["number", number, number]
  | readonly ["split"]
  | readonly ["bool"]
  | readonly ["text"]
  | readonly ["enum", readonly string[]];
export const TASK_OPTION_RULES: Readonly<Record<string, TaskOptionRule>> = Object.freeze({
  n_epochs: ["int", 1, 10],
  method: ["enum", ["lora", "qlora"]],
  lora_rank: ["int", 1, 64],
  max_tokens: ["int", 1, 1_000_000],
  temperature: ["number", 0, 2],
  validation_split: ["split"],
  run_student_batch: ["bool"],
  keep_truncated: ["bool"],
  student_system: ["text"],
  distillation_method: ["enum", ["answer", "auto"]],
  teacher_check: ["enum", ["auto", "off"]],
  review: ["enum", ["none", "sample"]],
  review_sample_size: ["int", 1, 100],
  capacity_wait_hours: ["int", 1, 72],
});
export const TASK_OPTION_KEYS = Object.keys(TASK_OPTION_RULES);
export const TASK_SYNC_NOTE =
  "Reading this task may apply a pending promotion: when no version is live, a finished version becomes live if it was compared with the base model and is not worse, or a finished version that scores at least as well as the live one on your labelled rows, and is not shown to be worse, replaces it.";
export const TASK_NAME_CHARS = 128;
export const TASK_METADATA = Object.freeze({ pairs: 16, keyChars: 64, valueChars: 512 });
export const TASK_LIMIT_MAX = 100;
export const TASK_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const TASK_IN_PROGRESS = [
  "queued",
  "running",
  "cancelling",
  "waiting_for_capacity",
] as const;
export const TASK_PAUSED = ["awaiting_review", "awaiting_decision"] as const;
export const TASK_TERMINAL = ["succeeded", "failed", "cancelled"] as const;

const TASK_ID = /^task-[a-f0-9]{32}$/;
const JOB_ID = /^distjob-[a-f0-9]{32}$/;
const taskId = z.string().regex(TASK_ID).describe("Task id (task-...).");
const NAME_MESSAGE = `name is a non-empty string of at most ${TASK_NAME_CHARS} characters.`;
const name = z
  .string()
  .refine((value) => value.trim() !== "" && value.length <= TASK_NAME_CHARS, NAME_MESSAGE);
const modelId = z
  .string()
  .regex(TASK_MODEL_ID, "teacher and student are model ids.")
  .describe("A model id.");
const METADATA_MESSAGE =
  "metadata is up to 16 string pairs (keys 1-64 characters, values up to 512, none starting gridline_), and may not carry a credential.";
const metadata = z
  .record(z.string(), z.unknown())
  .refine(
    (value) =>
      Object.keys(value).length <= TASK_METADATA.pairs &&
      Object.entries(value).every(
        ([key, text]) =>
          key.length >= 1 &&
          key.length <= TASK_METADATA.keyChars &&
          !key.startsWith("gridline_") &&
          !isCredentialKey(key) &&
          typeof text === "string" &&
          text.length <= TASK_METADATA.valueChars,
      ),
    METADATA_MESSAGE,
  );
const limit = z.number().int().min(1).max(TASK_LIMIT_MAX).optional();
const versionNumber = z.number().int().min(1);

export const TASK_REFUSAL_MESSAGES: Record<string, string> = {
  invalid_request:
    "The server refused the request. Check name, spec, data, options, metadata and spend_cap_usd against the docs; its message is not shown because it can quote your input.",
  invalid_value:
    "The server refused a value in the request. Check name, spec, data, options, metadata and spend_cap_usd against the docs; its message is not shown because it can quote your input.",
  not_found:
    "Not found: no such task or version for this account, or the task API is not switched on for it.",
  invalid_state:
    "The task or version is in a state that does not allow this (for example a version still running, one that is not promotable, or a frozen held-out dataset that expired).",
  rate_limit_exceeded:
    "A limit was reached (too many requests, tasks or running jobs). Wait and retry; nothing here tells you which limit, so look before removing anything.",
  limit_exceeded:
    "A limit was reached. Wait and retry; nothing here tells you which limit, so look before removing anything.",
  spend_cap_exceeded: "The quote is over spend_cap_usd; raise it or change the inputs.",
  insufficient_quota: "Not enough credit for this job.",
  permission_denied: "This key may not do that.",
  insufficient_permissions: "This key may not do that.",
  invalid_api_key: "Not logged in, or the key is not valid: log in again (gridline login).",
  server_error: "The server could not complete the request; retry later.",
  service_unavailable: "The server could not complete the request; retry later.",
  price_unpublished: "The teacher or student model is not available for this job.",
  model_not_found: "The teacher or student model is not available for this job.",
  model_retired: "The teacher or student model is retired for new jobs. Choose a supported model.",
  model_not_available: "The teacher or student model is not available for this job.",
  job_too_large: "The request or job is too large.",
  request_too_large: "The request or job is too large.",
  file_too_large: "The request or job is too large.",
  invalid_file_format:
    "The prompts file or dataset is not usable: check its format and that it leaves enough training rows after the validation split, then upload it again.",
  storage_limit_exceeded:
    "The account's storage limit was reached; free storage you no longer need, then retry.",
  limit_unenforceable:
    "A limit could not be enforced for this request; retry later or lower the job's size.",
  adapter_invalid:
    "The trained adapter could not be used; contact support with the task and version.",
  context_length_exceeded:
    "A prompt is longer than the model's context; shorten the prompts or the instruction.",
  placement_unavailable: "No capacity is available for this job right now; retry later.",
  unsupported_version: "This request needs a newer client or API version.",
};
const MCP_REFUSAL_MESSAGES: Record<string, string> = {
  permission_denied:
    "This account can't do that yet. Verify your email, then check https://gridlinegpu.com/get-started. Add credit if it asks you to, or contact support if access is blocked.",
  spend_cap_exceeded:
    "This job can cost more than spend_cap_usd. Get a quote without spend_cap_usd (dry_run: true for task_create), then set the cap to at least version.max_total_usd.",
};
const REFUSAL_BY_STATUS: Record<number, string> = {
  401: "invalid_api_key",
  403: "permission_denied",
  404: "not_found",
  409: "invalid_state",
  429: "rate_limit_exceeded",
};
export const TASK_PARAM_WORDS = [
  "accumulate",
  "after",
  "before",
  "capacity_wait_hours",
  "data",
  "dataset",
  "distillation_method",
  "dry_run",
  "examples",
  "expires_after",
  "file",
  "id",
  "input",
  "instruction",
  "keep_truncated",
  "labels",
  "limit",
  "lora_rank",
  "max_chars",
  "max_tokens",
  "metadata",
  "method",
  "multi",
  "n_epochs",
  "name",
  "options",
  "output",
  "prompts_file",
  "review",
  "review_sample_size",
  "run_student_batch",
  "schema",
  "serving",
  "source",
  "source_format",
  "spec",
  "spend_cap_usd",
  "student",
  "student_system",
  "task",
  "task_id",
  "teacher",
  "teacher_check",
  "temperature",
  "type",
  "validation_split",
  "version",
];

function safeParam(param: string | null): string | null {
  if (param === null) return null;
  const words = param.split(".").map((part) => part.replace(/\[\d+\]$/, ""));
  return words.every((word) => TASK_PARAM_WORDS.includes(word)) ? param : null;
}

export const TASK_NOT_LOGGED_IN =
  "Not logged in to Gridline. Call login (existing account) or signup (new account), then retry.";
const TEACHER_REQUIRED =
  "teacher is required: send a model id. GET /v1/models lists the models for this account.";
const UNLABELLED =
  /^No teacher was named and [1-9][0-9]{0,8} rows of this dataset have no label\. Name a teacher to answer them, or send a fully labelled dataset\.$/;

export function fixedRefusal(
  error: GridlineApiError,
  client: Pick<GridlineClient, "notLoggedInMessage" | "invalidKeyMessage">,
): GridlineApiError {
  if (error.status >= 300 && error.status < 400)
    return new GridlineApiError(
      `Gridline refused the request (HTTP ${error.status}, server_error): ${TASK_REFUSAL_MESSAGES.server_error}`,
      error.status,
      { code: "server_error" },
    );
  if (error.code === "not_logged_in")
    return new GridlineApiError(client.notLoggedInMessage ?? TASK_NOT_LOGGED_IN, 401, {
      code: "not_logged_in",
    });
  if (error.status < 400) return error;
  const known = error.code !== null && Object.hasOwn(TASK_REFUSAL_MESSAGES, error.code);
  const code = known
    ? String(error.code)
    : (REFUSAL_BY_STATUS[error.status] ??
      (error.status >= 500 ? "server_error" : "invalid_request"));
  const shown =
    error.status === 400 &&
    error.code === "invalid_request" &&
    error.param === "teacher" &&
    (error.message === "teacher is a model id." ||
      error.message === TEACHER_REQUIRED ||
      UNLABELLED.test(error.message))
      ? error.message
      : ((code === "invalid_api_key" ? client.invalidKeyMessage : undefined) ??
        (known ? MCP_REFUSAL_MESSAGES[code] : undefined) ??
        TASK_REFUSAL_MESSAGES[code]);
  return new GridlineApiError(
    `Gridline refused the request (HTTP ${error.status}, ${code}): ${shown}`,
    error.status,
    { code, param: safeParam(error.param), cause: error },
  );
}

export function guarded(client: GridlineClient): GridlineClient {
  const wrap =
    <A extends unknown[]>(call: (...args: A) => Promise<unknown>) =>
    async (...args: A) => {
      try {
        return await call(...args);
      } catch (error) {
        throw error instanceof GridlineApiError ? fixedRefusal(error, client) : error;
      }
    };
  return {
    ...client,
    get: wrap(client.get),
    post: wrap(client.post),
    patch: wrap(client.patch),
    delete: wrap(client.delete),
  };
}

export const TASK_SPEC_KEYS = ["instruction", "output", "examples"];
export const TASK_OUTPUT_KEYS: Record<string, readonly string[]> = {
  label: ["type", "labels", "multi"],
  json: ["type", "schema"],
  text: ["type", "max_chars"],
};
const SPEC_MESSAGE =
  "spec is {instruction, output, examples?}: output is a label, json or text object, examples are {input, output}";
function validSpec(value: Record<string, unknown>, ctx: z.RefinementCtx): boolean {
  const output = value.output;
  if (!only(value, TASK_SPEC_KEYS, ctx) || typeof output !== "object" || output === null)
    return false;
  const allowed = TASK_OUTPUT_KEYS[String((output as Record<string, unknown>).type)];
  const examples = value.examples ?? [];
  return (
    typeof value.instruction === "string" &&
    value.instruction.trim() !== "" &&
    allowed !== undefined &&
    Object.hasOwn(TASK_OUTPUT_KEYS, String((output as Record<string, unknown>).type)) &&
    only(output, allowed, ctx, "output") &&
    Array.isArray(examples) &&
    examples.every((item, index) => only(item, ["input", "output"], ctx, "examples", index))
  );
}
const DATA_MESSAGE = 'data is {"prompts_file": "file-..."} or {"dataset": {"id", "version"}}.';
const FILE_ID = /^file-[a-f0-9]{32}$/;
const DATASET_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
function only(
  value: unknown,
  allowed: readonly string[],
  ctx: z.RefinementCtx,
  ...path: (string | number)[]
): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length)
    ctx.addIssue({ code: "custom", path, message: unknownFields(unknown, allowed) });
  return unknown.length === 0;
}
function validData(
  value: Record<string, unknown>,
  ctx: z.RefinementCtx,
  allowed: readonly string[] = ["prompts_file", "dataset"],
): boolean {
  if (!only(value, allowed, ctx)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1) return false;
  if (keys[0] === "prompts_file")
    return typeof value.prompts_file === "string" && FILE_ID.test(value.prompts_file);
  const dataset = value.dataset;
  return (
    keys[0] === "dataset" &&
    only(dataset, ["id", "version"], ctx, "dataset") &&
    typeof dataset.id === "string" &&
    DATASET_ID.test(dataset.id) &&
    (dataset.version === undefined ||
      dataset.version === null ||
      (typeof dataset.version === "string" && DATASET_ID.test(dataset.version)))
  );
}
function taskRecord(
  valid: (value: Record<string, unknown>, ctx: z.RefinementCtx) => boolean,
  message: string,
) {
  return z.record(z.string(), z.unknown()).superRefine((value, ctx) => {
    if (!valid(value, ctx) && ctx.issues.length === 0) ctx.addIssue({ code: "custom", message });
  });
}
const data = taskRecord(validData, DATA_MESSAGE).describe(DATA_MESSAGE);
const IMPROVE_DATA_MESSAGE =
  'data for improve is {"dataset": {"id", "version"}}: only a dataset keeps the frozen held-out set.';
const improveData = taskRecord(
  (value, ctx) => validData(value, ctx, ["dataset"]),
  IMPROVE_DATA_MESSAGE,
).describe(IMPROVE_DATA_MESSAGE);
export function taskOptionOk(rule: TaskOptionRule, value: unknown): boolean {
  if (rule[0] === "bool") return typeof value === "boolean";
  if (rule[0] === "enum") return typeof value === "string" && rule[1].includes(value);
  if (rule[0] === "text") return studentSystemProblem(value) === null && typeof value === "string";
  if (typeof value !== "number") return false;
  if (rule[0] === "split") return value >= 0 && value < 1;
  if (rule[0] === "int") return Number.isInteger(value) && value >= rule[1] && value <= rule[2];
  return Number.isFinite(value) && value >= rule[1] && value <= rule[2];
}
const options = z.record(z.string(), z.unknown()).superRefine((value, ctx) => {
  for (const [key, item] of Object.entries(value)) {
    const rule = Object.hasOwn(TASK_OPTION_RULES, key) ? TASK_OPTION_RULES[key] : undefined;
    if (rule === undefined)
      ctx.addIssue({
        code: "custom",
        message: unknownFields([key], TASK_OPTION_KEYS),
      });
    else if (item !== null && !taskOptionOk(rule, item))
      ctx.addIssue({
        code: "custom",
        message: `options.${key} is not a value the server accepts.`,
      });
  }
});

const invalid = (message: string) =>
  new GridlineApiError(message, 502, { code: "remote_contract_invalid" });
const seen = (value: unknown) => value as Record<string, unknown>;

function redact(item: unknown): unknown {
  const metadata = seen(item)?.metadata;
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return item;
  const keys = Object.keys(metadata);
  if (!keys.some(isCredentialKey)) return item;
  return {
    ...seen(item),
    metadata: Object.fromEntries(
      keys.map((key) => [key, isCredentialKey(key) ? REDACTED : seen(metadata)[key]]),
    ),
  };
}

function expect(answer: unknown, kind: string): Record<string, unknown> {
  const object = seen(answer);
  if (typeof answer !== "object" || answer === null || object.object !== kind)
    throw invalid(`The answer is not a ${kind} object.`);
  if (kind === "task") return seen(redact(object));
  if (kind === "list" && Array.isArray(object.data))
    return { ...object, data: object.data.map(redact) };
  return object;
}

export function taskVersionState(
  version: Record<string, unknown>,
): "in_progress" | "paused" | "terminal" | "unknown" {
  const has = (list: readonly string[]) =>
    typeof version.status === "string" && list.includes(version.status);
  if (has(TASK_TERMINAL)) return "terminal";
  if (has(TASK_PAUSED)) return "paused";
  return has(TASK_IN_PROGRESS) ? "in_progress" : "unknown";
}

const shownId = (value: unknown, pattern: RegExp): string =>
  typeof value === "string" && pattern.test(value) ? value : "?";

function judged(version: Record<string, unknown>): Record<string, unknown> {
  const state = taskVersionState(version);
  if (state === "in_progress" || version.status === "succeeded") return version;
  const job = shownId(version.distillation_job, JOB_ID);
  const number = typeof version.number === "number" ? String(version.number) : "?";
  const task = `Task ${shownId(version.task, TASK_ID)} version ${number}`;
  const where = `${task} (job ${job})`;
  if (state === "paused")
    return {
      ...version,
      state,
      action:
        version.status === "awaiting_review"
          ? `${task} waits for your review. Read the sample and choose Continue or Stop at https://gridlinegpu.com/dashboard/jobs/${job}/review.`
          : `${where}: the teacher check advised stopping. Decide with POST /distillation/jobs/${job}/teacher_check.`,
    };
  return {
    ...version,
    state,
    diagnostic:
      state === "unknown"
        ? `${where} has a status this tool does not know.`
        : `${where} is ${String(version.status)}.`,
  };
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? seen(value) : null;
const USD_TEXT = /^\d+(\.\d{1,6})?$/;

function exceedsCap(max: string, cap: number) {
  const [dollars, fraction = ""] = max.split(".");
  const micros = BigInt(`${dollars}${fraction.padEnd(6, "0")}`);
  return micros > cap * 1_000_000 + 1e-6;
}
const VERSION_STATUSES: readonly string[] = [...TASK_IN_PROGRESS, ...TASK_PAUSED, ...TASK_TERMINAL];

function startedJob(answer: unknown, tool: string): GridlineApiError | null {
  const top = record(answer);
  if (top === null) return null;
  const version = record(top.latest_version) ?? record(top.version) ?? {};
  const job = [version.distillation_job, top.distillation_job, version.id, top.id].find(
    (value) => typeof value === "string" && JOB_ID.test(value),
  );
  const marked = [top, version].some(
    (part) =>
      part.distillation_job !== undefined || part.status !== undefined || part.dry_run === false,
  );
  if (top.object !== "task" && top.latest_version === undefined && job === undefined && !marked)
    return null;
  const task = [top.id, version.task, top.task].find(
    (value) => typeof value === "string" && TASK_ID.test(value),
  );
  const count = version.number ?? top.number;
  const number = Number.isInteger(count) ? String(count) : "?";
  const status = version.status ?? top.status;
  const shownStatus =
    typeof status === "string" && VERSION_STATUSES.includes(status) ? `, status ${status}` : "";
  const check =
    job === undefined
      ? "Find the job with list_distillations or task_list"
      : `Check it with get_distillation (id ${job}) or task_version_get`;
  return new GridlineApiError(
    `${tool} asked for a quote only, but Gridline answered with a started job (task ${task ?? "?"}, version ${number}, job ${job ?? "?"}${shownStatus}). It may be billed. ${check}, and cancel it with cancel_distillation if it should not run. Do not run the dry run again until you have checked.`,
    502,
    { code: "quote_started_job" },
  );
}

function otherDataset(reply: Record<string, unknown> | null, asked: unknown): string | null {
  const want = record(asked);
  if (
    typeof reply?.id !== "string" ||
    typeof reply.version !== "string" ||
    !DATASET_ID.test(reply.id) ||
    !DATASET_ID.test(reply.version)
  )
    return "names no dataset id and version (input)";
  if (want === null) return null;
  if (reply.id !== want.id) return "is for a different dataset than data.dataset.id";
  if (typeof want.version === "string" && reply.version !== want.version)
    return "is for a different dataset version than data.dataset.version";
  return null;
}

function createMismatch(top: Record<string, unknown>, args: Record<string, unknown>) {
  if (top.name !== args.name) return "does not carry the name you sent (name)";
  const input = record(top.input);
  const data = record(args.data);
  if (typeof data?.prompts_file === "string")
    return input?.kind === "prompts_file" && input.file === data.prompts_file
      ? null
      : "is for different data than data.prompts_file";
  return input?.kind === "dataset"
    ? otherDataset(input, data?.dataset)
    : "is for different data than data.dataset";
}

function improveMismatch(top: Record<string, unknown>, args: Record<string, unknown>) {
  if (top.task !== args.task_id) return "is for a different task than task_id";
  if (!Number.isInteger(top.number) || (top.number as number) < 1)
    return "has no version number (number)";
  if (record(top.held_out) === null) return "has no frozen held-out set (held_out)";
  return otherDataset(record(record(top.input)?.dataset), record(args.data)?.dataset);
}

function boundQuote(
  answer: unknown,
  kind: "task.dry_run" | "task.improve.dry_run",
  args: Record<string, unknown>,
): Record<string, unknown> {
  const create = kind === "task.dry_run";
  const started = startedJob(answer, create ? "task_create" : "task_improve");
  if (started !== null) throw started;
  const top = record(answer);
  const version = record(top?.version);
  if (top?.object !== kind || version?.object !== "distillation.quote" || version.dry_run !== true)
    throw new GridlineApiError(
      `The answer is not a ${kind} quote marked dry_run: true, so this tool cannot tell that no job started. Check list_distillations for a job you did not mean to start and cancel it with cancel_distillation; run the dry run again only after that.`,
      502,
      { code: "remote_contract_invalid" },
    );
  const retry = create
    ? "Run task_create with dry_run: true again with the same inputs"
    : "Re-read the task with task_get, then run task_improve again with the same inputs";
  const broken = (what: string) =>
    new GridlineApiError(
      `The ${kind} quote ${what}, so it cannot be used. It is marked as a dry run, so it started no job. ${retry}; this tool does not retry on its own.`,
      502,
      { code: "remote_contract_invalid" },
    );
  const max = version.max_total_usd;
  if (typeof max !== "string" || !USD_TEXT.test(max) || !Number.isFinite(Number(max)))
    throw broken(
      "has no valid cost ceiling (version.max_total_usd, US dollars as a decimal string)",
    );
  const mismatch = create ? createMismatch(top, args) : improveMismatch(top, args);
  if (mismatch !== null) throw broken(mismatch);
  const cap = args.spend_cap_usd;
  if (version.within_cap === false || (typeof cap === "number" && exceedsCap(max, cap)))
    return {
      ...top,
      spend_cap_warning:
        "This quote exceeds spend_cap_usd. Gridline would refuse to start training with this cap. No job started.",
    };
  return top;
}

const taskTool = (tool: ToolDef): ToolDef =>
  Object.freeze({ ...tool, run: (client, args) => tool.run(guarded(client), args) });

const free = {
  spends: false,
  readOnly: true,
} as const;
const syncing = {
  spends: false,
  readOnly: false,
  destructive: true,
} as const;

export const TASK_CREATE_TOOL: ToolDef = taskTool({
  name: "task_create",
  title: "Create a task",
  description:
    "Create a task and its first version: a distillation job on your prompts file or dataset, billed as create_distillation describes. dry_run: true returns the task.dry_run quote and creates nothing. If spend_cap_usd is below the full price, Gridline trains on fewer rows, or refuses the request when too few fit (spend_cap_exceeded). A dry run with a cap does the same, so leave the cap out to see the full price. Requires spend_cap_usd and confirm_spend: true unless dry_run is true. Returns the task object; its latest_version carries the job id and status.",
  spends: true,
  readOnly: false,
  inputSchema: {
    name,
    spec: taskRecord(validSpec, SPEC_MESSAGE).describe(
      'The task: {"instruction", "output": {"type": "label" | "json" | "text", ...}}.',
    ),
    teacher: modelId
      .optional()
      .describe(
        "A model id. When the server needs one and it is missing, it refuses with param teacher.",
      ),
    student: modelId,
    data,
    options: options.optional(),
    spend_cap_usd: z.number().positive().max(10_000).optional(),
    dry_run: z.boolean().optional(),
    metadata: metadata.nullable().optional(),
    confirm_spend: z.boolean().optional().describe("Must be true unless dry_run is true."),
    idempotency_key: idempotencyKey,
  },
  run: async (client, args) => {
    const dryRun = args.dry_run === true;
    if (!dryRun && typeof args.spend_cap_usd !== "number")
      throw new GridlineApiError(
        "task_create starts a paid version. Send dry_run: true to see its quote, then spend_cap_usd (at least the quote's max_total_usd) to run it.",
        400,
        { param: "spend_cap_usd", code: "spend_cap_required" },
      );
    const { confirm_spend: _confirm, dry_run: _dry, idempotency_key: _key, ...body } = args;
    const answer = await paidStart(client, args, {
      path: "/tasks",
      body: { ...body, ...(dryRun ? { dry_run: true } : {}) },
      what: "version",
      check: "task_list for a new task",
      object: "task",
      complete: ({ latest_version }) => Number(record(latest_version)?.number) >= 1,
    });
    if (dryRun) return boundQuote(answer, "task.dry_run", args);
    const task = expect(answer, "task");
    const latest = seen(task.latest_version);
    const shown = judged(latest);
    return shown === latest ? task : { ...task, latest_version: shown };
  },
});

export const TASK_LIST_TOOL: ToolDef = taskTool({
  name: "task_list",
  title: "List tasks",
  description: "One page of your tasks, newest first. Free.",
  ...free,
  inputSchema: { limit, after: taskId.optional() },
  run: async (client, args) =>
    expect(
      await client.get("/tasks", { limit: args.limit as number, after: args.after as string }),
      "list",
    ),
});

export const TASK_GET_TOOL: ToolDef = taskTool({
  name: "task_get",
  title: "Get a task",
  description: `A task with its live version and latest version. Free. ${TASK_SYNC_NOTE}`,
  ...syncing,
  inputSchema: { task_id: taskId },
  run: async (client, args) =>
    expect(await client.get(`/tasks/${seg(String(args.task_id))}`), "task"),
});

export const TASK_UPDATE_TOOL: ToolDef = taskTool({
  name: "task_update",
  title: "Update a task",
  description:
    "Rename a task, set its metadata (null clears it) or its serving. The server offers batch serving only today. Free.",
  spends: false,
  readOnly: false,
  inputSchema: {
    task_id: taskId,
    name: name.optional(),
    metadata: metadata.nullable().optional(),
    serving: z.enum(TASK_SERVING).optional(),
  },
  run: async (client, args) => {
    const { task_id, ...changes } = args;
    if (Object.keys(changes).length === 0)
      throw new GridlineApiError("Send at least one of name, metadata or serving.", 400, {
        code: "invalid_request",
      });
    return expect(await client.patch(`/tasks/${seg(String(task_id))}`, changes), "task");
  },
});

export const TASK_DELETE_TOOL: ToolDef = taskTool({
  name: "task_delete",
  title: "Delete a task",
  description: `Delete a task and its versions. The server refuses while a version is still running (invalid_state). Free; not undoable. ${TASK_SYNC_NOTE}`,
  spends: false,
  readOnly: false,
  destructive: true,
  inputSchema: { task_id: taskId },
  run: async (client, args) => {
    const answer = expect(
      await client.delete(`/tasks/${seg(String(args.task_id))}`),
      "task.deleted",
    );
    if (answer.deleted !== true) throw invalid("The task was not reported deleted.");
    return answer;
  },
});

export const TASK_VERSIONS_TOOL: ToolDef = taskTool({
  name: "task_versions_list",
  title: "List a task's versions",
  description: `One page of a task's versions, newest first. Free. ${TASK_SYNC_NOTE}`,
  ...syncing,
  inputSchema: { task_id: taskId, limit, before: versionNumber.optional() },
  run: async (client, args) =>
    expect(
      await client.get(`/tasks/${seg(String(args.task_id))}/versions`, {
        limit: args.limit as number,
        before: args.before as number,
      }),
      "list",
    ),
});

export const TASK_IMPROVE_TOOL: ToolDef = taskTool({
  name: "task_improve",
  title: "Quote an improvement of a task",
  description: `Quote the next version of a task: what a distillation job on the task's spec, teacher, student and options (options here override), on data (a dataset) or the task's newest input, would cost and score on its frozen held-out set. Only a task built from a dataset can be improved today. Always a dry run: it returns the task.improve.dry_run quote, starts no job and charges nothing. ${TASK_SYNC_NOTE} Run the improvement itself with the SDK or CLI.`,
  ...syncing,
  inputSchema: {
    task_id: taskId,
    data: improveData.optional(),
    options: options.optional(),
    spend_cap_usd: z.number().positive().max(10_000).optional(),
  },
  run: async (client, args) => {
    const { task_id, confirm_spend: _confirm, dry_run: _dry, ...body } = args;
    return boundQuote(
      await client.post(`/tasks/${seg(String(task_id))}/improve`, { ...body, dry_run: true }),
      "task.improve.dry_run",
      args,
    );
  },
});

export const TASK_VERSION_TOOL: ToolDef = taskTool({
  name: "task_version_get",
  title: "Get a task version",
  description: `One version of a task, returned intact for every status. A version waiting for you adds state and action; a failed, cancelled or unknown one adds state and diagnostic naming the job. Free. ${TASK_SYNC_NOTE}`,
  ...syncing,
  inputSchema: { task_id: taskId, number: versionNumber },
  run: async (client, args) =>
    judged(
      expect(
        await client.get(`/tasks/${seg(String(args.task_id))}/versions/${String(args.number)}`),
        "task.version",
      ),
    ),
});

export const DATASETS_LIST_TOOL: ToolDef = taskTool({
  name: "datasets_list",
  title: "List datasets",
  description:
    'Your datasets that have not expired, the one that expires last first. To train a task on one, pass its id and version as data: {"dataset": {"id", "version"}} to task_create or task_improve. rows, train_rows and validation_rows count its rows; expires_at is when it is deleted. When has_more is true, call again with after set to last_id. Free.',
  ...free,
  inputSchema: {
    limit,
    after: z.string().regex(DATASET_ID).optional().describe("The last_id of the page before."),
  },
  run: async (client, args) =>
    expect(
      await client.get("/datasets", { limit: args.limit as number, after: args.after as string }),
      "list",
    ),
});

export const TASK_TOOLS: readonly ToolDef[] = Object.freeze([
  TASK_CREATE_TOOL,
  TASK_LIST_TOOL,
  TASK_GET_TOOL,
  TASK_UPDATE_TOOL,
  TASK_DELETE_TOOL,
  TASK_VERSIONS_TOOL,
  TASK_VERSION_TOOL,
  TASK_IMPROVE_TOOL,
  DATASETS_LIST_TOOL,
]);
