import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AccountTool } from "./account.ts";
import { strictInput } from "./arguments.ts";
import type { GridlineClient } from "./client.ts";
import { LOGIN_TOOL_NAME, type LoginController } from "./login.ts";
import { COMPARE_TOOLS } from "./loop-tools.ts";
import { TASK_TOOLS } from "./task-tools.ts";
import { callTool, LIST_TOOLS, TOOLS, type ToolDef } from "./tools.ts";
import { MCP_VERSION } from "./version.ts";

export { configFromEnv, createClient, DEFAULT_BASE_URL, TOKEN_ENV } from "./client.ts";
export { LOGIN_TOOL_NAME } from "./login.ts";
export { needsConfirm, SPEND_GUARD_MESSAGE, TOOLS } from "./tools.ts";

export const SERVER_NAME = "gridline";
export const SERVER_VERSION = MCP_VERSION;
export const LOCAL_TOOLS: readonly ToolDef[] = Object.freeze(
  [...TOOLS, ...TASK_TOOLS].concat(COMPARE_TOOLS, LIST_TOOLS),
);

const INSTRUCTIONS =
  "Gridline: managed fine-tuning, evals and batch inference on open models through an OpenAI-compatible API. " +
  "A typical loop: upload_file (training data) → create_fine_tune (dry_run first) → poll get_fine_tune → create_eval + create_eval_run (dry_run first) comparing the base and the ft: model → create_batch on the ft: model → download_results. " +
  "To improve it: compare_fine_tune (dry_run first) reads a job against its base on its held-out rows; to start the next version, upload_file the reviewed rows and create_fine_tune with model set to your ft: model. " +
  "Distillation is one call: upload_file (prompts, purpose batch) → create_distillation (dry_run first; student_system bakes a shorter prompt into the student) → poll get_distillation. " +
  "A task trains a small model for one repetitive job: task_create on a prompts file (upload_file, purpose batch) or a dataset (POST /datasets over HTTP, see the tasks guide; datasets_list shows yours) → dry_run first, then spend_cap_usd and confirm_spend → poll task_version_get → create_batch on its fine_tuned_model; task_improve quotes the next version. " +
  "Tools that spend credit (create_fine_tune, create_batch, create_eval_run, create_distillation, task_create, compare_fine_tune) need confirm_spend: true; check the quote (dry_run) or the price first and tell the user what it will cost. " +
  "If one of these calls times out or its answer is lost, the job may have started: check list_batches, list_fine_tunes, list_eval_runs, list_distillations, task_list or get_fine_tune_comparison before you send it again. " +
  "If a tool answers not_logged_in: for a user with no Gridline account, show them the terms and get consent, call signup, call signup again with their emailed code, then add_credit for a payment link; for an existing account, call login: show the user its verification_url and user_code, wait for them to approve in the browser, then call login again until it answers logged_in.";

const LOGIN_DESCRIPTION =
  "Log in to Gridline through the user's browser when no API key is set (a tool answered not_logged_in) or the saved key stopped working (a tool answered 401). " +
  "The first call starts the login and returns verification_url and user_code: show both to the user and ask them to open the URL, sign in or sign up, check the code matches and click Approve. " +
  "Call login again to wait for the approval (up to wait_seconds); it answers logged_in once the key is saved. " +
  "The key is stored privately on this machine (the same file `gridline login` uses) and is never shown. Free: no charge.";

export type ServerOptions = Readonly<{ tools?: readonly ToolDef[]; instructions?: string }>;

export function createServer(
  client: GridlineClient,
  login?: LoginController,
  account: readonly AccountTool[] = [],
  options: ServerOptions = {},
): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, title: "Basegrad", version: SERVER_VERSION },
    { instructions: options.instructions ?? INSTRUCTIONS },
  );
  for (const tool of options.tools ?? LOCAL_TOOLS)
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: strictInput(tool.inputSchema),
        annotations: {
          title: tool.title,
          readOnlyHint: tool.readOnly,
          destructiveHint: tool.destructive === true || tool.spends,
          openWorldHint: true,
        },
      },
      async (args: Record<string, unknown>) => {
        const result = await callTool(tool, client, args ?? {});
        return { content: [...result.content], ...(result.isError ? { isError: true } : {}) };
      },
    );
  if (login !== undefined)
    server.registerTool(
      LOGIN_TOOL_NAME,
      {
        title: "Log in",
        description: LOGIN_DESCRIPTION,
        inputSchema: strictInput({
          force: z
            .boolean()
            .optional()
            .describe("Approve a new API key even if one is already set."),
          wait_seconds: z
            .number()
            .int()
            .min(0)
            .max(120)
            .optional()
            .describe(
              "How long a call after the first waits for the approval, 0 to 120 (default 30).",
            ),
        }),
        annotations: {
          title: "Log in",
          readOnlyHint: false,
          destructiveHint: false,
          openWorldHint: true,
        },
      },
      async (args: { force?: boolean; wait_seconds?: number }) => {
        const result = await login.login(args ?? {});
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
          ...(result.status === "failed" ? { isError: true } : {}),
        };
      },
    );
  for (const tool of account)
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: strictInput(tool.inputSchema),
        annotations: {
          title: tool.title,
          readOnlyHint: tool.readOnly,
          destructiveHint: tool.name === "revoke_key",
          openWorldHint: true,
        },
      },
      async (args: Record<string, unknown>) => {
        const result = await tool.run(args ?? {});
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
          ...(result.status === "failed" ? { isError: true } : {}),
        };
      },
    );
  return server;
}
