# Releasing @gridlinegpu/mcp

Publishing is automated by [`.github/workflows/release.yml`](.github/workflows/release.yml) when you push a version tag. The workflow publishes the npm package, then the Official MCP Registry entry (`io.github.GridlineGPU/mcp`) via `mcp-publisher` with GitHub OIDC.

## One-time setup

1. **npm Automation token** — create a granular or classic npm token that can publish `@gridlinegpu/mcp`, then add it as the repository secret `NPM_TOKEN` (Settings → Secrets and variables → Actions).
2. **No MCP Registry secret for OIDC** — `mcp-publisher login github-oidc` uses the workflow’s GitHub Actions OIDC token (`permissions.id-token: write`). That path works for the **organization** namespace `io.github.GridlineGPU/*`. Interactive `mcp-publisher login github` (device flow) cannot prove org ownership today; use this workflow or a PAT with `read:org` instead. See [MCP Registry authentication](https://modelcontextprotocol.io/registry/authentication).
3. Confirm Actions are enabled for this repository and that tag pushes can run workflows.

## Cut a release

1. Bump the version everywhere it is declared (`package.json`, `server.json` including `packages[].version`, `src/version.ts`) and update `server.json`’s `description` if needed. Open a PR and merge to `main`.
2. On the merge commit on `main`:

   ```sh
   git checkout main
   git pull origin main
   git tag v0.1.8
   git push origin v0.1.8
   ```

   Replace `0.1.8` with the version you bumped to. The tag **must** match `package.json` / `server.json` / `src/version.ts` or the workflow fails before publishing.
3. Watch the **Release** workflow. It runs tests, builds, `npm publish --access public --provenance`, then `mcp-publisher publish`.

Do not run `npm publish` or `mcp-publisher` locally for a normal release; the tag is the release switch.
