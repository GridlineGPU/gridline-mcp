import { z } from "zod";

export const CREDENTIAL_KEY =
  /(apikey|secret|password|passwd|credentials?|authorization|token)$|^frontier(api)?(key|secret|token)$/;
export const isCredentialKey = (key: string): boolean =>
  CREDENTIAL_KEY.test(key.toLowerCase().replace(/[^a-z0-9]/g, ""));
export const REDACTED = "[redacted]";

const publicFields = new Set([
  "confirm_spend",
  "dry_run",
  "hyperparameters",
  "input_file_id",
  "lora_rank",
  "max_tokens",
  "max_usd",
  "method",
  "model",
  "n_epochs",
  "options",
  "spend_cap_usd",
  "temperature",
  "training_file",
  "validation_file",
  "validation_split",
]);

export function unknownFields(keys: readonly string[], supported: readonly string[]): string {
  const names = keys.map((key) => JSON.stringify(publicFields.has(key) ? key : REDACTED));
  const fields =
    supported.length === 0
      ? "This tool takes no inputs."
      : supported.length === 1
        ? `The only supported field is ${supported[0]}.`
        : `Supported fields are ${supported.join(", ")}.`;
  return `Unrecognized ${names.length === 1 ? "key" : "keys"}: ${names.join(", ")}. ${fields}`;
}

export function strictInput<T extends z.ZodRawShape>(shape: T) {
  return z.strictObject(shape, {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? unknownFields(issue.keys, Object.keys(shape))
        : undefined,
  });
}
