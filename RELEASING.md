# Releasing @basegrad/mcp

## First public release

Stage both artifacts and test both commands as described below. Publish only the reviewed
`@basegrad/mcp` tarball with public access using an authorized npm account. Keep
`BASEGRAD_PUBLISH_READY` and `PUBLISH_MCP_REGISTRY` unset during the first release.
Do not tag to bootstrap npm. Verify the registry integrity against the tarball, install
the exact version in a clean directory and check that `basegrad-mcp` responds to
initialization and tool discovery. Only then deprecate `@gridlinegpu/mcp` with a
notice pointing to `@basegrad/mcp`. Keep the existing package available.

## Subsequent releases

Publishing is automated by [`.github/workflows/release.yml`](.github/workflows/release.yml) when you push a version tag. The workflow publishes the npm package, then the Official MCP Registry entry (`io.github.GridlineGPU/mcp`) via `mcp-publisher` with GitHub OIDC.

## One-time setup

1. **npm trusted publisher (no token)** — on npmjs.com, `@basegrad/mcp` → Settings → Trusted publishing, add GitHub Actions with organization `GridlineGPU`, repository `gridline-mcp`, workflow `release.yml`. The workflow publishes with GitHub OIDC (`permissions.id-token: write`, npm >= 11.5.1); no `NPM_TOKEN` secret is used.
2. **No MCP Registry secret for OIDC** — `mcp-publisher login github-oidc` uses the workflow’s GitHub Actions OIDC token (`permissions.id-token: write`). That path works for the **organization** namespace `io.github.GridlineGPU/*`. Interactive `mcp-publisher login github` (device flow) cannot prove org ownership today; use this workflow or a PAT with `read:org` instead. See [MCP Registry authentication](https://modelcontextprotocol.io/registry/authentication).
3. Confirm Actions are enabled for this repository and that tag pushes can run workflows.

Allow direct npm publication, leave the environment blank and set `BASEGRAD_PUBLISH_READY=true` only when trusted publishing is ready. Keep the separate MCP Registry gate off pending its own verification.

## Cut a release

1. Bump the version everywhere it is declared (`package.json`, `server.json` including `packages[].version`, `src/version.ts`) and update `server.json`’s `description` if needed. Open a PR and merge to `main`.
2. On the merge commit on `main`:

   ```sh
   git checkout main
   git pull origin main
   git tag v0.1.9
   git push origin v0.1.9
   ```

   Replace `0.1.9` with the version you bumped to. The tag **must** match `package.json` / `server.json` / `src/version.ts` or the workflow fails before publishing.
3. Watch the **Release** workflow. It runs tests, builds, `npm publish --access public --provenance`, then `mcp-publisher publish` if the repository variable `PUBLISH_MCP_REGISTRY` is `true`. Without it, the registry keeps its current version. To publish an existing version there later, run the `MCP Registry` workflow with its tag.

Do not run `npm publish` or `mcp-publisher` locally for a normal release; the tag is the release switch.

## Verify both package names locally

Run `bun scripts/stage.ts` after installing the locked dependencies. Set `STAGE` to the
printed directory. With a disposable home directory and no tokens configured, check the
two packages offline.

```sh
npm pack --offline --dry-run "$STAGE/gridline"
npm pack --offline --dry-run "$STAGE/basegrad"
bun test src/dist.test.ts -t "answers MCP initialize and tools/list"
cmp "$STAGE/gridline/dist/main.js" "$STAGE/basegrad/dist/main.js"
```

The two packages use the same bundle. The compatibility package provides `gridline-mcp`
and the proposed `@basegrad/mcp` package provides `basegrad-mcp`. Staging does not publish
either package. Keep the existing registry install until the new package is available and
verified. Confirm npm scope access and trusted publishing before scheduling the release.
