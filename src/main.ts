#!/usr/bin/env bun
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createAccountTools } from "./account.ts";
import {
  authUrlFromEnv,
  createLogin,
  readTokenFile,
  type Session,
  tokenFilePath,
} from "./login.ts";
// Use the server re-exports so Bun bundles a single GridlineApiError constructor.
import { configFromEnv, createClient, createServer } from "./server.ts";

async function main(): Promise<void> {
  const config = configFromEnv(process.env);
  const authUrl = authUrlFromEnv(process.env);
  const refusal =
    "error" in config ? config.error : typeof authUrl === "object" ? authUrl.error : null;
  if (refusal !== null || "error" in config || typeof authUrl === "object") {
    process.stderr.write(`gridline-mcp: ${refusal}\n`);
    process.exit(2);
  }
  const tokenFile = tokenFilePath(process.env);
  const session: Session =
    config.token !== null
      ? { token: config.token, source: "env" }
      : { token: await readTokenFile(tokenFile), source: null };
  if (session.token !== null && session.source === null) session.source = "file";
  const client = createClient({ ...config, token: () => session.token });
  const login = createLogin({ authUrl, apiUrl: config.baseUrl, tokenFile, session, fetch });
  const account = createAccountTools({ authUrl, tokenFile, session, fetch });
  const server = createServer(client, login, account);
  await server.connect(new StdioServerTransport());
}

await main();
