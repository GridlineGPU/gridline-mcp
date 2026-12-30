import { z } from "zod";
import { GridlineApiError } from "./client.ts";
import { LIST_TOOLS, TOOLS, type ToolDef } from "./tools.ts";

export const REMOTE_UPLOAD_BYTES = 4 * 1_048_576;
const FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const REMOTE_OMITTED_TOOLS: readonly string[] = Object.freeze(["download_results"]);

const LOCAL_PROMPTS =
  'Give your prompts as prompts_file (a file id from upload_file, purpose "batch") or prompts (a local JSONL path this tool uploads first), not both;';
const REMOTE_PROMPTS =
  'Give your prompts as prompts_file (a file id from upload_file, purpose "batch");';

const uploadFile = (tool: ToolDef): ToolDef => ({
  ...tool,
  description: `Upload a JSONL file's text to the Files API. purpose "fine-tune" for training/validation data (OpenAI chat format; DPO preference rows for DPO), "batch" for a batch input file (one request per line). content is the whole file as text, at most ${REMOTE_UPLOAD_BYTES / 1_048_576} MiB through this server; send larger files to POST https://api.gridlinegpu.com/openai/v1/files with your API key. Returns the file object; use its id in create_fine_tune, create_batch, create_distillation or an eval run. Free: no charge. Stored files count toward your storage limits.`,
  inputSchema: {
    content: z
      .string()
      .min(2)
      .max(REMOTE_UPLOAD_BYTES)
      .describe("The JSONL file's text, one JSON object a line."),
    filename: z
      .string()
      .regex(FILENAME)
      .optional()
      .describe("File name to store, e.g. train.jsonl (default upload.jsonl)."),
    purpose: z.enum(["fine-tune", "batch"]).describe('"fine-tune" or "batch".'),
  },
  run: async (client, args) => {
    const bytes = new TextEncoder().encode(String(args.content));
    if (bytes.byteLength > REMOTE_UPLOAD_BYTES)
      throw new GridlineApiError(
        `content is over ${REMOTE_UPLOAD_BYTES} bytes; upload it to POST /openai/v1/files instead.`,
        413,
        { param: "content" },
      );
    const name = typeof args.filename === "string" ? args.filename : "upload.jsonl";
    const form = new FormData();
    form.set("purpose", String(args.purpose));
    form.set("file", new Blob([bytes], { type: "application/jsonl" }), name);
    return client.postForm("/files", form);
  },
});

const createDistillation = (tool: ToolDef): ToolDef => {
  const { prompts: _local, dry_run: _dryRun, ...shape } = tool.inputSchema;
  if (!tool.description.includes(LOCAL_PROMPTS)) throw new Error("create_distillation_text");
  return {
    ...tool,
    description: tool.description.replace(LOCAL_PROMPTS, REMOTE_PROMPTS),
    inputSchema: {
      ...shape,
      prompts_file: z
        .string()
        .min(1)
        .max(200)
        .describe("File id of the prompts (purpose batch, from upload_file)."),
      dry_run: z
        .boolean()
        .optional()
        .describe("true: return the quote only; no job is created and nothing is charged."),
    },
    run: (client, args) => {
      if (args.prompts !== undefined)
        throw new GridlineApiError(
          "This server cannot read local files: upload the prompts with upload_file and pass prompts_file.",
          400,
          { param: "prompts" },
        );
      return tool.run(client, args);
    },
  };
};

const VARIANTS: Readonly<Record<string, (tool: ToolDef) => ToolDef>> = {
  upload_file: uploadFile,
  create_distillation: createDistillation,
};

export const REMOTE_TOOLS: readonly ToolDef[] = Object.freeze(
  TOOLS.filter((tool) => !REMOTE_OMITTED_TOOLS.includes(tool.name))
    .map((tool) => Object.freeze(VARIANTS[tool.name]?.(tool) ?? tool))
    .concat(LIST_TOOLS),
);
