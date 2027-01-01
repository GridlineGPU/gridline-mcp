import { spawn } from "node:child_process";
import { constants } from "node:fs";
import files, { lstat, mkdir, open, readFile, rm, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type FetchLike, TOKEN_ENV } from "./client.ts";
import { MCP_VERSION } from "./version.ts";

export const TOKEN_FILE_ENV = "GRIDLINE_API_TOKEN_FILE";
export const AUTH_URL_ENV = "GRIDLINE_AUTH_URL";
export const DEFAULT_AUTH_URL = "https://basegrad.com";
export const LOGIN_TOOL_NAME = "login";
export const LOGIN_TOKEN_DAYS = 90;
const AUTH_PATH = "/api/cli-auth";
const CLIENT_NAME = "Gridline MCP server";
const KEY = /^gla_[A-Za-z0-9_-]{43}$/;
const MAX_WAIT_SECONDS = 120;

type Env = Readonly<Record<string, string | undefined>>;

const lockPath = (path: string) => join(dirname(path), `.${basename(path)}.changing`);

async function waitForUpdate(path: string, attempt: number): Promise<void> {
  if (attempt >= 50)
    throw new LoginError(
      "token_file_busy",
      `A login or sign-out may still be changing ${path}. Wait for it to finish. If the file stays locked, set ${TOKEN_FILE_ENV} to a different path and restart the server.`,
    );
  await delay(10);
}

async function updating(path: string): Promise<boolean> {
  try {
    await lstat(lockPath(path));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

async function waitForFiles(path: string): Promise<void> {
  for (let attempt = 0; await updating(path); attempt++) await waitForUpdate(path, attempt);
}

export function tokenFilePath(env: Env): string {
  const configured = env.BASEGRAD_API_TOKEN_FILE?.trim() || env[TOKEN_FILE_ENV]?.trim();
  if (configured)
    return resolve(configured.startsWith("~/") ? join(homedir(), configured.slice(2)) : configured);
  return join(homedir(), ".config", "gridline", "python-token");
}

export function authUrlFromEnv(env: Env): string | { error: string } {
  const setting = env.BASEGRAD_AUTH_URL?.trim() ? "BASEGRAD_AUTH_URL" : AUTH_URL_ENV;
  const raw = (env[setting]?.trim() || DEFAULT_AUTH_URL).replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { error: `${setting} is not a URL.` };
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local))
    return { error: `${setting} must be an https URL.` };
  if (url.pathname !== "/" || url.search !== "" || url.username !== "" || url.password !== "")
    return { error: `${setting} must be an origin, like ${DEFAULT_AUTH_URL}.` };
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
    await waitForFiles(path);
    const info = await lstat(path);
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 256) return null;
    const token = (await readFile(path, "utf8")).trim();
    if (!KEY.test(token)) return null;
    const expires = await recordedExpiry(path);
    const latest = await lstat(path);
    if (latest.ino !== info.ino || latest.dev !== info.dev || (await updating(path))) return null;
    return expires !== null && expires <= now() ? null : token;
  } catch {
    return null;
  }
}

function leftAlone(path: string, why: string): LoginError {
  return new LoginError(
    "token_file_invalid",
    `${path} ${why}, so it was left alone and no new key was saved. Move it and try again, or set ${TOKEN_FILE_ENV} in this server's settings to another path, such as ~/.config/gridline/mcp-token, and restart the server.`,
  );
}

async function checkFolder(folder: string): Promise<void> {
  const info = await lstat(folder);
  const uid = typeof process.getuid === "function" ? process.getuid() : info.uid;
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0)
    throw new LoginError(
      "token_directory_invalid",
      `${folder} must be a folder you own with mode 0700.`,
    );
}

const EXPIRY = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,12})?(?:Z|[+-]\d{2}:\d{2})$/;

function validExpiry(text: string): boolean {
  if (text === "") return true;
  if (!EXPIRY.test(text) || !Number.isFinite(Date.parse(text))) return false;
  const date = text.slice(0, 10);
  return new Date(date).toISOString().startsWith(date);
}

async function savedText(path: string, kind: "key" | "expiry"): Promise<string | null> {
  const missing = (error: { code?: unknown }) => {
    if (error.code !== "ENOENT") throw leftAlone(path, "can't be read");
    return null;
  };
  const info = await lstat(path).catch(missing);
  if (info === null) return null;
  if (!info.isFile()) throw leftAlone(path, "is not a regular file");
  const why = kind === "key" ? "doesn't hold a Gridline key" : "doesn't hold a key's expiry date";
  if (info.size > (kind === "key" ? 256 : 64)) throw leftAlone(path, why);
  const text = (await readFile(path, "utf8").catch(missing))?.trim();
  if (text === undefined) return null;
  const valid = kind === "key" ? KEY.test(text) : validExpiry(text);
  if (!valid) throw leftAlone(path, why);
  return text;
}

export async function checkTokenFile(path: string): Promise<void> {
  await waitForFiles(path);
  await savedText(path, "key");
  await savedText(`${path}.expires`, "expiry");
  const folder = dirname(path);
  if ((await lstat(folder).catch(() => null)) !== null) await checkFolder(folder);
}

async function changingFiles(
  path: string,
  update: (folder: string) => Promise<void>,
): Promise<void> {
  const folder = dirname(path);
  await checkFolder(folder);
  const lock = lockPath(path);
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await waitForUpdate(path, attempt);
    }
  }
  try {
    await update(lock);
  } finally {
    await rmdir(lock).catch(() => {});
  }
}

export async function forgetKeyFiles(path: string, key: string): Promise<void> {
  if (!(await lstat(dirname(path)).catch(() => null))) return;
  await changingFiles(path, async () => {
    const held = await savedText(path, "key").catch(() => undefined);
    if (held !== null && held !== key) return;
    if (held === key) await rm(path, { force: true });
    const expires = `${path}.expires`;
    if ((await savedText(expires, "expiry").catch(() => null)) !== null)
      await rm(expires, { force: true });
  });
}

async function emptyKeyFile(path: string, key: string): Promise<"absent" | "emptied" | "kept"> {
  const flags = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const held = await open(path, constants.O_RDONLY | flags).catch(() => null);
  let state: "absent" | "emptied" | "kept" = "absent";
  if (held === null) return state;
  try {
    const info = await held.stat();
    if (!info.isFile() || info.size > 256 || (await held.readFile("utf8")).trim() !== key)
      return state;
    state = "kept";
    const uid = typeof process.getuid === "function" ? process.getuid() : info.uid;
    if (info.uid !== uid || (info.mode & 0o077) !== 0) return state;
    await held.chmod(0o600);
    const file = await open(path, constants.O_WRONLY | flags);
    try {
      const latest = await file.stat();
      const same = latest.ino === info.ino && latest.dev === info.dev;
      if (same) await file.truncate(0);
      state = same ? "emptied" : "absent";
    } finally {
      await file.close();
    }
  } catch {
  } finally {
    await held.close();
  }
  return state;
}

export async function keyFileLeft(path: string, key: string): Promise<string | null> {
  const state = await emptyKeyFile(path, key);
  if (state === "absent") return null;
  const expires = `${path}.expires`;
  const dated = (await savedText(expires, "expiry").catch(() => null)) !== null;
  const left = `Left on disk: ${path} (${state === "emptied" ? "empty" : "still holds the revoked key"})${dated ? ` and ${expires} (the key's old expiry date)` : ""}. Delete ${dated ? "both" : "it"}`;
  return state === "emptied"
    ? `It was emptied instead, so this server can't load the key again. ${left} before you log in again.`
    : `${left}, or this server may load the key again.`;
}

export async function fileVersion(path: string): Promise<string | null> {
  try {
    const info = await lstat(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

export async function writeTokenFile(
  path: string,
  token: string,
  expiresAt: string,
  force = false,
  replaces: string | null = null,
  expected?: string | null,
): Promise<void> {
  const folder = dirname(path);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await changingFiles(path, async (lock) => {
    if (!validExpiry(expiresAt)) throw new Error("invalid_expiry");
    const held = force ? null : await savedText(path, "key");
    if (
      (replaces !== null && held !== null && held !== replaces) ||
      (expected !== undefined && (await fileVersion(path)) !== expected)
    )
      throw new LoginError(
        "token_file_changed",
        `${path} changed during login, so it was left alone and the new key was not saved. Restart the server to use what the file holds, or call login with force: true to replace it.`,
      );
    const staging = join(folder, `.${basename(path)}.login-${process.pid}`);
    const expires = `${path}.expires`;
    const backup = join(lock, "previous");
    const created = new Set<string>();
    const write = async (target: string, text: string) => {
      const handle = await open(target, "wx", 0o600);
      created.add(target);
      try {
        await handle.writeFile(text, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
    };
    const install = async (source: string, target: string, exists: boolean) => {
      if (exists) {
        await files.rename(source, target);
        created.delete(source);
      } else {
        await files.link(source, target);
      }
    };
    try {
      await write(staging, `${token}\n`);
      await write(`${staging}.expires`, `${expiresAt}\n`);
      const previous = await savedText(expires, "expiry");
      if (previous !== null) {
        await files.link(expires, backup);
        created.add(backup);
      }
      await install(`${staging}.expires`, expires, previous !== null);
      try {
        const existing = await lstat(path).catch(() => null);
        if (existing !== null && !existing.isFile()) throw leftAlone(path, "is not a regular file");
        await install(staging, path, force ? existing !== null : held !== null);
      } catch (error) {
        if ((await savedText(expires, "expiry").catch(() => null)) === expiresAt) {
          if (previous === null) await rm(expires, { force: true });
          else {
            created.delete(backup);
            await files.rename(backup, expires);
          }
        }
        throw error;
      }
    } finally {
      for (const target of created) await rm(target, { force: true }).catch(() => {});
    }
  });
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
  apiUrl: string;
  tokenFile: string;
  session: Session;
  fetch: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  openBrowser?: (url: string) => void;
}>;

type Pending = {
  expected: string | null;
  replaces: string | null;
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
  const apiOrigin = new URL(options.apiUrl).origin;
  const productionPair =
    ["https://gridlinegpu.com", DEFAULT_AUTH_URL, "https://www.basegrad.com"].includes(origin) &&
    ["https://api.gridlinegpu.com", "https://api.basegrad.com"].includes(apiOrigin);
  const sameSite = productionPair || [origin, origin.replace("://", "://api.")].includes(apiOrigin);
  let pending: Pending | null = null;

  async function keyStatus(key: string): Promise<number> {
    try {
      const response = await options.fetch(`${options.apiUrl}/models`, {
        headers: { authorization: `Bearer ${key}`, "user-agent": `gridline-mcp/${MCP_VERSION}` },
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
      response.body?.cancel().catch(() => {});
      return response.status;
    } catch {
      return 0;
    }
  }

  async function request(
    method: string,
    path: string,
    body?: unknown,
    accessToken?: string,
    signal?: AbortSignal,
  ): Promise<{
    status: number;
    json: Record<string, unknown>;
    cut: boolean;
    retryAfterMs: number;
  }> {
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
        ...(signal === undefined ? {} : { signal }),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new LoginError("network_error", `Could not reach ${origin}.`);
    }
    let cut = false;
    const text = await response.text().catch(() => {
      cut = true;
      return "";
    });
    let json: Record<string, unknown> = {};
    try {
      const parsed: unknown = text === "" ? {} : JSON.parse(text.slice(0, 65_536));
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed))
        json = parsed as Record<string, unknown>;
    } catch {
      json = {};
    }
    const after = response.headers.get("retry-after") ?? "";
    const retryAfterMs = /^\d+$/.test(after) ? Number(after) * 1000 : 0;
    return { status: response.status, json, cut, retryAfterMs };
  }

  const refusal = (json: Record<string, unknown>, fallback: string) =>
    typeof json.error === "string" ? json.error : fallback;

  function explain(code: string, fallback: string, keys = "two keys"): string {
    if (code === "session_limit_reached")
      return `Your account has too many active keys and sessions. Revoke ${keys} you no longer use at ${origin}/dashboard/tokens, then call login again.`;
    if (code === "rate_limited")
      return "Too many tries. Wait a few minutes, then call login again.";
    if (code === "temporarily_unavailable")
      return "Gridline's server had a problem. Wait a minute, then call login again.";
    return fallback;
  }

  async function finish(
    deviceCode: string,
    interval: number,
    deadline: number,
    replaces: string | null,
    force: boolean,
    expected: string | null,
  ): Promise<Pending["outcome"]> {
    let wait = interval * 1000;
    let pause = wait;
    let fault: string | null = null;
    let accessToken: string | null = null;
    while (now() + pause < deadline) {
      await sleep(pause);
      if (now() >= deadline) break;
      const answer = await request(
        "POST",
        "/token",
        {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: deviceCode,
        },
        undefined,
        AbortSignal.timeout(30_000),
      ).catch(() => null);
      if (answer?.json.error === "slow_down") wait += 5_000;
      pause = Math.max(wait, answer?.retryAfterMs ?? 0);
      if (answer === null || answer.cut) {
        fault = `could not reach ${origin}`;
        continue;
      }
      if (answer.status >= 400) {
        const code = refusal(answer.json, "auth_http_error");
        if (code === "authorization_pending" || code === "slow_down") {
          fault = null;
          continue;
        }
        if (code === "access_denied")
          return { ok: false, code, message: "The person denied the request in the browser." };
        if (code === "expired_token")
          return { ok: false, code, message: "The approval code expired. Call login again." };
        if (code === "invalid_grant")
          return {
            ok: false,
            code,
            message:
              "The login code has expired or was already used. Call login again for a new code.",
          };
        if (code !== "session_limit_reached" && (answer.status === 429 || answer.status >= 500)) {
          fault = `${origin} answered HTTP ${answer.status}`;
          continue;
        }
        return { ok: false, code, message: explain(code, `Login failed (${code}).`) };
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
    if (accessToken === null) {
      await sleep(Math.max(0, deadline - now()));
      return {
        ok: false,
        code: "expired_token",
        message:
          fault === null
            ? "The approval code expired. Call login again."
            : `The approval code expired. The last check for the approval failed: ${fault}. Wait a minute, then call login again for a new code.`,
      };
    }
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
      if (created.status >= 400) {
        const code = refusal(created.json, "auth_http_error");
        return {
          ok: false,
          code,
          message: explain(code, `The API key could not be created (${code}).`, "one key"),
        };
      }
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
        await writeTokenFile(
          options.tokenFile,
          key as string,
          record!.expires_at as string,
          force,
          replaces,
          expected,
        );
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
      const stateAtStart = pending;
      const changed =
        options.session.token !== null &&
        stateAtStart !== null &&
        !stateAtStart.outcome?.ok &&
        (stateAtStart.outcome?.code === "token_file_changed" ||
          (await fileVersion(options.tokenFile).catch(() => undefined)) !== stateAtStart.expected);
      const key = args.force === true || changed ? null : options.session.token;
      let replaces = key !== null && pending?.replaces === key ? key : null;
      let unchecked: string | null = null;
      if (key !== null && replaces === null && sameSite) {
        const status = await keyStatus(key);
        if (status === 401) {
          if (options.session.source === "env")
            return {
              status: "failed",
              error: {
                code: "env_key_refused",
                message: `The configured key was refused at ${apiOrigin}. A nonblank BASEGRAD_TOKEN takes precedence, so login ignores ${TOKEN_ENV} when both are set. Replace the active key or clear both settings for browser login, then restart the server.`,
              },
            };
          replaces = key;
          if (options.session.token === key && pending?.outcome?.ok === true) pending = null;
        } else if (status !== 200)
          unchecked = `Kept the current key, but could not check that it still works: ${status === 0 ? `could not reach ${apiOrigin}` : `${apiOrigin} answered HTTP ${status}`}. Try again later, or pass force: true to approve a new API key.`;
      }
      if (
        key !== null &&
        replaces === null &&
        (unchecked !== null || pending?.outcome?.ok !== true)
      )
        return {
          status: "logged_in",
          source: options.session.source,
          ...(options.session.source === "env" ? {} : { token_file: options.tokenFile }),
          message: unchecked ?? "Already logged in. Pass force: true to approve a new API key.",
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

      const force = args.force === true;
      let expected: string | null;
      let started: { status: number; json: Record<string, unknown> };
      try {
        expected = await fileVersion(options.tokenFile);
        if (!force) await checkTokenFile(options.tokenFile);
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
                : explain(
                    refusal(started.json, ""),
                    `Login could not start (HTTP ${started.status}).`,
                  ),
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
        expected,
        replaces,
        verificationUrl: approvalUrl.toString(),
        userCode: user_code,
        expiresAt,
        outcome: null,
        done: Promise.resolve(),
      };
      state.done = finish(device_code, interval, expiresAt, replaces, force, expected)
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
