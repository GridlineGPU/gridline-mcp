import { z } from "zod";
import { seg } from "./client.ts";
import { idempotencyKey, paidStart } from "./paid-start.ts";
import type { ToolDef } from "./tools.ts";

const jobId = z.string().min(1).max(200).describe("Fine-tuning job id (ftjob-...).");
const compare = (id: unknown) => `/fine_tuning/jobs/${seg(String(id))}/compare`;
const comparisonLimit = "Compare up to 100 rows by default. Set max_rows to compare up to 200.";

const COMPARE_TOOLS_LIST: ToolDef[] = [
  {
    name: "compare_fine_tune",
    title: "Compare a fine-tuned model with its base",
    description: `Run a finished job's held-out rows on the base model and the ft: model and grade both. ${comparisonLimit} It is billed as ordinary batches: send dry_run: true first for the quote. Requires confirm_spend: true unless dry_run is true. Read the result with get_fine_tune_comparison.`,
    spends: true,
    readOnly: false,
    inputSchema: {
      id: jobId,
      dry_run: z.boolean().optional().describe("true: the quote only; nothing runs."),
      file: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe("File id of held-out rows, for a job that had no validation file."),
      max_rows: z.number().int().optional().describe(comparisonLimit),
      max_tokens: z.number().int().optional().describe("Longest answer each model may give."),
      judge_model: z.string().optional().describe("Model that grades the answers."),
      grader: z.enum(["auto", "exact", "judge"]).optional(),
      max_charge_usd: z
        .string()
        .min(1)
        .optional()
        .describe("The highest charge you accept, from the quote."),
      confirm_spend: z.boolean().optional().describe("Must be true to run: you accept the charge."),
      idempotency_key: idempotencyKey,
    },
    run: (client, args) =>
      paidStart(client, args, {
        path: compare(args.id),
        body: {
          file: args.file,
          max_rows: args.max_rows,
          max_tokens: args.max_tokens,
          judge_model: args.judge_model,
          grader: args.grader,
          confirm: args.dry_run !== true,
          max_charge_usd: args.max_charge_usd,
        },
        what: "comparison",
        check: "get_fine_tune_comparison for this job",
      }),
  },
  {
    name: "get_fine_tune_comparison",
    title: "Get a comparison with the base model",
    description:
      "The job's latest comparison: status and, once it succeeds, the report and example rows. Free: no charge.",
    spends: false,
    readOnly: true,
    inputSchema: { id: jobId },
    run: (client, args) => client.get(compare(args.id)),
  },
];
export const COMPARE_TOOLS: readonly ToolDef[] = Object.freeze(COMPARE_TOOLS_LIST);
