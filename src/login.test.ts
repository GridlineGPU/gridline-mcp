import { afterAll, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import files from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { configFromEnv, createClient, DEFAULT_BASE_URL, type FetchLike } from "./client.ts";
import {
  authUrlFromEnv,
  checkTokenFile,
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

const until = async (settled: () => boolean) => {
  for (const end = Date.now() + SETTLE_LIMIT_MS; !settled() && Date.now() < end; )
    await Bun.sleep(5);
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
    approval?: Promise<void>;
    deny?: boolean;
    approvalUrl?: string;
    origin?: string;
    deviceStatus?: number;
    scopes?: string[];
    check?: () => Response;
    refuse?: Record<string, Response>;
    interval?: number;
  } = {},
) {
  const origin = options.origin ?? ORIGIN;
  const calls: Call[] = [];
  const checks: Array<Record<string, unknown>> = [];
  let polls = 0;
  const fetch: FetchLike = async (url, init = {}) => {
    if (new URL(url).pathname === "/openai/v1/models") {
      const { authorization } = init.headers as Record<string, string>;
      const limited = init.signal instanceof AbortSignal;
      checks.push({ url, auth: authorization, redirect: init.redirect, limited });
      return options.check?.() ?? Response.json({ object: "list", data: [] });
    }
    const path = url.replace(`${origin}/api/cli-auth`, "");
    const headers = (init.headers ?? {}) as Record<string, string>;
    calls.push({
      method: String(init.method),
      path,
      body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      auth: headers.authorization ?? null,
    });
    const refusal = options.refuse?.[path];
    if (refusal) return refusal;
    if (path === "/device") {
      if (options.deviceStatus)
        return Response.json({ error: "rate_limited" }, { status: options.deviceStatus });
      return Response.json(
        {
          device_code: "gld_private",
          user_code: "62BF-4F54-ADA9-D152-92AE",
          verification_uri: `${origin}/cli/auth`,
          verification_uri_complete:
            options.approvalUrl ?? `${origin}/cli/auth?user_code=62BF-4F54-ADA9-D152-92AE`,
          expires_in: 600,
          interval: options.interval ?? POLL_SECONDS,
        },
        { status: 201 },
      );
    }
    if (path === "/token") {
      polls += 1;
      if (options.deny) return Response.json({ error: "access_denied" }, { status: 400 });
      if (polls <= (options.pendingPolls ?? 1))
        return Response.json({ error: "authorization_pending" }, { status: 400 });
      if (options.approval) await options.approval;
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
  return { calls, checks, fetch };
}

function controller(
  fake: ReturnType<typeof fakeAuth>,
  session: Session,
  tokenFile = freshFile(),
  site: { authUrl?: string; apiUrl?: string } = {},
) {
  const opened: string[] = [];
  const login = createLogin({
    authUrl: ORIGIN,
    apiUrl: DEFAULT_BASE_URL,
    ...site,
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
    await expect(writeTokenFile(file, OLD_KEY, "2099-01-01T00:00:00Z")).rejects.toThrow(
      "left alone",
    );
    expect(readFileSync(file, "utf8")).toBe("not a key\n");
    await writeTokenFile(file, OLD_KEY, "2099-01-01T00:00:00Z", true);
    expect(await readTokenFile(file)).toBe(OLD_KEY);
  });

  for (const suffix of ["", ".expires"]) {
    test(`a failed replacement of python-token${suffix} preserves the previous pair`, async () => {
      const file = freshFile();
      const expires = "2099-01-01T00:00:00Z";
      await writeTokenFile(file, OLD_KEY, expires);
      const rename = files.rename;
      const block = spyOn(files, "rename").mockImplementation(async (source, target) => {
        if (target === file + suffix) throw new Error("write interrupted");
        return rename(source, target);
      });
      try {
        await expect(writeTokenFile(file, KEY, "2098-01-01T00:00:00Z")).rejects.toThrow();
      } finally {
        block.mockRestore();
      }
      expect((await readTokenFile(file)) === OLD_KEY).toBe(true);
      expect(readFileSync(`${file}.expires`, "utf8").trim()).toBe(expires);
      expect(readdirSync(join(file, "..")).sort()).toEqual([
        "python-token",
        "python-token.expires",
      ]);
    });
  }

  test("a file placed at a new destination during installation is left alone", async () => {
    const file = freshFile();
    const link = files.link;
    const race = spyOn(files, "link").mockImplementation(async (existing, destination) => {
      if (destination === file) writeFileSync(file, "my notes", { flag: "wx" });
      await link(existing, destination);
    });
    try {
      await expect(writeTokenFile(file, KEY, "2098-01-01T00:00:00Z")).rejects.toThrow();
    } finally {
      race.mockRestore();
    }
    expect(readFileSync(file, "utf8") === "my notes").toBe(true);
    expect(readdirSync(join(file, ".."))).toEqual(["python-token"]);
  });

  test("rollback leaves a new expiry-path file alone", async () => {
    const file = freshFile();
    const link = files.link;
    const race = spyOn(files, "link").mockImplementation(async (existing, destination) => {
      if (destination === file) {
        rmSync(`${file}.expires`);
        writeFileSync(`${file}.expires`, "notes", { flag: "wx" });
        throw new Error("write interrupted");
      }
      await link(existing, destination);
    });
    try {
      await expect(writeTokenFile(file, KEY, "2098-01-01T00:00:00Z")).rejects.toThrow();
    } finally {
      race.mockRestore();
    }
    expect(readdirSync(join(file, ".."))).toEqual(["python-token.expires"]);
    expect(readFileSync(`${file}.expires`, "utf8")).toBe("notes");
  });

  test("an interrupted pair update is neither read nor silently unlocked on restart", async () => {
    const file = freshFile();
    await writeTokenFile(file, OLD_KEY, "2020-01-01T00:00:00Z");
    const lock = join(file, "..", ".python-token.changing");
    mkdirSync(lock);
    writeFileSync(join(lock, "previous"), "2020-01-01T00:00:00Z");
    writeFileSync(`${file}.expires`, "2099-01-01T00:00:00Z");
    expect((await readTokenFile(file)) === null).toBe(true);
    await expect(checkTokenFile(file)).rejects.toMatchObject({
      code: "token_file_busy",
      message: expect.stringContaining("GRIDLINE_API_TOKEN_FILE"),
    });
    expect(readFileSync(join(lock, "previous"), "utf8")).toBe("2020-01-01T00:00:00Z");
    expect(readFileSync(file, "utf8").trim() === OLD_KEY).toBe(true);
  });

  test("a reader waits for the complete key and expiry pair", async () => {
    const file = freshFile();
    await writeTokenFile(file, OLD_KEY, "2020-01-01T00:00:00Z");
    const lock = join(file, "..", ".python-token.changing");
    mkdirSync(lock);
    writeFileSync(`${file}.expires`, "2099-01-01T00:00:00Z");
    const reading = readTokenFile(file);
    await Bun.sleep(50);
    writeFileSync(file, KEY);
    rmSync(lock, { recursive: true });
    expect((await reading) === KEY).toBe(true);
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
    expect(authUrlFromEnv({})).toBe("https://basegrad.com");
    const legacy = { GRIDLINE_AUTH_URL: ORIGIN, GRIDLINE_API_TOKEN_FILE: "/old" };
    expect(authUrlFromEnv({ ...legacy, BASEGRAD_AUTH_URL: " https://www.basegrad.com " })).toBe(
      "https://www.basegrad.com",
    );
    expect(authUrlFromEnv({ ...legacy, BASEGRAD_AUTH_URL: " " })).toBe(ORIGIN);
    expect(tokenFilePath({ ...legacy, BASEGRAD_API_TOKEN_FILE: " /new " })).toBe("/new");
    expect(tokenFilePath({ ...legacy, BASEGRAD_API_TOKEN_FILE: " " })).toBe("/old");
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

  test("already logged in: no login request; force starts a new approval", async () => {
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

describe("a key the API refuses", () => {
  const refused = () =>
    new Response(new ReadableStream({ start: (body) => body.error(new Error("cut off")) }), {
      status: 401,
    });

  test("a saved key gets a new approval, and so does the key that replaced it", async () => {
    const approval = Promise.withResolvers<void>();
    const fake = fakeAuth({ check: refused, approval: approval.promise });
    const tokenFile = freshFile();
    await writeTokenFile(tokenFile, OLD_KEY, "2099-01-01T00:00:00Z");
    const session: Session = { token: OLD_KEY, source: "file" };
    const { login } = controller(fake, session, tokenFile);
    const first = await login.login({});
    expect(first).toMatchObject({ status: "waiting_for_approval" });
    expect((await readTokenFile(tokenFile)) === OLD_KEY).toBe(true);
    approval.resolve();
    const second = await login.login({});
    expect(second).toMatchObject({ status: "logged_in" });
    expect((await readTokenFile(tokenFile)) === KEY).toBe(true);
    expect(await login.login({})).toMatchObject({ status: "waiting_for_approval" });
    expect(fake.checks).toEqual(
      [OLD_KEY, KEY].map((key) => ({
        url: `${DEFAULT_BASE_URL}/models`,
        auth: `Bearer ${key}`,
        redirect: "manual",
        limited: true,
      })),
    );
    expect(fake.calls.map((c) => c.auth)).not.toContain(`Bearer ${OLD_KEY}`);
    expect(JSON.stringify([first, second])).not.toContain("gla_");
  });

  test("any other failure keeps the key and says why", async () => {
    const api = new URL(DEFAULT_BASE_URL).origin;
    for (const [check, why] of [
      [() => new Response(null, { status: 503 }), `${api} answered HTTP 503`],
      [() => new Response(null, { status: 302 }), `${api} answered HTTP 302`],
      [
        () => {
          throw new Error(`socket closed for ${OLD_KEY}`);
        },
        `could not reach ${api}`,
      ],
    ] as const) {
      const fake = fakeAuth({ check });
      const session: Session = { token: OLD_KEY, source: "file" };
      const { login, tokenFile } = controller(fake, session);
      expect(await login.login({})).toEqual({
        status: "logged_in",
        source: "file",
        token_file: tokenFile,
        message: `Kept the current key, but could not check that it still works: ${why}. Try again later, or pass force: true to approve a new API key.`,
      });
      expect(session.token).toBe(OLD_KEY);
      expect(fake.calls).toEqual([]);
    }
  });

  test("a refused environment key explains precedence, and no approval starts", async () => {
    const fake = fakeAuth({ check: refused });
    const answer = await controller(fake, { token: OLD_KEY, source: "env" }).login.login({});
    expect(answer).toMatchObject({ status: "failed", error: { code: "env_key_refused" } });
    expect(JSON.stringify(answer)).toContain("A nonblank BASEGRAD_TOKEN takes precedence, so login ignores GRIDLINE_TOKEN when both are set.");
    expect(JSON.stringify(answer)).toContain("clear both settings for browser login");
    expect(JSON.stringify(answer)).not.toContain(OLD_KEY);
    expect(fake.calls).toEqual([]);
  });

  test("production written with a port or in capitals is still checked", async () => {
    const pairs = [ORIGIN, "https://basegrad.com", "https://www.basegrad.com"].flatMap((site) =>
      ["https://api.gridlinegpu.com", "https://api.basegrad.com"].map((api) => [site, `${api}/openai/v1`]),
    );
    for (const [site, base] of [
      ...pairs,
      ["https://gridlinegpu.com:443", undefined],
      ["https://GRIDLINEGPU.COM", undefined],
      [undefined, "https://API.GridlineGPU.com:443/openai/v1/"],
    ]) {
      const config = configFromEnv({ GRIDLINE_BASE_URL: base });
      const authUrl = authUrlFromEnv({ GRIDLINE_AUTH_URL: site });
      if ("error" in config || typeof authUrl !== "string") throw new Error("refused settings");
      const { login } = controller(
        fakeAuth({ check: refused, origin: authUrl }),
        { token: OLD_KEY, source: "file" },
        freshFile(),
        { authUrl, apiUrl: config.baseUrl },
      );
      expect(await login.login({})).toMatchObject({ status: "waiting_for_approval" });
    }
  });

  test("a pending browser login leaves a newly saved key alone even with force", async () => {
    for (const force of [false, true]) {
      const approval = Promise.withResolvers<void>();
      const fake = fakeAuth({ approval: approval.promise });
      const session: Session = { token: null, source: null };
      const { login, tokenFile } = controller(fake, session);
      await login.login({ force });
      await writeTokenFile(tokenFile, OLD_KEY, "2099-01-01T00:00:00Z");
      session.token = OLD_KEY;
      session.source = "login";
      approval.resolve();
      expect(await login.login({})).toMatchObject({
        status: "failed",
        error: { code: "token_file_changed" },
      });
      expect(await readTokenFile(tokenFile)).toBe(OLD_KEY);
      expect(readFileSync(`${tokenFile}.expires`, "utf8").trim()).toBe("2099-01-01T00:00:00Z");
    }
  });

  test("a file that changed before the new key is saved is left alone unless forced", async () => {
    const other = `gla_${"n".repeat(43)}`;
    for (const [held, code, offersForce] of [
      [other, "token_file_changed", true],
      ["my notes", "token_file_invalid", false],
    ] as const) {
      const fake = fakeAuth({ check: refused });
      const tokenFile = freshFile();
      await writeTokenFile(tokenFile, OLD_KEY, "2099-01-01T00:00:00Z");
      const { login } = controller(fake, { token: OLD_KEY, source: "file" }, tokenFile);
      await login.login({});
      writeFileSync(tokenFile, held);
      const answer = await login.login({});
      expect(answer).toMatchObject({ status: "failed", error: { code } });
      expect(JSON.stringify(answer).includes("force")).toBe(offersForce);
      expect(JSON.stringify(answer)).not.toContain(held);
      expect(readFileSync(tokenFile, "utf8")).toBe(held);
      expect(fake.calls.some((c) => c.method === "DELETE")).toBe(true);
      await login.login({ force: true });
      await until(() => readFileSync(tokenFile, "utf8") !== held);
      expect(await readTokenFile(tokenFile)).toBe(KEY);
    }
  });
});

describe("a key path that is already in use", () => {
  const refusal = (file: string, why: string) => ({
    status: "failed",
    error: {
      code: "token_file_invalid",
      message: `${file} ${why}, so it was left alone and no new key was saved. Move it and try again, or set GRIDLINE_API_TOKEN_FILE in this server's settings to another path, such as ~/.config/gridline/mcp-token, and restart the server.`,
    },
  });
  const NOT_A_KEY = "doesn't hold a Gridline key";
  const unreadable = process.getuid?.() === 0 ? NOT_A_KEY : "can't be read";

  for (const [name, put, why] of [
    ["notes", (file: string) => writeFileSync(file, "my notes"), NOT_A_KEY],
    ["an empty file", (file: string) => writeFileSync(file, ""), NOT_A_KEY],
    [
      "a file that can't be read",
      (file: string) => writeFileSync(file, "x", { mode: 0 }),
      unreadable,
    ],
    ["a folder", (file: string) => mkdirSync(file), "is not a regular file"],
    ["a link", (file: string) => symlinkSync("elsewhere", file), "is not a regular file"],
  ] as const)
    test(`login leaves ${name} alone, and no approval starts`, async () => {
      for (const token of [null, OLD_KEY]) {
        const fake = fakeAuth({ check: () => new Response(null, { status: 401 }) });
        const tokenFile = freshFile();
        mkdirSync(join(tokenFile, ".."), { recursive: true, mode: 0o700 });
        put(tokenFile);
        const stamp = () => {
          const { ino, mtimeMs, size } = lstatSync(tokenFile);
          return { ino, mtimeMs, size };
        };
        const before = stamp();
        const session: Session = { token, source: token === null ? null : "file" };
        const { login, opened } = controller(fake, session, tokenFile);
        expect(await login.login({})).toEqual(refusal(tokenFile, why));
        expect(fake.calls).toEqual([]);
        expect(opened).toEqual([]);
        expect(stamp()).toEqual(before);
      }
    });

  test("notes that appear while the approval is open are left alone, and the key is revoked", async () => {
    const fake = fakeAuth();
    const session: Session = { token: null, source: null };
    const { login, tokenFile } = controller(fake, session);
    await login.login({});
    mkdirSync(join(tokenFile, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(tokenFile, "my notes");
    expect(await login.login({})).toEqual(refusal(tokenFile, NOT_A_KEY));
    expect(readFileSync(tokenFile, "utf8")).toBe("my notes");
    expect(session.token).toBeNull();
    expect(fake.calls.some((c) => c.method === "DELETE")).toBe(true);
    expect(fake.calls.at(-1)?.path).toBe("/logout");
  });

  test("an expired key, a key without a recorded expiry and one others can read are replaced", async () => {
    for (const [mode, expires] of [
      [0o600, "2020-01-01T00:00:00Z"],
      [0o600, undefined],
      [0o644, undefined],
    ] as const) {
      const { login, tokenFile } = controller(fakeAuth(), { token: null, source: null });
      mkdirSync(join(tokenFile, ".."), { recursive: true, mode: 0o700 });
      writeFileSync(tokenFile, OLD_KEY, { mode });
      if (expires !== undefined) writeFileSync(`${tokenFile}.expires`, expires);
      await login.login({});
      expect(await login.login({})).toMatchObject({ status: "logged_in" });
      expect(await readTokenFile(tokenFile)).toBe(KEY);
    }
  });

  test("a folder others can read is refused before an approval starts", async () => {
    const fake = fakeAuth();
    const { login, tokenFile } = controller(fake, { token: null, source: null });
    const folder = join(tokenFile, "..");
    mkdirSync(folder, { recursive: true });
    chmodSync(folder, 0o755);
    expect(await login.login({})).toEqual({
      status: "failed",
      error: {
        code: "token_directory_invalid",
        message: `${folder} must be a folder you own with mode 0700.`,
      },
    });
    expect(fake.calls).toEqual([]);
  });

  test("force: true replaces notes", async () => {
    const { login, tokenFile } = controller(fakeAuth(), { token: null, source: null });
    mkdirSync(join(tokenFile, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(tokenFile, "my notes");
    await login.login({ force: true });
    expect(await login.login({})).toMatchObject({ status: "logged_in" });
    expect(await readTokenFile(tokenFile)).toBe(KEY);
  });
});

test("a refused key whose file is gone is replaced", async () => {
  const fake = fakeAuth({ check: () => new Response(null, { status: 401 }) });
  const { login, tokenFile } = controller(fake, { token: OLD_KEY, source: "file" });
  await login.login({});
  expect(await login.login({})).toMatchObject({ status: "logged_in" });
  expect(await readTokenFile(tokenFile)).toBe(KEY);
});

test("when the login site and the API differ, login answers as it did before the key check", async () => {
  for (const site of [
    { apiUrl: "https://api.preview.example/openai/v1" },
    { apiUrl: "https://api.gridlinegpu.com:8443/openai/v1" },
    { apiUrl: "https://api.gridlinegpu.com.evil.example/openai/v1" },
  ]) {
    const already = "Already logged in. Pass force: true to approve a new API key.";
    const fake = fakeAuth({ check: () => new Response(null, { status: 401 }) });
    const env = controller(fake, { token: OLD_KEY, source: "env" }, freshFile(), site);
    expect(await env.login.login({})).toEqual({
      status: "logged_in",
      source: "env",
      message: already,
    });
    const session: Session = { token: OLD_KEY, source: "file" };
    const { login, tokenFile } = controller(fake, session, freshFile(), site);
    const kept = {
      status: "logged_in",
      source: "file",
      token_file: tokenFile,
      message: already,
    };
    expect(await login.login({})).toEqual(kept);
    await login.login({ force: true });
    expect(await login.login({})).toEqual(kept);
    await until(() => fake.calls.at(-1)?.path === "/logout");
    await Bun.sleep(5);
    for (let i = 0; i < 2; i++)
      expect(await login.login({})).toEqual({
        status: "logged_in",
        token_file: tokenFile,
        expires_at: "2099-02-18T00:00:00.000Z",
        message:
          "Logged in. Gridline tools now use the new API key; it is saved privately for the Python SDK too.",
      });
    expect(fake.checks).toEqual([]);
  }
});

test("a refused login says what to do next, and keeps its error code", async () => {
  const limit = (keys: string) =>
    `Your account has too many active keys and sessions. Revoke ${keys} you no longer use at ${ORIGIN}/dashboard/tokens, then call login again.`;
  for (const [path, status, code, message] of [
    ["/token", 409, "session_limit_reached", limit("two keys")],
    ["/automation-tokens", 409, "session_limit_reached", limit("one key")],
    ["/device", 400, "invalid_grant", "Login could not start (HTTP 400)."],
    [
      "/automation-tokens",
      400,
      "invalid_grant",
      "The API key could not be created (invalid_grant).",
    ],
    [
      "/automation-tokens",
      429,
      "rate_limited",
      "Too many tries. Wait a few minutes, then call login again.",
    ],
    [
      "/device",
      503,
      "temporarily_unavailable",
      "Gridline's server had a problem. Wait a minute, then call login again.",
    ],
  ] as const) {
    const fake = fakeAuth({ refuse: { [path]: Response.json({ error: code }, { status }) } });
    const { login } = controller(fake, { token: null, source: null });
    const first = await login.login({});
    const answer = path === "/device" ? first : await login.login({});
    expect(answer).toEqual({ status: "failed", error: { code, message } });
  }
});

describe("waiting for approval", () => {
  const refuse = (status: number, error?: string, headers: Record<string, string> = {}) =>
    new Response(error === undefined ? "<html>" : JSON.stringify({ error }), { status, headers });
  const dropped = () => new TypeError("fetch failed for gld_private");
  const cutOff = (status: number, headers: Record<string, string> = {}) =>
    new Response(new ReadableStream({ start: (body) => body.error(new Error("closed")) }), {
      status,
      headers,
    });
  const waitFor = (status: number, retryAfter: string) =>
    refuse(status, "rate_limited", { "retry-after": retryAfter });
  const EXPIRES_MS = 602_000;

  function outage(
    answers: Array<Response | Error | "silent">,
    { interval = POLL_SECONDS, overslept = 0, takes = 2_000 } = {},
  ) {
    const clock = { ms: 0 };
    const polls: number[] = [];
    const fake = fakeAuth({ pendingPolls: 0, interval });
    const limits = spyOn(AbortSignal, "timeout");
    const login = createLogin({
      authUrl: ORIGIN,
      apiUrl: DEFAULT_BASE_URL,
      tokenFile: freshFile(),
      session: { token: null, source: null },
      fetch: async (url, init) => {
        const answer = url.endsWith("/token") ? answers[polls.push(clock.ms) - 1] : undefined;
        const limited = init?.signal && init.signal === limits.mock.results.at(-1)?.value;
        const limit = limited ? (limits.mock.calls.at(-1)?.[0] ?? 0) : Number.POSITIVE_INFINITY;
        if (limit < (answer === "silent" ? Number.POSITIVE_INFINITY : takes)) {
          clock.ms += limit;
          throw new DOMException("timed out", "TimeoutError");
        }
        if (answer === "silent") return new Promise<never>(() => {});
        clock.ms += takes;
        if (answer instanceof Error) throw answer;
        return answer ?? fake.fetch(url, init);
      },
      now: () => clock.ms,
      sleep: async (ms) => {
        if (ms === 120_000) return sleepUntilSettled(ms);
        if (overslept > 0) await Bun.sleep(1);
        clock.ms += ms + overslept;
      },
      openBrowser: () => {},
    });
    const finish = async () => {
      const printed = (["log", "info", "warn", "error"] as const).map((name) =>
        spyOn(console, name).mockImplementation(() => {}),
      );
      try {
        const first = await login.login({});
        expect(first).toMatchObject({ status: "waiting_for_approval" });
        const answer = await login.login({ wait_seconds: 120 });
        expect(JSON.stringify([first, answer])).not.toMatch(/gl[adm]_/);
        expect(JSON.stringify(answer)).not.toContain("62BF-4F54");
        for (const spy of printed) expect(spy).not.toHaveBeenCalled();
        return answer;
      } finally {
        for (const spy of [...printed, limits]) spy.mockRestore();
      }
    };
    return { finish, clock, polls };
  }

  for (const [name, answers] of [
    ["a 429", [refuse(429, "rate_limited")]],
    ["a 500", [refuse(500)]],
    ["a dropped connection", [dropped()]],
    ["an answer cut off part way", [cutOff(400)]],
    [
      "several in a row",
      [refuse(503, "temporarily_unavailable"), dropped(), refuse(429), "silent", cutOff(200)],
    ],
  ] as const)
    test(`${name} does not end it`, async () => {
      const { finish, polls } = outage([...answers]);
      expect(await finish()).toMatchObject({ status: "logged_in" });
      expect(polls).toHaveLength(answers.length + 1);
    });

  test("a silent connection is given up after 30 seconds and does not end it", async () => {
    const { finish, polls } = outage(["silent"]);
    expect(await finish()).toMatchObject({ status: "logged_in" });
    expect(polls).toEqual([5_000, 38_000]);
  });

  test("an approval that arrives after the expiry counts if the check started before it", async () => {
    const pending = Array.from({ length: 85 }, () => refuse(400, "authorization_pending"));
    const { finish, clock, polls } = outage(pending, { takes: 4_000 });
    const expiry = 604_000;
    expect(await finish()).toMatchObject({ status: "logged_in" });
    expect(polls.at(-1)).toBe(expiry - 2_000);
    expect(clock.ms).toBeGreaterThan(expiry);
  });

  test("an outage that outlasts the code ends the wait and says what to do", async () => {
    for (const [answer, why, endsAt] of [
      [() => refuse(500), `${ORIGIN} answered HTTP 500`, EXPIRES_MS],
      [dropped, `could not reach ${ORIGIN}`, EXPIRES_MS],
      [() => "silent" as const, `could not reach ${ORIGIN}`, 629_000],
    ] as const) {
      const { finish, clock, polls } = outage(Array.from({ length: 300 }, () => answer()));
      expect(await finish()).toEqual({
        status: "failed",
        error: {
          code: "expired_token",
          message: `The approval code expired. The last check for the approval failed: ${why}. Wait a minute, then call login again for a new code.`,
        },
      });
      expect(clock.ms).toBe(endsAt);
      expect(polls.length).toBeGreaterThan(10);
      expect(polls.at(-1)).toBeLessThan(EXPIRES_MS);
    }
  });

  test("a computer that slept past the expiry does not ask again", async () => {
    const { finish, polls } = outage([], { overslept: EXPIRES_MS });
    expect(await finish()).toMatchObject({ status: "failed", error: { code: "expired_token" } });
    expect(polls).toHaveLength(0);
  });

  test("a fault that cleared is not blamed when the code expires", async () => {
    const pending = Array.from({ length: 300 }, () => refuse(400, "authorization_pending"));
    expect(await outage([refuse(500), ...pending]).finish()).toMatchObject({
      error: { message: "The approval code expired. Call login again." },
    });
  });

  test("any other refusal after an outage stops it at once", async () => {
    for (const [status, code, text] of [
      [400, "access_denied", "denied the request"],
      [409, "session_limit_reached", "Revoke two keys"],
      [400, "invalid_grant", "Call login again for a new code"],
      [403, undefined, "Login failed (auth_http_error)"],
      [503, "access_denied", "denied the request"],
      [429, "expired_token", "The approval code expired. Call login again."],
      [503, "invalid_grant", "Call login again for a new code"],
      [429, "session_limit_reached", "Revoke two keys"],
    ] as const) {
      const { finish, polls } = outage([refuse(500), dropped(), refuse(status, code)]);
      expect(await finish()).toMatchObject({
        status: "failed",
        error: { code: code ?? "auth_http_error", message: expect.stringContaining(text) },
      });
      expect(polls).toHaveLength(3);
    }
  });

  test("it never asks sooner than the server said", async () => {
    for (const [answers, interval, gaps] of [
      [[refuse(400, "authorization_pending")], 12, [12, 12]],
      [[waitFor(429, "40"), refuse(500)], 3, [3, 40, 3]],
      [[waitFor(503, "40")], 3, [3, 40]],
      [[cutOff(429, { "retry-after": "40" })], 3, [3, 40]],
      [[waitFor(429, "1")], 3, [3, 3]],
      [[waitFor(429, "soon")], 3, [3, 3]],
      [[waitFor(429, new Date(60_000).toUTCString())], 3, [3, 3]],
      [[refuse(400, "slow_down"), dropped()], 28, [28, 33, 33]],
      [[refuse(429, "slow_down", { "retry-after": "20" }), dropped()], 3, [3, 20, 8]],
    ] as const) {
      const { finish, polls } = outage([...answers], { interval });
      expect(await finish()).toMatchObject({ status: "logged_in" });
      expect(polls.map((at, i) => (at - (polls[i - 1] ?? 0)) / 1000 - 2)).toEqual([...gaps]);
    }
  });

  test("a Retry-After past the expiry waits for the expiry and does not ask again", async () => {
    for (const wait of ["600", "9".repeat(400)]) {
      const { finish, clock, polls } = outage([waitFor(429, wait)]);
      expect(await finish()).toMatchObject({ status: "failed", error: { code: "expired_token" } });
      expect(clock.ms).toBe(EXPIRES_MS);
      expect(polls).toHaveLength(1);
    }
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
