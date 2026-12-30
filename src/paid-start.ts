import { randomUUID } from "node:crypto";
import { z } from "zod";
import { GridlineApiError, type GridlineClient } from "./client.ts";

export const START_DEADLINE_MS = 55_000;
export const KEY_HEADER = "idempotency-key";
const KEY_REUSED = "This Idempotency-Key was used with a different request";
const NEVER_SENT: ReadonlySet<unknown> = new Set([
  "ECONNREFUSED",
  "ConnectionRefused",
  "ENOTFOUND",
  "EAI_AGAIN",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

export const idempotencyKey = z
  .string()
  .regex(/^[A-Za-z0-9\-_.:~+/=]{1,128}$/)
  .optional()
  .describe(
    "Idempotency-Key to send with a paid start: 1 to 128 characters, letters, digits and - _ . : ~ + / =. Leave it out to send a new one. If the answer is lost, check for what may have started before you send it again, even with the same key.",
  );

type PaidStart = Readonly<{
  path: string;
  body: Record<string, unknown>;
  what: string;
  check: string;
  object?: string;
  complete?: (answer: Record<string, unknown>) => boolean;
  note?: string;
}>;

export async function paidStart(
  client: Pick<GridlineClient, "post" | "startDeadlineMs">,
  args: Record<string, unknown>,
  start: PaidStart,
): Promise<unknown> {
  if (args.dry_run === true) return client.post(start.path, start.body);
  const key = typeof args.idempotency_key === "string" ? args.idempotency_key : randomUUID();
  const ms = client.startDeadlineMs ?? START_DEADLINE_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`The request took longer than ${ms / 1000} s.`)),
        ms,
      );
    });
    const request = client.post(start.path, start.body, {
      headers: { [KEY_HEADER]: key },
      keepalive: false,
      redirect: "manual",
    });
    const answer = await Promise.race([request, late]);
    const reply = (answer ?? {}) as Record<string, unknown>;
    const { id, object } = reply;
    if (
      typeof id !== "string" ||
      id === "" ||
      (start.object !== undefined && object !== start.object) ||
      start.complete?.(reply) === false
    )
      throw new GridlineApiError("Invalid response shape", 200, {
        code: "remote_contract_invalid",
      });
    return answer;
  } catch (error) {
    throw startError(error, key, start);
  } finally {
    clearTimeout(timer);
  }
}

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

function neverSent(error: GridlineApiError): boolean {
  const cause = error.cause as { code?: unknown; cause?: { code?: unknown } } | undefined;
  return error.status === 0 && NEVER_SENT.has(cause?.cause?.code ?? cause?.code);
}

function startError(thrown: unknown, key: string, start: PaidStart): GridlineApiError {
  const { what, check, note } = start;
  const error =
    thrown instanceof GridlineApiError
      ? thrown
      : new GridlineApiError(
          `Request failed: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
          0,
        );
  const say = (message: string, code = error.code) =>
    new GridlineApiError(message, error.status, { code, param: error.param, type: error.type });
  const unsure = (failed: string) =>
    say(
      `${failed} A billed ${what} may have started; check ${check} before retrying. It can take a few minutes to appear there, and a retry can bill another one. This request used Idempotency-Key ${key}.${note === undefined ? "" : ` ${note}`}`,
    );
  if (error.status >= 300 && error.status < 400)
    return unsure(
      `Gridline answered with a redirect (HTTP ${error.status}), which was not followed.`,
    );
  const server = error.cause instanceof GridlineApiError ? error.cause : error;
  if (server.code === "idempotency_key_in_use")
    return say(
      `An earlier request with Idempotency-Key ${key} is still being processed, so a billed ${what} may have started. This request started nothing. Check ${check} before retrying.`,
      server.code,
    );
  if (server.code === "idempotency_key_reused" || server.message.includes(KEY_REUSED))
    return say(
      `Idempotency-Key ${key} was already used for a different request, which may have started a billed ${what}. This request started nothing. Check ${check}. Use a new key for a new ${what}.`,
      "idempotency_key_reused",
    );
  if (server.code === "idempotency_object_gone")
    return say(
      `The ${what} that Idempotency-Key ${key} started no longer exists. This request started nothing. Use a new key to start another one.`,
      server.code,
    );
  if ((error.status >= 400 && error.status < 500) || neverSent(error))
    return say(`${sentence(error.message)} This request started no billed ${what}.`);
  return unsure(
    error.status < 500
      ? sentence(error.message)
      : `Gridline request failed: HTTP ${error.status}.${error.reason === null ? "" : ` The server said: "${error.reason}"${sentence(error.reason).slice(error.reason.length)}`}`,
  );
}
