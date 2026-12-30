import { type BigIntStats, constants } from "node:fs";
import { link, lstat, mkdtemp, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { GridlineApiError } from "./client.ts";

const conflict = (overwrite: boolean) =>
  new GridlineApiError(
    overwrite
      ? "Choose a different output path."
      : "The output path already exists. Choose a new path or set overwrite to true to replace the file.",
    409,
    { param: "output_path" },
  );

async function checkOutput(path: string, overwrite: boolean) {
  const file = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (file === null) return;
  if (!file.isFile() || (overwrite && file.nlink !== 1n))
    throw new GridlineApiError(
      "Choose a different output path. Gridline can replace only a regular file.",
      400,
      { param: "output_path" },
    );
  if (!overwrite) throw conflict(false);
  return file;
}

function checkIdentity(original: BigIntStats, current: BigIntStats | undefined) {
  if (
    !current?.isFile() ||
    current.nlink !== 1n ||
    original.dev !== current.dev ||
    original.ino !== current.ino
  )
    throw conflict(true);
}

async function overwriteFile(path: string, original: BigIntStats, read: () => Promise<Uint8Array>) {
  const flags = constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await open(path, flags);
  try {
    checkIdentity(original, await file.stat({ bigint: true }));
    const bytes = await read();
    checkIdentity(original, await checkOutput(path, true));
    if (process.platform !== "win32") await file.chmod(0o600);
    await file.writeFile(bytes);
    await file.truncate(bytes.byteLength);
    checkIdentity(original, await checkOutput(path, true));
    return bytes.byteLength;
  } finally {
    await file.close();
  }
}

const overwriting = new Set<string>();

export async function saveDownload(
  path: string,
  overwrite: boolean,
  read: () => Promise<Uint8Array>,
): Promise<number> {
  const original = await checkOutput(path, overwrite);
  if (original) {
    const id = `${original.dev}:${original.ino}`;
    if (overwriting.has(id)) throw conflict(true);
    overwriting.add(id);
    try {
      return await overwriteFile(path, original, read);
    } finally {
      overwriting.delete(id);
    }
  }
  const folder = await mkdtemp(join(dirname(path), ".gridline-download-"));
  try {
    const pending = join(folder, "result");
    const probe = join(folder, "probe");
    const file = await open(pending, "wx", 0o600);
    let bytes: Uint8Array;
    try {
      await link(pending, probe).catch(() => {
        throw new GridlineApiError("Choose a different output path.", 400, {
          param: "output_path",
        });
      });
      await rm(probe);
      bytes = await read();
      await file.writeFile(bytes);
    } finally {
      await file.close();
    }
    await link(pending, path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") throw conflict(overwrite);
      throw error;
    });
    return bytes.byteLength;
  } finally {
    await rm(folder, { force: true, recursive: true });
  }
}
