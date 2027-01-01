import { MCP_VERSION } from "./version.ts";

export const DEFAULT_BASE_URL = "https://api.basegrad.com/openai/v1";
export const TOKEN_ENV = "GRIDLINE_TOKEN";
export const BASE_URL_ENV = "GRIDLINE_BASE_URL";
const USER_AGENT = `gridline-mcp/${MCP_VERSION}`;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type GridlineConfig = Readonly<{
  token: string | null | (() => string | null);
  baseUrl: string;
  fetch: FetchLike;
  startDeadlineMs?: number;
  userAgent?: string;
  notLoggedInMessage?: string;
  invalidKeyMessage?: string;
  headers?: Readonly<Record<string, string>>;
}>;

export const NOT_LOGGED_IN_MESSAGE =
  "Not logged in to Gridline. Call the login tool and ask the user to approve in the browser (or run `gridline login`, or set BASEGRAD_TOKEN or GRIDLINE_TOKEN), then retry.";

type Env = Readonly<Record<string, string | undefined>>;

export function configFromEnv(
  env: Env,
  fetchImpl: FetchLike = fetch,
): (GridlineConfig & { token: string | null }) | { error: string } {
  const token = env.BASEGRAD_TOKEN?.trim() || env[TOKEN_ENV]?.trim() || null;
  const preferredUrl = env.BASEGRAD_BASE_URL?.trim();
  const urlEnv = preferredUrl ? "BASEGRAD_BASE_URL" : BASE_URL_ENV;
  const raw = (preferredUrl || env[BASE_URL_ENV]?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { error: `${urlEnv} is not a URL.` };
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local))
    return { error: `${urlEnv} must be an https URL.` };
  return Object.freeze({ token, baseUrl: raw, fetch: fetchImpl });
}

export class GridlineApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly param: string | null;
  readonly type: string | null;
  readonly reason: string | null;
  constructor(
    message: string,
    status: number,
    fields: {
      code?: string | null;
      param?: string | null;
      type?: string | null;
      reason?: string | null;
      cause?: unknown;
    } = {},
  ) {
    super(message, { cause: fields.cause });
    this.name = "GridlineApiError";
    this.status = status;
    this.code = fields.code ?? null;
    this.param = fields.param ?? null;
    this.type = fields.type ?? null;
    this.reason = fields.reason ?? null;
  }

  toJSON(): Record<string, unknown> {
    return {
      error: {
        message: this.message,
        status: this.status,
        code: this.code,
        param: this.param,
        type: this.type,
      },
    };
  }
}

export function scrub(text: string, token: string): string {
  return token.length >= 4 ? text.split(token).join("[redacted]") : text;
}

export type PostOptions = Readonly<{
  headers?: Record<string, string>;
  keepalive?: boolean;
  redirect?: "manual";
}>;

export type GridlineClient = Readonly<{
  startDeadlineMs?: number;
  get(path: string, query?: Record<string, string | number | undefined>): Promise<unknown>;
  post(path: string, body?: unknown, options?: PostOptions): Promise<unknown>;
  postForm(path: string, form: FormData): Promise<unknown>;
  patch(path: string, body: unknown): Promise<unknown>;
  delete(path: string): Promise<unknown>;
  getBytes(path: string): Promise<Uint8Array>;
  getMergedFileUrl(path: string): Promise<{ url: string; requires_authorization: boolean }>;
  notLoggedInMessage?: string;
  invalidKeyMessage?: string;
}>;

export function seg(value: string): string {
  if (/^(?:\.|%2e){1,2}$/i.test(value))
    throw new GridlineApiError(`Not a valid id: ${JSON.stringify(value)}.`, 400);
  return encodeURIComponent(value);
}

export function createClient(config: GridlineConfig): GridlineClient {
  const currentToken = (): string => {
    const token = typeof config.token === "function" ? config.token() : config.token;
    if (!token)
      throw new GridlineApiError(config.notLoggedInMessage ?? NOT_LOGGED_IN_MESSAGE, 401, {
        code: "not_logged_in",
      });
    return token;
  };
  const headers = (token: string, extra: Record<string, string> = {}) => ({
    ...config.headers,
    authorization: `Bearer ${token}`,
    "user-agent": config.userAgent ?? USER_AGENT,
    ...extra,
  });

  async function send(path: string, init: (token: string) => RequestInit): Promise<Response> {
    const token = currentToken();
    let response: Response;
    try {
      const request = init(token);
      response = await config.fetch(`${config.baseUrl}${path}`, request);
      const signed = request.method === "GET" && request.redirect === "manual";
      if (response.ok || (signed && response.status === 302)) return response;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new GridlineApiError(scrub(`Request failed: ${message}`, token), 0, { cause: error });
    }
    const text = await response.text().catch(() => "");
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    const error =
      parsed !== null && typeof parsed === "object" && "error" in parsed
        ? (parsed as { error?: Record<string, unknown> }).error
        : undefined;
    const message =
      typeof error?.message === "string" && error.message !== ""
        ? error.message
        : `HTTP ${response.status}${text === "" ? "" : `: ${text.slice(0, 300)}`}`;
    throw new GridlineApiError(scrub(message, token), response.status, {
      code: typeof error?.code === "string" ? error.code : null,
      param: typeof error?.param === "string" ? error.param : null,
      type: typeof error?.type === "string" ? error.type : null,
      reason:
        typeof error?.message === "string"
          ? scrub(error.message, token).trim().slice(0, 500) || null
          : null,
    });
  }

  async function json(response: Response): Promise<unknown> {
    const text = await response.text();
    if (text === "") return {};
    try {
      return JSON.parse(text);
    } catch {
      throw new GridlineApiError("The API answered with a body that is not JSON.", response.status);
    }
  }

  return Object.freeze({
    startDeadlineMs: config.startDeadlineMs,
    notLoggedInMessage: config.notLoggedInMessage,
    invalidKeyMessage: config.invalidKeyMessage,
    async get(path, query) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query ?? {}))
        if (value !== undefined) params.set(key, String(value));
      const suffix = params.size === 0 ? "" : `?${params.toString()}`;
      return json(await send(`${path}${suffix}`, (t) => ({ method: "GET", headers: headers(t) })));
    },
    async post(path, body, { headers: extra, ...options } = {}) {
      return json(
        await send(path, (t) => ({
          ...options,
          method: "POST",
          headers: headers(t, { "content-type": "application/json", ...extra }),
          body: JSON.stringify(body ?? {}),
        })),
      );
    },
    async patch(path, body) {
      return json(
        await send(path, (t) => ({
          method: "PATCH",
          headers: headers(t, { "content-type": "application/json" }),
          body: JSON.stringify(body),
        })),
      );
    },
    async postForm(path, form) {
      return json(await send(path, (t) => ({ method: "POST", headers: headers(t), body: form })));
    },
    async delete(path) {
      return json(await send(path, (t) => ({ method: "DELETE", headers: headers(t) })));
    },
    async getBytes(path) {
      const response = await send(path, (t) => ({ method: "GET", headers: headers(t) }));
      return new Uint8Array(await response.arrayBuffer());
    },
    async getMergedFileUrl(path) {
      const response = await send(path, (t) => ({
        method: "GET",
        headers: headers(t),
        redirect: "manual",
      }));
      await response.body?.cancel();
      if (response.status === 302) {
        const location = response.headers.get("location");
        let url: URL;
        try {
          url = new URL(location ?? "");
        } catch {
          throw new GridlineApiError("The API returned an invalid download URL.", 502);
        }
        if (url.protocol !== "https:" || url.username || url.password)
          throw new GridlineApiError("The API returned an invalid download URL.", 502);
        return { url: url.href, requires_authorization: false };
      }
      if (
        response.status === 200 &&
        response.headers.get("content-type")?.split(";")[0] === "application/yaml"
      )
        return { url: `${config.baseUrl}${path}`, requires_authorization: true };
      throw new GridlineApiError("The API returned an unexpected merged file response.", 502);
    },
  });
}
