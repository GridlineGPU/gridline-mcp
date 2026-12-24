import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCOUNT_TOOL_NAMES, type AccountTool, createAccountTools } from "./account.ts";
import type { FetchLike } from "./client.ts";
import type { Session } from "./login.ts";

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
