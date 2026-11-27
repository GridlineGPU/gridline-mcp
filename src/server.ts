import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AccountTool } from "./account.ts";
import type { GridlineClient } from "./client.ts";
import { LOGIN_TOOL_NAME, type LoginController } from "./login.ts";
import { callTool, TOOLS, type ToolDef } from "./tools.ts";
import { MCP_VERSION } from "./version.ts";

export { configFromEnv, createClient, DEFAULT_BASE_URL, TOKEN_ENV } from "./client.ts";
export { LOGIN_TOOL_NAME } from "./login.ts";
export { needsConfirm, SPEND_GUARD_MESSAGE, TOOLS } from "./tools.ts";

export const SERVER_NAME = "gridline";
export const SERVER_VERSION = MCP_VERSION;

const INSTRUCTIONS =
  "Gridline: managed fine-tuning, evals and batch inference on open models through an OpenAI-compatible API. " +
  "A typical loop: upload_file (training data) → create_fine_tune (dry_run first) → poll get_fine_tune → create_eval + create_eval_run (dry_run first) comparing the base and the ft: model → create_batch on the ft: model → download_results. " +
  "Distillation is one call: upload_file (prompts, purpose batch) → create_distillation (dry_run first; student_system bakes a shorter prompt into the student) → poll get_distillation. " +
  "Tools that spend credit (create_fine_tune, create_batch, create_eval_run, create_distillation) need confirm_spend: true; check the quote (dry_run) or the price first and tell the user what it will cost. " +
  "If a tool answers not_logged_in: for a user with no Gridline account, call signup (show them the terms first; no browser needed), then add_credit for a payment link; for an existing account, call login: show the user its verification_url and user_code, wait for them to approve in the browser, then call login again until it answers logged_in.";

const LOGIN_DESCRIPTION =
  "Log in to Gridline through the user's browser when no API key is set (a tool answered not_logged_in). " +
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
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: options.instructions ?? INSTRUCTIONS },
  );
  for (const tool of options.tools ?? TOOLS)
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: {
          title: tool.title,
          readOnlyHint: tool.readOnly,
          destructiveHint: false,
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
        inputSchema: {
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
        },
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
        inputSchema: tool.inputSchema,
        annotations: {
          title: tool.title,
          readOnlyHint: tool.readOnly,
          destructiveHint: false,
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
