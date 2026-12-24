import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClient, DEFAULT_BASE_URL, type FetchLike } from "./client.ts";
import {
  authUrlFromEnv,
  createLogin,
  LOGIN_TOOL_NAME,
  readTokenFile,
  type Session,
  tokenFilePath,
  writeTokenFile,
} from "./login.ts";
import { createServer, LOCAL_TOOLS } from "./server.ts";

const KEY = `gla_${"k".repeat(43)}`;
const OLD_KEY = `gla_${"o".repeat(43)}`;
const KEY_ID = "12345678-1234-1234-1234-123456789abc";
const ORIGIN = "https://gridlinegpu.com";
const root = mkdtempSync(join(tmpdir(), "gridline-mcp-login-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let folders = 0;
const freshFile = () => join(root, `f${++folders}`, "gridline", "python-token");
const POLL_SECONDS = 3;
const SETTLE_LIMIT_MS = 4_000;
const sleepUntilSettled = async (ms: number) => {
  if (ms === POLL_SECONDS * 1000) return;
  await new Promise((resolve) => setTimeout(resolve, SETTLE_LIMIT_MS));
  throw new Error(`the login attempt did not settle within ${SETTLE_LIMIT_MS} ms`);
};

type Call = {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
  auth: string | null;
};

function fakeAuth(
  options: {
    pendingPolls?: number;
    deny?: boolean;
    approvalUrl?: string;
    deviceStatus?: number;
    scopes?: string[];
  } = {},
) {
  const calls: Call[] = [];
  let polls = 0;
  const fetch: FetchLike = async (url, init = {}) => {
    const path = url.replace(`${ORIGIN}/api/cli-auth`, "");
    const headers = (init.headers ?? {}) as Record<string, string>;
    calls.push({
      method: String(init.method),
      path,
      body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      auth: headers.authorization ?? null,
    });
    if (path === "/device") {
      if (options.deviceStatus)
        return Response.json({ error: "rate_limited" }, { status: options.deviceStatus });
      return Response.json(
        {
          device_code: "gld_private",
          user_code: "62BF-4F54-ADA9-D152-92AE",
          verification_uri: `${ORIGIN}/cli/auth`,
          verification_uri_complete:
            options.approvalUrl ?? `${ORIGIN}/cli/auth?user_code=62BF-4F54-ADA9-D152-92AE`,
          expires_in: 600,
          interval: POLL_SECONDS,
        },
        { status: 201 },
      );
    }
    if (path === "/token") {
      polls += 1;
      if (options.deny) return Response.json({ error: "access_denied" }, { status: 400 });
      if (polls <= (options.pendingPolls ?? 1))
        return Response.json({ error: "authorization_pending" }, { status: 400 });
      return Response.json({
        access_token: "glm_private",
        token_type: "Bearer",
        scope: "read auth:write",
      });
    }
    if (path === "/automation-tokens" && init.method === "POST")
      return Response.json(
        {
          token: KEY,
          token_record: {
            id: KEY_ID,
            expires_at: "2099-02-18T00:00:00.000Z",
            scopes: options.scopes ?? ["read", "routing:write"],
          },
        },
        { status: 201 },
      );
    if (path === "/logout" || path === `/automation-tokens/${KEY_ID}`)
      return new Response(null, { status: 204 });
    throw new Error(`unexpected ${path}`);
  };
  return { calls, fetch };
}

function controller(fake: ReturnType<typeof fakeAuth>, session: Session, tokenFile = freshFile()) {
  const opened: string[] = [];
  const login = createLogin({
    authUrl: ORIGIN,
    tokenFile,
    session,
    fetch: fake.fetch,
    sleep: sleepUntilSettled,
    openBrowser: (url) => opened.push(url),
  });
  return { login, opened, tokenFile };
}

describe("token file", () => {
  test("shared path: GRIDLINE_API_TOKEN_FILE, else ~/.config/gridline/python-token", () => {
    expect(tokenFilePath({ GRIDLINE_API_TOKEN_FILE: "/x/key" })).toBe("/x/key");
    expect(tokenFilePath({})).toEndWith(join(".config", "gridline", "python-token"));
  });

  test("write is private and atomic; read refuses loose modes, non-keys and expired keys", async () => {
    const file = freshFile();
    await writeTokenFile(file, KEY, "2099-01-01T00:00:00Z");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(file, "..")).mode & 0o777).toBe(0o700);
    expect(readFileSync(`${file}.expires`, "utf8").trim()).toBe("2099-01-01T00:00:00Z");
    expect(readdirSync(join(file, "..")).sort()).toEqual(["python-token", "python-token.expires"]);
    expect(await readTokenFile(file)).toBe(KEY);
    expect(await readTokenFile(file, () => Date.parse("2100-01-01T00:00:00Z"))).toBeNull();
    chmodSync(file, 0o644);
    expect(await readTokenFile(file)).toBeNull();
    chmodSync(file, 0o600);
    writeFileSync(file, "not a key\n");
    expect(await readTokenFile(file)).toBeNull();
    expect(await readTokenFile(join(root, "missing"))).toBeNull();
    await writeTokenFile(file, OLD_KEY, "2099-01-01T00:00:00Z");
    expect(await readTokenFile(file)).toBe(OLD_KEY);
  });

  test("refuses a token folder others can read", async () => {
    const folder = join(root, "open");
    mkdirSync(folder, { mode: 0o755 });
    chmodSync(folder, 0o755);
    await expect(
      writeTokenFile(join(folder, "python-token"), KEY, "2099-01-01T00:00:00Z"),
    ).rejects.toThrow("mode 0700");
  });
});

describe("authUrlFromEnv", () => {
  test("https, or http on localhost; an origin only", () => {
    expect(authUrlFromEnv({})).toBe(ORIGIN);
    expect(authUrlFromEnv({ GRIDLINE_AUTH_URL: "http://localhost:3000/" })).toBe(
      "http://localhost:3000",
    );
    expect(authUrlFromEnv({ GRIDLINE_AUTH_URL: "http://gridlinegpu.com" })).toHaveProperty("error");
    expect(authUrlFromEnv({ GRIDLINE_AUTH_URL: "https://gridlinegpu.com/api" })).toHaveProperty(
      "error",
    );
    expect(authUrlFromEnv({ GRIDLINE_AUTH_URL: "nope" })).toHaveProperty("error");
  });
});

describe("login", () => {
  test("approve in the browser → private key file, session set, temporary session revoked", async () => {
    const fake = fakeAuth();
    const session: Session = { token: null, source: null };
    const { login, opened, tokenFile } = controller(fake, session);

    const first = await login.login({});
    expect(first).toMatchObject({
      status: "waiting_for_approval",
      verification_url: `${ORIGIN}/cli/auth?user_code=62BF-4F54-ADA9-D152-92AE`,
      user_code: "62BF-4F54-ADA9-D152-92AE",
    });
    expect(opened).toEqual([`${ORIGIN}/cli/auth?user_code=62BF-4F54-ADA9-D152-92AE`]);
    expect(fake.calls[0]?.body).toEqual({
      client_name: "Gridline MCP server",
      scopes: ["read", "auth:write"],
    });

    const second = await login.login({ wait_seconds: 5 });
    expect(second).toMatchObject({ status: "logged_in", token_file: tokenFile });
    expect(session).toEqual({ token: KEY, source: "login" });
    expect(readFileSync(tokenFile, "utf8").trim()).toBe(KEY);
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    const created = fake.calls.find((c) => c.path === "/automation-tokens");
    expect(created?.body).toEqual({
      name: "mcp-login",
      scopes: ["read", "routing:write"],
      expires_in_days: 90,
    });
    expect(created?.auth).toBe("Bearer glm_private");
    expect(fake.calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/logout",
      auth: "Bearer glm_private",
    });
    for (const answer of [first, second]) {
      expect(JSON.stringify(answer)).not.toContain(KEY);
      expect(JSON.stringify(answer)).not.toContain("glm_private");
      expect(JSON.stringify(answer)).not.toContain("gld_private");
    }
    const before = fake.calls.length;
    expect(await login.login({})).toMatchObject({ status: "logged_in" });
    expect(fake.calls).toHaveLength(before);
  });

  test("already logged in: no request; force starts a new approval", async () => {
    const fake = fakeAuth();
    const { login } = controller(fake, { token: OLD_KEY, source: "file" });
    expect(await login.login({})).toMatchObject({ status: "logged_in", source: "file" });
    expect(fake.calls).toHaveLength(0);
    expect(await login.login({ force: true })).toMatchObject({ status: "waiting_for_approval" });
  });

  test("a denial is reported once, then the next call starts over", async () => {
    const fake = fakeAuth({ deny: true });
    const session: Session = { token: null, source: null };
    const { login, tokenFile } = controller(fake, session);
    await login.login({});
    expect(await login.login({})).toMatchObject({
      status: "failed",
      error: { code: "access_denied" },
    });
    expect(session.token).toBeNull();
    expect(() => statSync(tokenFile)).toThrow();
    expect(await login.login({})).toMatchObject({ status: "waiting_for_approval" });
  });

  test("an approval page on another origin is refused and never opened", async () => {
    const fake = fakeAuth({
      approvalUrl: "https://evil.example/cli/auth?user_code=62BF-4F54-ADA9-D152-92AE",
    });
    const { login, opened } = controller(fake, { token: null, source: null });
    expect(await login.login({})).toMatchObject({
      status: "failed",
      error: { code: "remote_contract_invalid" },
    });
    expect(opened).toEqual([]);
    expect(fake.calls.map((c) => c.path)).toEqual(["/device"]);
  });

  test("rate limited start says so", async () => {
    const { login } = controller(fakeAuth({ deviceStatus: 429 }), { token: null, source: null });
    const answer = await login.login({});
    expect(answer).toMatchObject({ status: "failed", error: { code: "rate_limited" } });
    expect(JSON.stringify(answer)).toContain("Too many login attempts");
  });

  test("a key with unexpected scopes is revoked and never saved", async () => {
    const fake = fakeAuth({ scopes: ["read", "routing:write", "auth:write"] });
    const session: Session = { token: null, source: null };
    const { login, tokenFile } = controller(fake, session);
    await login.login({});
    expect(await login.login({})).toMatchObject({
      status: "failed",
      error: { code: "remote_contract_invalid" },
    });
    expect(
      fake.calls.some((c) => c.method === "DELETE" && c.path === `/automation-tokens/${KEY_ID}`),
    ).toBe(true);
    expect(fake.calls.at(-1)?.path).toBe("/logout");
    expect(session.token).toBeNull();
    expect(() => statSync(tokenFile)).toThrow();
  });
});

describe("login over the protocol", () => {
  test("the login tool is listed beside every API tool; API tools answer not_logged_in until it runs", async () => {
    const fake = fakeAuth();
    const session: Session = { token: null, source: null };
    let apiCalls = 0;
    const api = createClient({
      token: () => session.token,
      baseUrl: DEFAULT_BASE_URL,
      fetch: async () => {
        apiCalls += 1;
        return Response.json({ object: "list", data: [] });
      },
    });
    const { login } = controller(fake, session);
    const server = createServer(api, login);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [...LOCAL_TOOLS.map((t) => t.name), LOGIN_TOOL_NAME].sort(),
    );
    expect(client.getInstructions()).toContain("not_logged_in");

    const refused = await client.callTool({ name: "list_models", arguments: {} });
    expect(refused.isError).toBe(true);
    expect((refused.content as Array<{ text: string }>)[0]?.text).toContain("not_logged_in");
    expect(apiCalls).toBe(0);

    const started = await client.callTool({ name: LOGIN_TOOL_NAME, arguments: {} });
    expect(
      JSON.parse((started.content as Array<{ text: string }>)[0]?.text ?? "{}").user_code,
    ).toBe("62BF-4F54-ADA9-D152-92AE");
    const done = await client.callTool({ name: LOGIN_TOOL_NAME, arguments: { wait_seconds: 1 } });
    expect((done.content as Array<{ text: string }>)[0]?.text).toContain("logged_in");
    expect((done.content as Array<{ text: string }>)[0]?.text).not.toContain(KEY);

    const listed = await client.callTool({ name: "list_models", arguments: {} });
    expect(listed.isError).toBeFalsy();
    expect(apiCalls).toBe(1);
    await client.close();
  });
});
