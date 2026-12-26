import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createClient, type FetchLike } from "./client.ts";
import { KEY_HEADER } from "./paid-start.ts";
import { REMOTE_TOOLS } from "./remote-tools.ts";
import { createServer } from "./server.ts";
import type { ToolDef } from "./tools.ts";
import { MCP_VERSION } from "./version.ts";

export const REMOTE_MCP_URL = "https://api.gridlinegpu.com/mcp";
export const REMOTE_PROTOCOL_VERSIONS: readonly string[] = Object.freeze([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
]);
export const REMOTE_BODY_BYTES = 6 * 1_048_576;
export const REMOTE_DEADLINE_MS = 60_000;
export const REMOTE_START_DEADLINE_MS = 55_000;
export const REGISTRY_NAME = "io.github.GridlineGPU/mcp";
const KEYS_URL = "https://gridlinegpu.com/dashboard/tokens";

export const REMOTE_NOT_LOGGED_IN_MESSAGE = `No Gridline API key on this request. Send it as the header Authorization: Bearer <key> (create one at ${KEYS_URL}), then retry.`;
const REMOTE_INVALID_KEY_MESSAGE = `This API key was not accepted. Check the key in the Authorization: Bearer header, or create one at ${KEYS_URL}.`;

const remoteInstructions = (tasks: boolean) =>
  "Gridline: managed fine-tuning, evals and batch inference on open models through an OpenAI-compatible API. " +
  "A typical loop: upload_file (training data as text) → create_fine_tune (dry_run first) → poll get_fine_tune → create_eval + create_eval_run (dry_run first) comparing the base and the ft: model → create_batch on the ft: model → get_batch for its output_file_id. " +
  "Distillation is one call: upload_file (prompts, purpose batch) → create_distillation (dry_run first; student_system bakes a shorter prompt into the student) → poll get_distillation. " +
  `Tools that spend credit (create_fine_tune, create_batch, create_eval_run, create_distillation${tasks ? ", task_create" : ""}) need confirm_spend: true; check the quote (dry_run) or the price first and tell the user what it will cost. ` +
  `If one of these calls times out or its answer is lost, the job may have started: check list_batches, list_fine_tunes, list_eval_runs${tasks ? ", list_distillations or task_list" : " or list_distillations"} before you send it again. ` +
  `Every tool call needs the user's Gridline API key in the Authorization: Bearer header of the MCP connection; a tool that answers not_logged_in means it is missing (keys: ${KEYS_URL}). Signing up and logging in from the agent are in the local server, npx -y @gridlinegpu/mcp.`;

const MCP_CORS: Readonly<Record<string, string>> = Object.freeze({
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers":
    "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID",
  "access-control-expose-headers": "Mcp-Session-Id",
  "access-control-max-age": "86400",
});

export const CARD_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "content-type": "application/mcp-server-card+json; charset=utf-8",
  "cache-control": "public, max-age=3600",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "Accept, Content-Type, If-None-Match, MCP-Protocol-Version",
});

export function serverCard(): Record<string, unknown> {
  return {
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name: REGISTRY_NAME,
    title: "Gridline",
    description:
      "Post-train open models (fine-tuning, distillation), evaluate and batch them on Gridline.",
    version: MCP_VERSION,
    websiteUrl: "https://gridlinegpu.com/docs/mcp",
    repository: { url: "https://github.com/GridlineGPU/gridline-mcp", source: "github" },
    remotes: [
      {
        type: "streamable-http",
        url: REMOTE_MCP_URL,
        headers: [
          {
            name: "Authorization",
            description: `Bearer followed by your Gridline API key (${KEYS_URL}). Needed for every tool call; initialize and tools/list work without it.`,
            isRequired: false,
            isSecret: true,
            format: "string",
            value: "Bearer {api_key}",
            variables: {
              api_key: { description: "Your Gridline API key.", isRequired: true, isSecret: true },
            },
          },
        ],
        supportedProtocolVersions: [...REMOTE_PROTOCOL_VERSIONS],
      },
    ],
  };
}

export function serverCardJson(): string {
  return `${JSON.stringify(serverCard(), null, 2)}\n`;
}

export function serverCardResponse(method: string): Response {
  if (method === "OPTIONS") return new Response(null, { status: 204, headers: CARD_HEADERS });
  if (method !== "GET" && method !== "HEAD")
    return new Response(null, {
      status: 405,
      headers: { ...CARD_HEADERS, allow: "GET, HEAD, OPTIONS" },
    });
  return new Response(method === "HEAD" ? null : serverCardJson(), { headers: CARD_HEADERS });
}

function rpcError(
  status: number,
  code: number,
  message: string,
  extra: Record<string, string> = {},
) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }), {
    status,
    headers: { ...MCP_CORS, "content-type": "application/json", ...extra },
  });
}

function withCors(response: Response): Response {
  const out = new Response(response.body, response);
  for (const [name, value] of Object.entries(MCP_CORS)) out.headers.set(name, value);
  return out;
}

export function bearerOf(request: Request): string | null {
  return /^Bearer\s+(\S{1,512})$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? null;
}

export type RemoteOptions = Readonly<{
  baseUrl: string;
  fetch: FetchLike;
  forwardHeaders?: (request: Request) => Record<string, string>;
  deadlineMs?: number;
  startDeadlineMs?: number;
  tools?: readonly ToolDef[];
}>;

function limitStarts(fetch: FetchLike, ms: number): FetchLike {
  return async (url, init) => {
    if (!new Headers(init?.headers).has(KEY_HEADER)) return fetch(url, init);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`The request took longer than ${ms / 1000} s.`)),
        ms,
      );
    });
    try {
      return await Promise.race([fetch(url, init), late]);
    } finally {
      clearTimeout(timer);
    }
  };
}

export function createRemoteHandler(
  options: RemoteOptions,
): (request: Request) => Promise<Response> {
  const deadlineMs = options.deadlineMs ?? REMOTE_DEADLINE_MS;
  const tools = options.tools ?? REMOTE_TOOLS;
  const instructions = remoteInstructions(tools.some(({ name }) => name === "task_create"));
  const fetch = limitStarts(options.fetch, options.startDeadlineMs ?? REMOTE_START_DEADLINE_MS);
  return async (request) => {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: MCP_CORS });
    if (request.method !== "POST")
      return rpcError(405, -32000, "Method not allowed: this server is stateless, POST only.", {
        allow: "POST, OPTIONS",
      });
    const length = request.headers.get("content-length");
    if (
      length !== null &&
      (!/^\d{1,15}$/.test(length.trim()) || Number(length) > REMOTE_BODY_BYTES)
    )
      return rpcError(413, -32600, `The request body is larger than ${REMOTE_BODY_BYTES} bytes.`);
    const token = bearerOf(request);
    const client = createClient({
      token,
      baseUrl: options.baseUrl,
      fetch,
      userAgent: `gridline-mcp-remote/${MCP_VERSION}`,
      notLoggedInMessage: REMOTE_NOT_LOGGED_IN_MESSAGE,
      invalidKeyMessage: REMOTE_INVALID_KEY_MESSAGE,
      headers: options.forwardHeaders?.(request) ?? {},
    });
    const server = createServer(client, undefined, [], { tools, instructions });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: REMOTE_BODY_BYTES,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await server.connect(transport);
      const late = new Promise<Response>((resolve) => {
        timer = setTimeout(
          () =>
            resolve(rpcError(504, -32001, `The request took longer than ${deadlineMs / 1000} s.`)),
          deadlineMs,
        );
      });
      return withCors(await Promise.race([transport.handleRequest(request), late]));
    } catch {
      return rpcError(500, -32603, "Internal error.");
    } finally {
      clearTimeout(timer);
      await server.close().catch(() => undefined);
    }
  };
}
