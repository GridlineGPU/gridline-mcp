import { expect, test } from "bun:test";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stage } from "./stage";

test("both npm identities ship the same executable MCP bundle", async () => {
  const bundle = "#!/usr/bin/env node\nconsole.log('fixture');\n";
  const output = await stage(async (dir) => {
    if (!dir) throw new Error("Expected a staging directory");
    await mkdir(dir, { recursive: true });
    const mainPath = join(dir, "main.js");
    const noticesPath = join(dir, "THIRD_PARTY_NOTICES.md");
    await writeFile(mainPath, bundle, { mode: 0o755 });
    await writeFile(noticesPath, "fixture notices");
    return { mainPath, noticesPath, packages: [] };
  });

  const root = join(import.meta.dir, "..");
  const release = await Bun.file(join(root, "package.json")).json();
  const registry = await Bun.file(join(root, "server.json")).json();
  expect(registry.name).toBe("io.github.GridlineGPU/mcp");
  expect(registry.version).toBe(release.version);
  expect(registry.packages).toContainEqual(expect.objectContaining({
    registryType: "npm",
    identifier: "@basegrad/mcp",
    version: release.version,
    transport: { type: "stdio" },
  }));
  expect(registry.remotes).toContainEqual(expect.objectContaining({
    type: "streamable-http",
    url: "https://api.basegrad.com/mcp",
  }));

  for (const [folder, name, command] of [
    ["gridline", "@gridlinegpu/mcp", "gridline-mcp"],
    ["basegrad", "@basegrad/mcp", "basegrad-mcp"],
  ] as const) {
    const dir = join(output, folder);
    const manifest = await Bun.file(join(dir, "package.json")).json();
    expect(manifest.name).toBe(name);
    expect(manifest.version).toBe(release.version);
    expect(manifest.mcpName).toBe(registry.name);
    expect(manifest.bin).toEqual({ [command]: "dist/main.js" });
    const executable = join(dir, manifest.bin[command]);
    expect(await Bun.file(executable).text()).toBe(bundle);
    expect((await stat(executable)).mode & 0o100).toBe(0o100);
  }
});

test("manual registry dispatch requires only the Basegrad upload", async () => {
  const workflow = await Bun.file(".github/workflows/mcp-registry.yml").text();
  expect(workflow).toContain(`"@basegrad/mcp@$version"`);
  expect(workflow).toContain("BASEGRAD_PUBLISH_READY");
  expect(workflow).toContain(".bin/basegrad-mcp");
  expect(workflow).not.toContain("@gridlinegpu/mcp@");
  expect(workflow).not.toContain("gridline-mcp");
});
