import { tmpdir } from "node:os";
import { copyFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { buildDist } from "./build";

const root = resolve(import.meta.dir, "..");

export async function stage(build = buildDist) {
  const manifest = await Bun.file(join(root, "package.json")).json();
  delete manifest.scripts;
  delete manifest.devDependencies;
  const output = await mkdtemp(join(tmpdir(), "mcp-stage-"));
  const bundle = await build(join(output, "build"));

  for (const [folder, name, bin] of [
    ["gridline", manifest.name, manifest.bin],
    ["basegrad", "@basegrad/mcp", { "basegrad-mcp": manifest.bin["gridline-mcp"] }],
  ] as const) {
    const dir = join(output, folder);
    await mkdir(join(dir, "dist"), { recursive: true });
    await copyFile(bundle.mainPath, join(dir, "dist/main.js"));
    await copyFile(bundle.noticesPath, join(dir, "THIRD_PARTY_NOTICES.md"));
    for (const file of ["LICENSE", "README.md"]) {
      await copyFile(join(root, file), join(dir, file));
    }
    await writeFile(join(dir, "package.json"), JSON.stringify({ ...manifest, name, bin }, null, 2) + "\n");
  }
  return output;
}

if (import.meta.main) console.log(await stage());
