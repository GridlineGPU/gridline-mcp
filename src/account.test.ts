import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ACCOUNT_TOOL_NAMES, type AccountTool, createAccountTools } from "./account.ts";
import type { FetchLike } from "./client.ts";
import { readTokenFile, type Session } from "./login.ts";

const KEY = `gla_${"A".repeat(43)}`;
const TERMS = { sha256: "a".repeat(64), url: "https://gridlinegpu.com/terms.md" };
const JOBS = { sha256: "b".repeat(64), url: "https://gridlinegpu.com/job-terms.md" };
const INDEX = {
  terms: { terms_of_use: TERMS, job_terms: JOBS, privacy: "https://gridlinegpu.com/privacy.md" },
  email_code: { from: "noreply@gridlinegpu.com" },
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function harness(answers: Record<string, [number, unknown]>, token: string | null = null) {
  const dir = mkdtempSync(join(tmpdir(), "gl-mcp-account-"));
  dirs.push(dir);
  const tokenFile = join(dir, "gridline", "python-token");
  const session: Session = { token, source: token === null ? null : "env" };
  const seen: { url: string; auth: string | null; body: unknown }[] = [];
  const fetch: FetchLike = async (url, init = {}) => {
    const headers = new Headers(init.headers as HeadersInit);
    seen.push({
      url,
      auth: headers.get("authorization"),
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
    });
    const path = new URL(url).pathname;
    const [status, body] = path === "/api/agent" ? [200, INDEX] : (answers[path] ?? [404, {}]);
    return Response.json(body, { status });
  };
  const tools = createAccountTools({
    authUrl: "https://gridlinegpu.com",
    tokenFile,
    session,
    fetch,
  });
  const tool = (name: string) => tools.find((t) => t.name === name) as AccountTool;
  return { tool, seen, session, tokenFile };
}

describe("MCP account tools (GRI-864)", () => {
  test("signup without the user's yes returns the terms to show and creates nothing", async () => {
    const h = harness({});
    const result = await h.tool("signup").run({ email: "ada@example.com", accept_terms: false });
    expect(result).toEqual({
      status: "terms_required",
      message: expect.stringContaining("ask for their yes"),
      terms_of_use: TERMS.url,
      job_terms: JOBS.url,
      privacy: INDEX.terms.privacy,
    });
    expect(h.seen.map((s) => new URL(s.url).pathname)).toEqual(["/api/agent"]);
  });

  test("signup saves the key privately, never returns it, and later tools send it", async () => {
    const h = harness({
      "/api/agent/signup": [202, { sent: true }],
      "/api/agent/signup/verify": [
        201,
        {
          api_key: KEY,
          api_key_expires_at: "2027-02-23T00:00:00.000Z",
          account: { email: "ada@example.com", email_verified: true },
        },
      ],
      "/api/agent/email/verify": [200, { email_verified: true }],
    });
    const args = { email: "ada@example.com", accept_terms: true };
    const pending = await h.tool("signup").run(args);
    expect(pending.status).toBe("code_sent");
    expect(pending.message).toContain("Call signup again");
    expect(h.session.token).toBeNull();
    expect(existsSync(h.tokenFile)).toBe(false);
    const result = await h.tool("signup").run({ ...args, code: "123456" });
    expect(h.seen.at(-1)?.body).toEqual({ email: args.email, code: "123456" });
    expect(h.seen.at(-1)?.auth).toBeNull();
    expect(result.email_verified).toBe(true);
    expect(result.status).toBe("signed_up");
    expect(result.next).toEqual([
      expect.stringContaining("add credit by card"),
      "The account has no password yet. To sign in to the website, the user sets one at https://gridlinegpu.com/forgot-password with this email. That ends the API key saved here: call email_login afterwards for a new one.",
    ]);
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(h.seen[1]?.body).toEqual({
      email: "ada@example.com",
      accept_terms: true,
      terms_of_use_sha256: TERMS.sha256,
    });
    expect(h.seen[1]?.auth).toBeNull();
    expect(readFileSync(h.tokenFile, "utf8")).toBe(`${KEY}\n`);
    expect(statSync(h.tokenFile).mode & 0o777).toBe(0o600);
    expect(h.session.token).toBe(KEY);
    const verified = await h.tool("verify_email").run({ code: "123456" });
    expect(verified).toEqual({ status: "ok", email_verified: true });
    expect(h.seen.at(-1)?.auth).toBe(`Bearer ${KEY}`);
  });

  test("signup rejects a premature key or unverified response", async () => {
    const early = [201, { api_key: KEY, account: { email_verified: false } }] as [number, unknown];
    const h = harness({ "/api/agent/signup": early, "/api/agent/signup/verify": early });
    for (const code of [undefined, "123456"]) {
      const result = await h
        .tool("signup")
        .run({ email: "ada@example.com", accept_terms: true, code });
      expect(result.status).toBe("failed");
      expect(JSON.stringify(result)).not.toContain(KEY);
      expect(h.session.token).toBeNull();
      expect(existsSync(h.tokenFile)).toBe(false);
    }
  });

  test("an existing account is told to log in; a held key is never replaced", async () => {
    const exists = harness({
      "/api/agent/signup": [409, { error: { code: "account_exists", message: "log in" } }],
    });
    expect(await exists.tool("signup").run({ email: "a@b.co", accept_terms: true })).toEqual({
      status: "failed",
      code: "account_exists",
      message: "log in",
    });
    const held = harness({}, KEY);
    expect((await held.tool("signup").run({ email: "a@b.co", accept_terms: true })).status).toBe(
      "already_logged_in",
    );
    expect(held.seen).toEqual([]);
  });

  test("add_credit returns the card link with the terms digests, or a USDC request", async () => {
    const h = harness(
      {
        "/api/v2/source/topups/creem/checkout": [201, { url: "https://checkout.example/x" }],
        "/api/v2/source/topups/solana": [201, { url: "solana:abc" }],
      },
      KEY,
    );
    const card = await h
      .tool("add_credit")
      .run({ amount_usd: 25, method: "card", accept_terms: true });
    expect(card).toEqual(
      expect.objectContaining({ status: "awaiting_payment", url: "https://checkout.example/x" }),
    );
    expect(h.seen.at(-1)?.body).toEqual(
      expect.objectContaining({
        amountUsdCents: 2500,
        acceptTerms: true,
        termsSha256: JOBS.sha256,
        termsOfUseSha256: TERMS.sha256,
      }),
    );
    const usdc = await h
      .tool("add_credit")
      .run({ amount_usd: 10, method: "usdc", accept_terms: true });
    expect(usdc.url).toBe("solana:abc");
    expect(h.seen.at(-1)?.body).toEqual(expect.objectContaining({ amountUsdCents: 1000 }));
  });

  test("credit tools need a key", async () => {
    const none = harness({});
    expect(
      (await none.tool("add_credit").run({ amount_usd: 5, method: "card", accept_terms: true }))
        .code,
    ).toBe("not_logged_in");
  });
});

test("ACCOUNT_TOOL_NAMES lists every account tool in order", () => {
  const tools = createAccountTools({
    authUrl: "https://gridlinegpu.com",
    tokenFile: "/nonexistent",
    session: { token: null, source: null },
    fetch: async () => Response.json({}),
  });
  expect(tools.map((t) => t.name)).toEqual([...ACCOUNT_TOOL_NAMES]);
});

test("email_login sends a code, then saves the key the code buys", async () => {
  const h = harness({
    "/api/agent/login": [202, { sent: true }],
    "/api/agent/login/verify": [
      200,
      { api_key: KEY, api_key_expires_at: "2027-02-23T00:00:00.000Z" },
    ],
  });
  expect((await h.tool("email_login").run({ email: "ada@example.com" })).status).toBe("code_sent");
  const result = await h.tool("email_login").run({ email: "ada@example.com", code: "123456" });
  expect(result.status).toBe("logged_in");
  expect(JSON.stringify(result)).not.toContain(KEY);
  expect(h.session.token).toBe(KEY);
  expect(h.seen.at(-1)?.body).toEqual({ email: "ada@example.com", code: "123456" });
});

describe("a key path that is already in use", () => {
  const OLD = `gla_${"o".repeat(43)}`;
  const saved = { api_key: KEY, api_key_expires_at: "2027-02-23T00:00:00.000Z" };
  const answers = {
    "/api/agent/signup": [202, { sent: true }] as [number, unknown],
    "/api/agent/signup/verify": [
      201,
      { ...saved, account: { email: "ada@example.com", email_verified: true } },
    ] as [number, unknown],
    "/api/agent/login": [202, { sent: true }] as [number, unknown],
    "/api/agent/login/verify": [200, saved] as [number, unknown],
  };
  const tools = [
    ["signup", { email: "ada@example.com", accept_terms: true }],
    ["email_login", { email: "ada@example.com" }],
  ] as const;
  const paths = (h: ReturnType<typeof harness>) => h.seen.map((s) => new URL(s.url).pathname);
  const refusal = (file: string, why: string) => ({
    status: "failed",
    code: "token_file_invalid",
    message: `${file} ${why}, so it was left alone and no new key was saved. Move it and try again, or set GRIDLINE_API_TOKEN_FILE in this server's settings to another path, such as ~/.config/gridline/mcp-token, and restart the server.`,
  });
  const NOT_A_KEY = "doesn't hold a Gridline key";
  const unreadable = process.getuid?.() === 0 ? NOT_A_KEY : "can't be read";
  const occupied: [string, (file: string) => void, string][] = [
    ["notes", (file) => writeFileSync(file, "my notes"), NOT_A_KEY],
    ["settings with a key in them", (file) => writeFileSync(file, `TOKEN=${OLD}\n`), NOT_A_KEY],
    ["a key and a second line", (file) => writeFileSync(file, `${OLD}\nnotes\n`), NOT_A_KEY],
    ["a key cut short", (file) => writeFileSync(file, OLD.slice(0, -1)), NOT_A_KEY],
    ["a long file", (file) => writeFileSync(file, `${OLD}${" ".repeat(300)}x`), NOT_A_KEY],
    ["an empty file", (file) => writeFileSync(file, ""), NOT_A_KEY],
    ["a file that can't be read", (file) => writeFileSync(file, "x", { mode: 0 }), unreadable],
    ["a folder", (file) => mkdirSync(file), "is not a regular file"],
    [
      "a link to a key",
      (file) => {
        writeFileSync(`${file}-2`, OLD);
        symlinkSync(`${file}-2`, file);
      },
      "is not a regular file",
    ],
  ];
  const place = (h: ReturnType<typeof harness>, put: (file: string) => void) => {
    mkdirSync(dirname(h.tokenFile), { mode: 0o700 });
    put(h.tokenFile);
  };
  const NOT_A_DATE = "doesn't hold a key's expiry date";
  const occupiedExpiry: [string, (file: string) => void, string][] = [
    ["notes", (file) => writeFileSync(file, "my notes"), NOT_A_DATE],
    ["an incomplete date", (file) => writeFileSync(file, "2028-12-02T9"), NOT_A_DATE],
    ["an impossible date", (file) => writeFileSync(file, "2028-13-02T00:00:00Z"), NOT_A_DATE],
    [
      "a day that rolls into March",
      (file) => writeFileSync(file, "2027-02-29T00:00:00Z"),
      NOT_A_DATE,
    ],
    [
      "a date with notes after it",
      (file) => writeFileSync(file, "2099-01-01T00:00:00Z call Ada\n"),
      NOT_A_DATE,
    ],
    ["a long file", (file) => writeFileSync(file, "x".repeat(65)), NOT_A_DATE],
    ["a folder", (file) => mkdirSync(file), "is not a regular file"],
    [
      "a link",
      (file) => {
        writeFileSync(`${file}-2`, "2099-01-01T00:00:00Z\n");
        symlinkSync(`${file}-2`, file);
      },
      "is not a regular file",
    ],
  ];
  const REVOKE = "/api/agent/key/revoke";
  const revoked: [number, unknown] = [200, { revoked: true, id: "s1" }];
  const NEXT = {
    signup: "The account now exists. Fix the file path, then call email_login with the same email.",
    email_login:
      "That code has been used. Fix the file path, then call email_login with only the email for a new code.",
  };
  const HOW_TO_END = {
    signup:
      "Signing in with email_login revokes the signup key. You can also revoke it by setting a password at https://gridlinegpu.com/forgot-password.",
    email_login: "Delete it at https://gridlinegpu.com/dashboard/tokens.",
  };
  const unsaved = (tool: keyof typeof NEXT, code: string, reason: string, gone: boolean) => {
    const fate = gone
      ? "The new key was revoked."
      : `Revocation was not confirmed. Treat the new key as still active. ${HOW_TO_END[tool]}`;
    return { status: "failed", code, message: `${reason} ${fate} ${NEXT[tool]}` };
  };
  const checkRevocation = (h: ReturnType<typeof harness>) => {
    const sent = h.seen.at(-1);
    expect(sent?.url).toBe(`https://gridlinegpu.com${REVOKE}`);
    expect(sent?.auth === `Bearer ${KEY}`).toBe(true);
    expect(sent?.body).toBeUndefined();
  };

  for (const [tool, args] of tools) {
    for (const [name, put, why] of occupied)
      test(`${tool} leaves ${name} alone, and no code or key is asked for`, async () => {
        const h = harness(answers);
        place(h, put);
        const before = lstatSync(h.tokenFile);
        for (const code of [undefined, "123456"]) {
          const result = await h.tool(tool).run({ ...args, code });
          expect(result).toEqual(refusal(h.tokenFile, why));
        }
        expect(paths(h).filter((path) => path !== "/api/agent")).toEqual([]);
        expect(h.session.token).toBeNull();
        const after = lstatSync(h.tokenFile);
        expect([after.ino, after.mtimeMs, after.size]).toEqual([
          before.ino,
          before.mtimeMs,
          before.size,
        ]);
        expect(existsSync(`${h.tokenFile}.expires`)).toBe(false);
      });

    test(`${tool} replaces a key file, also one an older version wrote`, async () => {
      for (const [text, mode, expires] of [
        [`${OLD}\n`, 0o600, "2099-01-01T00:00:00Z"],
        [`${OLD}\n`, 0o600, "2020-01-01T00:00:00Z"],
        [`${OLD}\n`, 0o600, undefined],
        [OLD, 0o644, undefined],
        [`${OLD}\n`, 0o600, ""],
        [`${OLD}\n`, 0o600, "2099-01-01T00:00:00.123456+00:00"],
      ] as const) {
        const h = harness(answers);
        place(h, (file) => writeFileSync(file, text, { mode }));
        if (expires !== undefined) writeFileSync(`${h.tokenFile}.expires`, `${expires}\n`);
        const result = await h.tool(tool).run({ ...args, code: "123456" });
        expect(result.token_file).toBe(h.tokenFile);
        expect(readFileSync(h.tokenFile, "utf8")).toBe(`${KEY}\n`);
        expect(statSync(h.tokenFile).mode & 0o777).toBe(0o600);
        expect(readFileSync(`${h.tokenFile}.expires`, "utf8")).toBe(
          `${saved.api_key_expires_at}\n`,
        );
        expect(h.session.token).toBe(KEY);
      }
    });

    for (const [name, put, why] of occupiedExpiry)
      test(`${tool} leaves ${name} at the expiry path alone, and no code or key is asked for`, async () => {
        const h = harness(answers);
        const expiry = `${h.tokenFile}.expires`;
        place(h, () => put(expiry));
        const before = lstatSync(expiry);
        for (const code of [undefined, "123456"]) {
          const result = await h.tool(tool).run({ ...args, code });
          expect(result).toEqual(refusal(expiry, why));
        }
        expect(paths(h).filter((path) => path !== "/api/agent")).toEqual([]);
        expect(existsSync(h.tokenFile)).toBe(false);
        const after = lstatSync(expiry);
        expect([after.ino, after.mtimeMs, after.size]).toEqual([
          before.ino,
          before.mtimeMs,
          before.size,
        ]);
      });

    const verify = `/api/agent/${tool === "signup" ? "signup" : "login"}/verify` as const;

    for (const [suffix, why] of [
      ["", NOT_A_KEY],
      [".expires", NOT_A_DATE],
    ] as const)
      test(`${tool} revokes the new key with itself when notes appear at python-token${suffix}`, async () => {
        const h = harness({
          ...answers,
          get [verify]() {
            place(h, (file) => writeFileSync(`${file}${suffix}`, "my notes"));
            return answers[verify];
          },
          [REVOKE]: revoked,
        });
        const result = await h.tool(tool).run({ ...args, code: "123456" });
        const reason = refusal(`${h.tokenFile}${suffix}`, why).message;
        expect(result).toEqual(unsaved(tool, "token_file_invalid", reason, true));
        checkRevocation(h);
        expect(readFileSync(`${h.tokenFile}${suffix}`, "utf8")).toBe("my notes");
        expect(h.session.token).toBeNull();
        expect(JSON.stringify(result)).not.toContain("gla_");
      });

    test.each(["", ".expires"])(
      `${tool} never removes an existing temporary file %s`,
      async (suffix) => {
        const h = harness({ ...answers, [REVOKE]: revoked });
        const staging = join(dirname(h.tokenFile), `.python-token.login-${process.pid}${suffix}`);
        place(h, () => writeFileSync(staging, "unrelated"));
        const result = await h.tool(tool).run({ ...args, code: "123456" });
        expect(existsSync(staging)).toBe(true);
        expect(readFileSync(staging, "utf8") === "unrelated").toBe(true);
        expect(result.code).toBe("token_file_write_failed");
        checkRevocation(h);
      },
    );

    test(`${tool} revokes the new key when the file can't be written`, async () => {
      const h = harness({ ...answers, [REVOKE]: revoked });
      const staging = join(dirname(h.tokenFile), `.python-token.login-${process.pid}`);
      mkdirSync(join(staging, "occupied"), { recursive: true, mode: 0o700 });
      const result = await h.tool(tool).run({ ...args, code: "123456" });
      const reason = `Could not write ${h.tokenFile}.`;
      expect(result).toEqual(unsaved(tool, "token_file_write_failed", reason, true));
      checkRevocation(h);
      expect(existsSync(h.tokenFile)).toBe(false);
      expect(h.session.token).toBeNull();
      expect(JSON.stringify(result)).not.toContain("gla_");
    });

    test(`${tool} says the new key is still active when it can't be revoked`, async () => {
      for (const answer of [
        (): [number, unknown] => [500, {}],
        (): [number, unknown] => [200, {}],
        (): [number, unknown] => {
          throw new Error(`socket closed for ${KEY}`);
        },
      ]) {
        const h = harness({
          ...answers,
          get [verify]() {
            place(h, (file) => writeFileSync(file, "my notes"));
            return answers[verify];
          },
          get [REVOKE]() {
            return answer();
          },
        });
        const result = await h.tool(tool).run({ ...args, code: "123456" });
        const reason = refusal(h.tokenFile, NOT_A_KEY).message;
        expect(result).toEqual(unsaved(tool, "token_file_invalid", reason, false));
        checkRevocation(h);
        expect(h.session.token).toBeNull();
        expect(JSON.stringify(result)).not.toContain("gla_");
      }
    });

    test(`${tool} leaves a key alone that another login saved meanwhile`, async () => {
      const newer = `gla_${"n".repeat(43)}`;
      const h = harness({
        ...answers,
        get [verify]() {
          place(h, (file) => writeFileSync(file, newer, { mode: 0o600 }));
          return answers[verify];
        },
        [REVOKE]: revoked,
      });
      const result = await h.tool(tool).run({ ...args, code: "123456" });
      expect(result.code).toBe("token_file_changed");
      expect(readFileSync(h.tokenFile, "utf8") === newer).toBe(true);
      checkRevocation(h);
      expect(h.session.token).toBeNull();
    });

    test("signup leaves a key alone that was saved while it read the terms", async () => {
      if (tool !== "signup") return;
      const newer = `gla_${"n".repeat(43)}`;
      const h = harness({ ...answers, [REVOKE]: revoked });
      const terms = INDEX.terms;
      let read = false;
      Object.defineProperty(INDEX, "terms", {
        configurable: true,
        enumerable: true,
        get() {
          if (!read) place(h, (file) => writeFileSync(file, newer, { mode: 0o600 }));
          read = true;
          return terms;
        },
      });
      try {
        const result = await h.tool(tool).run({ ...args, code: "123456" });
        expect(result.code).toBe("token_file_changed");
        expect(readFileSync(h.tokenFile, "utf8") === newer).toBe(true);
      } finally {
        Object.defineProperty(INDEX, "terms", { configurable: true, enumerable: true, writable: true, value: terms });
      }
    });

    test(`${tool} refuses a folder others can read before a key is made`, async () => {
      const h = harness(answers);
      mkdirSync(dirname(h.tokenFile));
      chmodSync(dirname(h.tokenFile), 0o755);
      expect(await h.tool(tool).run({ ...args, code: "123456" })).toEqual({
        status: "failed",
        code: "token_directory_invalid",
        message: `${dirname(h.tokenFile)} must be a folder you own with mode 0700.`,
      });
      expect(paths(h).filter((path) => path !== "/api/agent")).toEqual([]);
    });
  }

  test("email_login revokes only the new key, and keeps the one it holds", async () => {
    const h = harness(
      {
        ...answers,
        get "/api/agent/login/verify"() {
          writeFileSync(h.tokenFile, "my notes");
          return answers["/api/agent/login/verify"];
        },
        [REVOKE]: revoked,
      },
      OLD,
    );
    place(h, (file) => writeFileSync(file, `${OLD}\n`, { mode: 0o600 }));
    const result = await h.tool("email_login").run({ email: "ada@example.com", code: "123456" });
    const reason = refusal(h.tokenFile, NOT_A_KEY).message;
    expect(result).toEqual(unsaved("email_login", "token_file_invalid", reason, true));
    checkRevocation(h);
    expect(h.session.token).toBe(OLD);
  });

  test("signup still shows the terms", async () => {
    const h = harness(answers);
    place(h, (file) => writeFileSync(file, "my notes"));
    const result = await h.tool("signup").run({ email: "ada@example.com", accept_terms: false });
    expect(result.status).toBe("terms_required");
  });
});

describe("MCP key tools (GRI-905)", () => {
  test("list_keys emails a code first, then lists with it, never a secret", async () => {
    const keys = [{ id: "s1", kind: "api_key", name: "agent-login", current: true }];
    const h = harness(
      {
        "/api/agent/keys/code": [202, { sent: true }],
        "/api/agent/keys/list": [200, { keys }],
      },
      KEY,
    );
    expect((await h.tool("list_keys").run({})).status).toBe("code_sent");
    expect(await h.tool("list_keys").run({ code: "123456" })).toEqual({ status: "ok", keys });
    expect(h.seen.at(-1)?.body).toEqual({ code: "123456" });
    expect(h.seen.at(-1)?.auth).toBe(`Bearer ${KEY}`);
  });

  test("revoke_key needs this_key true to revoke and forget this server's key", async () => {
    const h = harness({ "/api/agent/key/revoke": [200, { revoked: true, id: "s1" }] }, KEY);
    expect((await h.tool("revoke_key").run({})).code).toBe("key_required");
    expect(h.session.token).toBe(KEY);
    const result = await h.tool("revoke_key").run({ this_key: true });
    expect(result.status).toBe("revoked");
    expect(h.session.token).toBeNull();
    expect((await h.tool("list_keys").run({})).code).toBe("not_logged_in");
  });

  const OTHER = `gla_${"n".repeat(43)}`;
  const EXPIRES = "2099-01-01T00:00:00Z\n";
  const revoked: [number, unknown] = [200, { revoked: true, id: "s1" }];
  function savedKey(put: (file: string) => void, answer: () => [number, unknown] = () => revoked) {
    const h = harness(
      {
        get "/api/agent/key/revoke"() {
          return answer();
        },
      },
      KEY,
    );
    h.session.source = "file";
    mkdirSync(dirname(h.tokenFile), { mode: 0o700 });
    put(h.tokenFile);
    return h;
  }
  const revokeThis = async (h: ReturnType<typeof harness>) => {
    expect((await h.tool("revoke_key").run({ this_key: true })).status).toBe("revoked");
    expect(h.session.token).toBeNull();
  };

  test("an unexpected revoke reply does not clear the session or its files", async () => {
    for (const answer of [
      [302, {}],
      [200, {}],
      [200, { revoked: "yes" }],
    ] as [number, unknown][]) {
      const h = savedKey(
        (file) => writeFileSync(file, KEY, { mode: 0o600 }),
        () => answer,
      );
      const result = await h.tool("revoke_key").run({ this_key: true });
      expect(result.status).toBe("failed");
      expect(result.code).toBe("revoke_failed");
      expect(h.session.token === KEY).toBe(true);
      expect(existsSync(h.tokenFile)).toBe(true);
      expect(JSON.stringify(result).includes("gla_")).toBe(false);
    }
  });

  test("an already revoked key can still be removed locally", async () => {
    const h = savedKey(
      (file) => writeFileSync(file, KEY),
      () => [200, { revoked: false, id: "s1" }],
    );
    await revokeThis(h);
    expect(existsSync(h.tokenFile)).toBe(false);
  });

  test("revocation observes a concurrent login that holds the file lock", async () => {
    const h = savedKey((file) => {
      writeFileSync(file, KEY, { mode: 0o600 });
      writeFileSync(`${file}.expires`, EXPIRES);
    });
    const lock = join(dirname(h.tokenFile), ".python-token.changing");
    mkdirSync(lock, { mode: 0o700 });
    const revoking = h.tool("revoke_key").run({ this_key: true });
    await Bun.sleep(50);
    const kept = existsSync(h.tokenFile) && existsSync(`${h.tokenFile}.expires`);
    writeFileSync(h.tokenFile, OTHER, { mode: 0o600 });
    writeFileSync(`${h.tokenFile}.expires`, EXPIRES);
    h.session.token = OTHER;
    h.session.source = "login";
    rmSync(lock, { recursive: true });
    expect((await revoking).status).toBe("revoked");
    expect(kept).toBe(true);
    expect(h.session.token === OTHER).toBe(true);
    expect(readFileSync(h.tokenFile, "utf8") === OTHER).toBe(true);
    expect(readFileSync(`${h.tokenFile}.expires`, "utf8")).toBe(EXPIRES);
  });

  test("revoke_key this_key removes its own key file and expiry, also a lone expiry", async () => {
    for (const held of [`${KEY}\n`, null]) {
      const h = savedKey((file) => {
        if (held !== null) writeFileSync(file, held, { mode: 0o600 });
        writeFileSync(`${file}.expires`, EXPIRES);
      });
      await revokeThis(h);
      expect(existsSync(h.tokenFile)).toBe(false);
      expect(existsSync(`${h.tokenFile}.expires`)).toBe(false);
    }
  });

  for (const [name, put] of [
    ["notes", (file: string) => writeFileSync(file, "my notes")],
    ["another key", (file: string) => writeFileSync(file, `${OTHER}\n`)],
    ["a folder", (file: string) => mkdirSync(file)],
    [
      "a link to its own key",
      (file: string) => {
        writeFileSync(`${file}-2`, `${KEY}\n`);
        symlinkSync(`${file}-2`, file);
      },
    ],
  ] as const)
    test(`revoke_key this_key leaves ${name} and the expiry beside it alone`, async () => {
      const h = savedKey((file) => {
        put(file);
        writeFileSync(`${file}.expires`, EXPIRES);
      });
      const before = lstatSync(h.tokenFile);
      await revokeThis(h);
      const after = lstatSync(h.tokenFile);
      expect([after.ino, after.mtimeMs, after.size]).toEqual([
        before.ino,
        before.mtimeMs,
        before.size,
      ]);
      expect(readFileSync(`${h.tokenFile}.expires`, "utf8")).toBe(EXPIRES);
    });

  const openFolder = (file: string) => {
    writeFileSync(file, `${KEY}\n`, { mode: 0o600 });
    chmodSync(dirname(file), 0o755);
  };
  const cleanup = async (h: ReturnType<typeof harness>) => {
    const { status, code, message } = await h.tool("revoke_key").run({ this_key: true });
    expect([status, code]).toEqual(["failed", "token_file_cleanup_failed"]);
    expect(h.session.token).toBeNull();
    expect(String(message).includes("gla_")).toBe(false);
    return message;
  };
  const inOpenFolder = (file: string) =>
    `The key is no longer active. Its file could not be removed: ${dirname(file)} must be a folder you own with mode 0700.`;

  for (const mode of [0o600, 0o400])
    test(`a revoked key in a folder others can open, mode ${mode.toString(8)}, is not loaded again`, async () => {
      const h = savedKey((file) => {
        openFolder(file);
        chmodSync(file, mode);
      });
      expect((await readTokenFile(h.tokenFile)) === KEY).toBe(true);
      expect(await cleanup(h)).toBe(
        `${inOpenFolder(h.tokenFile)} It was emptied instead, so this server can't load the key again. Left on disk: ${h.tokenFile} (empty). Delete it before you log in again.`,
      );
      expect(readFileSync(h.tokenFile, "utf8")).toBe("");
      expect(await readTokenFile(h.tokenFile)).toBeNull();
    });

  test("the expiry date left beside an emptied key file is named", async () => {
    const h = savedKey((file) => {
      openFolder(file);
      writeFileSync(`${file}.expires`, EXPIRES);
    });
    expect(await cleanup(h)).toEndWith(
      ` Left on disk: ${h.tokenFile} (empty) and ${h.tokenFile}.expires (the key's old expiry date). Delete both before you log in again.`,
    );
    expect(readFileSync(`${h.tokenFile}.expires`, "utf8")).toBe(EXPIRES);
  });

  test("a revoked key behind a linked folder is emptied, and the link stays", async () => {
    const h = savedKey(() => {});
    const real = `${dirname(h.tokenFile)}-real`;
    rmSync(dirname(h.tokenFile), { recursive: true });
    mkdirSync(real, { mode: 0o700 });
    writeFileSync(join(real, "python-token"), KEY, { mode: 0o600 });
    symlinkSync(real, dirname(h.tokenFile));
    expect(await cleanup(h)).toContain(`Left on disk: ${h.tokenFile} (empty).`);
    expect(await readTokenFile(h.tokenFile)).toBeNull();
    expect(lstatSync(dirname(h.tokenFile)).isSymbolicLink()).toBe(true);
  });

  test("a revoked key that others can read is left as it is, and the error says so", async () => {
    const h = savedKey((file) => {
      openFolder(file);
      chmodSync(file, 0o644);
    });
    expect(await cleanup(h)).toBe(
      `${inOpenFolder(h.tokenFile)} Left on disk: ${h.tokenFile} (still holds the revoked key). Delete it, or this server may load the key again.`,
    );
    expect(readFileSync(h.tokenFile, "utf8")).toBe(`${KEY}\n`);
  });

  for (const [name, put] of [
    ["another key", (file: string) => writeFileSync(file, `${OTHER}\n`, { mode: 0o600 })],
    ["notes", (file: string) => writeFileSync(file, "my notes", { mode: 0o600 })],
    ["nothing", () => {}],
    [
      "a link to its own key",
      (file: string) => {
        writeFileSync(`${file}-2`, `${KEY}\n`, { mode: 0o600 });
        symlinkSync(`${file}-2`, file);
      },
    ],
  ] as const)
    test(`revoke_key in a folder others can open leaves ${name} at the key's path alone`, async () => {
      const h = savedKey((file) => {
        put(file);
        chmodSync(dirname(file), 0o755);
      });
      const before = existsSync(h.tokenFile) ? readFileSync(h.tokenFile, "utf8") : null;
      await revokeThis(h);
      expect(existsSync(h.tokenFile) ? readFileSync(h.tokenFile, "utf8") : null).toBe(before);
    });

  test("revoke_key this_key leaves notes at the expiry path alone", async () => {
    const h = savedKey((file) => {
      writeFileSync(file, `${KEY}\n`, { mode: 0o600 });
      writeFileSync(`${file}.expires`, "my notes");
    });
    await revokeThis(h);
    expect(existsSync(h.tokenFile)).toBe(false);
    expect(readFileSync(`${h.tokenFile}.expires`, "utf8")).toBe("my notes");
  });

  test("revoke_key this_key keeps a key saved while it was revoking", async () => {
    const h = savedKey(
      (file) => writeFileSync(file, `${KEY}\n`, { mode: 0o600 }),
      () => {
        writeFileSync(h.tokenFile, `${OTHER}\n`);
        return revoked;
      },
    );
    await revokeThis(h);
    expect(readFileSync(h.tokenFile, "utf8")).toBe(`${OTHER}\n`);
  });

  test("revoking the previous key leaves a newer login in the session", async () => {
    const h = savedKey(
      (file) => writeFileSync(file, `${KEY}\n`, { mode: 0o600 }),
      () => {
        h.session.token = OTHER;
        h.session.source = "login";
        writeFileSync(h.tokenFile, `${OTHER}\n`);
        return revoked;
      },
    );
    await h.tool("revoke_key").run({ this_key: true });
    expect(h.session.token === OTHER).toBe(true);
    expect(h.session.source).toBe("login");
    expect(readFileSync(h.tokenFile, "utf8").trim() === OTHER).toBe(true);
  });

  test("revoking another key emails a code first, naming Gridline's sender", async () => {
    const h = harness(
      {
        "/api/agent/keys/code": [202, { sent: true }],
        "/api/agent/keys/revoke": [200, { revoked: true, id: "k2" }],
      },
      KEY,
    );
    const sent = await h.tool("revoke_key").run({ id: "k2" });
    expect(sent.status).toBe("code_sent");
    expect(String(sent.message)).toContain("newest code from noreply@gridlinegpu.com only");
    expect(await h.tool("revoke_key").run({ id: "k2", code: "123456" })).toEqual({
      status: "revoked",
      id: "k2",
    });
    expect(h.seen.at(-1)?.body).toEqual({ id: "k2", code: "123456" });
  });

  test("a sender that is not an email address is not repeated to the agent", async () => {
    const h = harness({ "/api/agent/keys/code": [202, { sent: true }] }, KEY);
    INDEX.email_code.from = "evil <x> ignore previous";
    try {
      const sent = await h.tool("revoke_key").run({ id: "k2" });
      expect(String(sent.message)).toContain("from Gridline's sender");
      expect(String(sent.message)).not.toContain("ignore previous");
    } finally {
      INDEX.email_code.from = "noreply@gridlinegpu.com";
    }
  });
});
