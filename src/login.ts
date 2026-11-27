import { spawn } from "node:child_process";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { FetchLike } from "./client.ts";
import { MCP_VERSION } from "./version.ts";

export const TOKEN_FILE_ENV = "GRIDLINE_API_TOKEN_FILE";
export const AUTH_URL_ENV = "GRIDLINE_AUTH_URL";
export const DEFAULT_AUTH_URL = "https://gridlinegpu.com";
export const LOGIN_TOOL_NAME = "login";
export const LOGIN_TOKEN_DAYS = 90;
const AUTH_PATH = "/api/cli-auth";
const CLIENT_NAME = "Gridline MCP server";
const KEY = /^gla_[A-Za-z0-9_-]{43}$/;
const MAX_WAIT_SECONDS = 120;

type Env = Readonly<Record<string, string | undefined>>;

export function tokenFilePath(env: Env): string {
  const configured = env[TOKEN_FILE_ENV]?.trim();
  if (configured)
    return resolve(configured.startsWith("~/") ? join(homedir(), configured.slice(2)) : configured);
  return join(homedir(), ".config", "gridline", "python-token");
}

export function authUrlFromEnv(env: Env): string | { error: string } {
  const raw = (env[AUTH_URL_ENV]?.trim() || DEFAULT_AUTH_URL).replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { error: `${AUTH_URL_ENV} is not a URL.` };
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local))
    return { error: `${AUTH_URL_ENV} must be an https URL.` };
  if (url.pathname !== "/" || url.search !== "" || url.username !== "" || url.password !== "")
    return { error: `${AUTH_URL_ENV} must be an origin, like ${DEFAULT_AUTH_URL}.` };
  return url.origin;
}

async function recordedExpiry(path: string): Promise<number | null> {
  try {
    const text = (await readFile(`${path}.expires`, "utf8")).slice(0, 64).trim();
    const ms = Date.parse(text);
    return /^\d{4}-\d{2}-\d{2}T/.test(text) && Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

export async function readTokenFile(
  path: string,
  now: () => number = Date.now,
): Promise<string | null> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 256) return null;
    const token = (await readFile(path, "utf8")).trim();
    if (!KEY.test(token)) return null;
    const expires = await recordedExpiry(path);
    return expires !== null && expires <= now() ? null : token;
  } catch {
    return null;
  }
}

export async function writeTokenFile(
  path: string,
  token: string,
  expiresAt: string,
): Promise<void> {
  const folder = dirname(path);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const info = await lstat(folder);
  const uid = typeof process.getuid === "function" ? process.getuid() : info.uid;
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0)
    throw new LoginError(
      "token_directory_invalid",
      `${folder} must be a folder you own with mode 0700.`,
    );
  const existing = await lstat(path).catch(() => null);
  if (existing !== null && !existing.isFile())
    throw new LoginError("token_file_invalid", `${path} is not a regular file.`);
  const staging = join(folder, `.${basename(path)}.login-${process.pid}`);
  const write = async (target: string, text: string) => {
    await rm(target, { force: true });
    const handle = await open(target, "wx", 0o600);
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
  };
  try {
    await write(staging, `${token}\n`);
    await write(`${staging}.expires`, `${expiresAt}\n`);
    await rename(staging, path);
    await rename(`${staging}.expires`, `${path}.expires`);
  } finally {
    await rm(staging, { force: true });
    await rm(`${staging}.expires`, { force: true });
  }
}

export class LoginError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "LoginError";
    this.code = code;
  }
}

export type Session = { token: string | null; source: "env" | "file" | "login" | null };

export type LoginOptions = Readonly<{
  authUrl: string;
  tokenFile: string;
  session: Session;
  fetch: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  openBrowser?: (url: string) => void;
}>;

type Pending = {
  verificationUrl: string;
  userCode: string;
  expiresAt: number;
  done: Promise<void>;
  outcome: { ok: true; expiresAt: string } | { ok: false; code: string; message: string } | null;
};

export type LoginController = Readonly<{
  login(args: { force?: boolean; wait_seconds?: number }): Promise<Record<string, unknown>>;
}>;

export function systemOpenBrowser(url: string): void {
  const command =
    process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : null;
  if (command === null) return;
  try {
    const child = spawn(command, [url], { detached: true, stdio: "ignore" });
    (child as unknown as { once(event: "error", listener: () => void): void }).once(
      "error",
      () => {},
    );
    child.unref();
  } catch {}
}

export function createLogin(options: LoginOptions): LoginController {
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = options.now ?? Date.now;
  const origin = new URL(options.authUrl).origin;
  let pending: Pending | null = null;

  async function request(
    method: string,
    path: string,
    body?: unknown,
    accessToken?: string,
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const headers: Record<string, string> = {
      accept: "application/json",
      "user-agent": `gridline-mcp/${MCP_VERSION}`,
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (accessToken) headers.authorization = `Bearer ${accessToken}`;
    let response: Response;
    try {
      response = await options.fetch(`${origin}${AUTH_PATH}${path}`, {
        method,
        headers,
        redirect: "manual",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new LoginError("network_error", `Could not reach ${origin}.`);
    }
    const text = await response.text().catch(() => "");
    let json: Record<string, unknown> = {};
    try {
      const parsed: unknown = text === "" ? {} : JSON.parse(text.slice(0, 65_536));
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed))
        json = parsed as Record<string, unknown>;
    } catch {
      json = {};
    }
    return { status: response.status, json };
  }

  const refusal = (json: Record<string, unknown>, fallback: string) =>
    typeof json.error === "string" ? json.error : fallback;

  async function finish(
    deviceCode: string,
    interval: number,
    deadline: number,
  ): Promise<Pending["outcome"]> {
    let wait = interval;
    let accessToken: string | null = null;
    while (now() < deadline) {
      await sleep(wait * 1000);
      const answer = await request("POST", "/token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: deviceCode,
      });
      if (answer.status >= 400) {
        const code = refusal(answer.json, "auth_http_error");
        if (code === "authorization_pending") continue;
        if (code === "slow_down") {
          wait = Math.min(wait + 5, 30);
          continue;
        }
        if (code === "access_denied")
          return { ok: false, code, message: "The person denied the request in the browser." };
        if (code === "expired_token")
          return { ok: false, code, message: "The approval code expired. Call login again." };
        return { ok: false, code, message: `Login failed (${code}).` };
      }
      const token = answer.json.access_token;
      const scope = answer.json.scope;
      if (
        typeof token !== "string" ||
        !token.startsWith("glm_") ||
        typeof scope !== "string" ||
        !scope.split(" ").includes("auth:write")
      ) {
        if (typeof token === "string" && token.startsWith("glm_"))
          await request("POST", "/logout", undefined, token).catch(() => {});
        return { ok: false, code: "remote_contract_invalid", message: "Unexpected login answer." };
      }
      accessToken = token;
      break;
    }
    if (accessToken === null)
      return {
        ok: false,
        code: "expired_token",
        message: "The approval code expired. Call login again.",
      };
    try {
      const created = await request(
        "POST",
        "/automation-tokens",
        {
          name: "mcp-login",
          scopes: ["read", "routing:write"],
          expires_in_days: LOGIN_TOKEN_DAYS,
        },
        accessToken,
      );
      if (created.status >= 400)
        return {
          ok: false,
          code: refusal(created.json, "auth_http_error"),
          message: `The API key could not be created (${refusal(created.json, "auth_http_error")}).`,
        };
      const key = created.json.token;
      const record = created.json.token_record as Record<string, unknown> | undefined;
      const scopes = record?.scopes;
      const valid =
        typeof key === "string" &&
        KEY.test(key) &&
        typeof record?.id === "string" &&
        typeof record.expires_at === "string" &&
        Array.isArray(scopes) &&
        scopes.length === 2 &&
        scopes[0] === "read" &&
        scopes[1] === "routing:write";
      if (!valid) {
        if (typeof record?.id === "string")
          await request(
            "DELETE",
            `/automation-tokens/${encodeURIComponent(record.id)}`,
            undefined,
            accessToken,
          ).catch(() => {});
        return {
          ok: false,
          code: "remote_contract_invalid",
          message: "Unexpected API key answer.",
        };
      }
      try {
        await writeTokenFile(options.tokenFile, key as string, record!.expires_at as string);
      } catch (error) {
        await request(
          "DELETE",
          `/automation-tokens/${encodeURIComponent(record!.id as string)}`,
          undefined,
          accessToken,
        ).catch(() => {});
        const code = error instanceof LoginError ? error.code : "token_file_write_failed";
        const message =
          error instanceof LoginError ? error.message : `Could not write ${options.tokenFile}.`;
        return { ok: false, code, message };
      }
      options.session.token = key as string;
      options.session.source = "login";
      return { ok: true, expiresAt: record!.expires_at as string };
    } finally {
      await request("POST", "/logout", undefined, accessToken).catch(() => {});
    }
  }

  function status(state: Pending): Record<string, unknown> {
    if (state.outcome?.ok)
      return {
        status: "logged_in",
        token_file: options.tokenFile,
        expires_at: state.outcome.expiresAt,
        message:
          "Logged in. Gridline tools now use the new API key; it is saved privately for the Python SDK too.",
      };
    if (state.outcome && !state.outcome.ok)
      return {
        status: "failed",
        error: { code: state.outcome.code, message: state.outcome.message },
      };
    return {
      status: "waiting_for_approval",
      verification_url: state.verificationUrl,
      user_code: state.userCode,
      expires_in_seconds: Math.max(0, Math.round((state.expiresAt - now()) / 1000)),
      message:
        "Ask the user to open verification_url, sign in (or sign up) to Gridline, check that the page shows user_code, and click Approve. Then call login again (it waits up to wait_seconds for the approval).",
    };
  }

  return Object.freeze({
    async login(args: { force?: boolean; wait_seconds?: number }) {
      if (options.session.token !== null && args.force !== true && pending?.outcome?.ok !== true)
        return {
          status: "logged_in",
          source: options.session.source,
          ...(options.session.source === "env" ? {} : { token_file: options.tokenFile }),
          message: "Already logged in. Pass force: true to approve a new API key.",
        };
      const live = pending !== null && pending.outcome === null && pending.expiresAt > now();
      if (pending !== null && (live || (pending.outcome !== null && args.force !== true))) {
        const state = pending;
        const seconds = Math.min(Math.max(args.wait_seconds ?? 30, 0), MAX_WAIT_SECONDS);
        if (state.outcome === null && seconds > 0)
          await Promise.race([state.done, sleep(seconds * 1000)]);
        const answer = status(state);
        if (state.outcome !== null && !state.outcome.ok) pending = null;
        return answer;
      }

      let started: { status: number; json: Record<string, unknown> };
      try {
        started = await request("POST", "/device", {
          client_name: CLIENT_NAME,
          scopes: ["read", "auth:write"],
        });
      } catch (error) {
        const code = error instanceof LoginError ? error.code : "network_error";
        return { status: "failed", error: { code, message: (error as Error).message } };
      }
      if (started.status >= 400)
        return {
          status: "failed",
          error: {
            code: refusal(started.json, "auth_http_error"),
            message:
              started.status === 429
                ? "Too many login attempts from this network. Wait a few minutes and retry."
                : `Login could not start (HTTP ${started.status}).`,
          },
        };
      const { device_code, user_code, verification_uri_complete, expires_in, interval } =
        started.json;
      let approvalUrl: URL | null = null;
      try {
        approvalUrl =
          typeof verification_uri_complete === "string" ? new URL(verification_uri_complete) : null;
      } catch {
        approvalUrl = null;
      }
      if (
        typeof device_code !== "string" ||
        !device_code.startsWith("gld_") ||
        typeof user_code !== "string" ||
        !/^[A-Z0-9]{4}(?:-[A-Z0-9]{4}){1,7}$/.test(user_code) ||
        approvalUrl === null ||
        approvalUrl.origin !== origin ||
        approvalUrl.username !== "" ||
        typeof expires_in !== "number" ||
        !Number.isInteger(expires_in) ||
        expires_in < 1 ||
        typeof interval !== "number" ||
        !Number.isInteger(interval) ||
        interval < 1
      )
        return {
          status: "failed",
          error: { code: "remote_contract_invalid", message: "Unexpected login answer." },
        };
      const expiresAt = now() + Math.min(expires_in, 600) * 1000;
      const state: Pending = {
        verificationUrl: approvalUrl.toString(),
        userCode: user_code,
        expiresAt,
        outcome: null,
        done: Promise.resolve(),
      };
      state.done = finish(device_code, Math.min(interval, 10), expiresAt)
        .catch((error: unknown) => ({
          ok: false as const,
          code: error instanceof LoginError ? error.code : "login_failed",
          message: error instanceof Error ? error.message : "Login failed.",
        }))
        .then((outcome) => {
          state.outcome = outcome;
        });
      pending = state;
      try {
        (options.openBrowser ?? systemOpenBrowser)(state.verificationUrl);
      } catch {}
      return status(state);
    },
  });
}
