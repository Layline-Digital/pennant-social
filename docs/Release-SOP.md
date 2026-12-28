# Release SOP

Author: Alan Woodyard

A Pennant Social release is complete only when the new version is written through every file in this procedure, the local gates pass, GitHub has a full release, the CI assets are attached, Cloudflare Pages and Workers are updated, and the live HTTP and SHA-256 checks match.

## 1. Version parity

Put the same version, `X.Y.Z`, in every file below before you tag:

- `package.json`
- `apps/hoist-desktop/src-tauri/tauri.conf.json`
- `apps/hoist-desktop/src-tauri/Cargo.toml` package version
- `apps/hoist-web/package.json`
- `apps/hoist-cli/package.json`
- `packages/core/package.json`
- `workers/pennant-mcp/package.json`
- `registry/com.laylinedigital.pennant-mcp/server.json`
- `sites/pennant-landing/_redirects`
- `sites/pennant-landing/dist/_redirects`
- `docs/Quickstart.md`
- `.github/workflows/desktop-release.yml`
- `.github/workflows/verify-binaries.yml`

The redirects, the quickstart, and the workflow tag fallbacks must name that version on the download targets:

- `Pennant.Social_X.Y.Z_x64-setup.exe`
- `Pennant.Social_X.Y.Z_x64_en-US.msi`
- `Pennant.Social_X.Y.Z_universal.dmg`
- `Pennant.Social_X.Y.Z_amd64.AppImage`
- `Pennant.Social_X.Y.Z_amd64.deb`
- `Pennant.Social-X.Y.Z-1.x86_64.rpm`
- `pennant-cli-vX.Y.Z-portable.zip`
- `pennant-social-X.Y.Z.tgz`

`desktop-release.yml` falls back to `vX.Y.Z` when the run is not on a tag. `verify-binaries.yml` defaults its release tag input to `vX.Y.Z`. Update both strings with the new version.

From the repo root, run:

```
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\Check-VersionParity.ps1
```

Pass `-Version X.Y.Z` to check against a chosen version. With no argument, the script reads the `version` field in the root `package.json`. It prints PASS or FAIL for each file above. It exits non-zero when any file disagrees, when a listed file is missing, or when any listed file still contains a `0.2.x` version. Passing `-Version` as a `0.2.x` value does not waive the stale `0.2.x` failure.

Delete every leftover `0.2.x` download name from the redirects, the quickstart, and the workflows.

## 2. Local gates

Run these commands from the repo root on the commit you will tag. Stop on the first failure.

```
npm test
npm run build:web
cargo test --manifest-path apps\hoist-desktop\src-tauri\Cargo.toml --offline --lib
npm run tauri:build
```

`npm run build:web` rewrites the landing og:image. If `sites/pennant-landing/og-image.svg` changes only in line endings, restore that file before the release commit.

`apps/hoist-desktop/src-tauri/Cargo.toml` pins `bosun-core` to one commit of `https://github.com/Bosun-PKM-Tools/marlinspike.git`. Fetch that rev into the Cargo git cache once, then run the offline library test. Do not point `bosun-core` back at a sibling directory. `desktop-release.yml` and `ios-build.yml` do not check out a second repository. Cargo fetches the pinned commit during those builds.

## 3. GitHub Release

Tag the release commit `vX.Y.Z`. The tag must match the root `package.json` version.

A push of `v*` starts `.github/workflows/desktop-release.yml` and `.github/workflows/ios-build.yml`.

`desktop-release.yml` sets `releaseDraft: false` and `prerelease: false`. Leave both false. GitHub serves `/releases/latest/download/` from the newest release that is not a draft and not a prerelease. A prerelease or a draft leaves `latest` on the previous full release, and the landing redirects then serve the old binaries.

The desktop matrix builds these assets:

- Windows on `windows-latest`: `.exe` and `.msi`
- macOS on `macos-latest` with `--target universal-apple-darwin`: `.dmg`
- Linux on `ubuntu-22.04`: `.AppImage`, `.deb`, and `.rpm`

The `package-cli-assets` job then uploads `pennant-cli-vX.Y.Z-portable.zip` and `pennant-social-X.Y.Z.tgz`.

The `publish-checksums` job downloads the built assets and writes one UTF-8 `SHA256SUMS.txt` with no BOM. The file covers `.exe`, `.msi`, `.dmg`, `.deb`, `.rpm`, `.AppImage`, `.zip`, and `.tgz`. The job uploads that file to the same release.

`ios-build.yml` runs on `macos-26`, builds a signed IPA, and uploads it to TestFlight. The IPA is a workflow artifact. It is not a `/releases/latest/download/` file, and it is not a line in `SHA256SUMS.txt`.

If you create the GitHub Release by hand, create a full release on tag `vX.Y.Z`. Do not mark it as a prerelease.

## 4. Cloudflare Pages and Workers

Update both landing redirect files before you publish:

- `sites/pennant-landing/_redirects`
- `sites/pennant-landing/dist/_redirects`

Publish the landing tree to the Cloudflare Pages project that serves `https://pennant.laylinedigital.com`. Each live `/download/` rule must return HTTP 302 to `https://github.com/Layline-Digital/pennant-social/releases/latest/download/` plus the new asset name.

Build `apps/hoist-web` and keep `apps/hoist-web/dist` as the local deck served by the daemon at `http://127.0.0.1:7420/`. Desktop and CLI installers stay on `/releases/`.

Deploy each worker from its own directory so Wrangler reads the `name` in that `wrangler.toml`:

```
npx wrangler deploy
```

Run the command in `workers/pennant-mcp` for worker `pennant-mcp`, in `workers/hosted-relay` for worker `pennant-hosted-relay`, and in `workers/nip05-relay` for worker `pennant-nip05-relay`.

Keep worker secrets in Wrangler. Do not copy them into the repo. After the MCP deploy, `https://pennant.laylinedigital.com/mcp/` must still answer.

## 5. Live HTTP and SHA-256 checks

Do not mark the release done until every check below passes.

1. `gh release view vX.Y.Z` shows a full release. It is not a draft and not a prerelease.
2. Each URL returns HTTP 200, and `latest` is this tag:
   - `https://github.com/Layline-Digital/pennant-social/releases/latest/download/Pennant.Social_X.Y.Z_x64-setup.exe`
   - `https://github.com/Layline-Digital/pennant-social/releases/latest/download/Pennant.Social_X.Y.Z_x64_en-US.msi`
   - `https://github.com/Layline-Digital/pennant-social/releases/latest/download/Pennant.Social_X.Y.Z_universal.dmg`
   - `https://github.com/Layline-Digital/pennant-social/releases/latest/download/Pennant.Social_X.Y.Z_amd64.AppImage`
   - `https://github.com/Layline-Digital/pennant-social/releases/latest/download/Pennant.Social_X.Y.Z_amd64.deb`
   - `https://github.com/Layline-Digital/pennant-social/releases/latest/download/Pennant.Social-X.Y.Z-1.x86_64.rpm`
   - `https://github.com/Layline-Digital/pennant-social/releases/latest/download/pennant-cli-vX.Y.Z-portable.zip`
   - `https://github.com/Layline-Digital/pennant-social/releases/latest/download/pennant-social-X.Y.Z.tgz`
   - `https://github.com/Layline-Digital/pennant-social/releases/latest/download/SHA256SUMS.txt`
3. Download `SHA256SUMS.txt` and each asset. Hash each file with SHA-256. The digest must equal the matching line. Each line is 64 lowercase hex digits, two spaces, then the filename. The file is UTF-8 and has no BOM.
4. Each landing slug returns HTTP 302 to the matching `releases/latest/download` URL for this version:
   - `https://pennant.laylinedigital.com/download/windows-exe`
   - `https://pennant.laylinedigital.com/download/windows-msi`
   - `https://pennant.laylinedigital.com/download/mac`
   - `https://pennant.laylinedigital.com/download/mac-universal`
   - `https://pennant.laylinedigital.com/download/linux-appimage`
   - `https://pennant.laylinedigital.com/download/linux-deb`
   - `https://pennant.laylinedigital.com/download/linux-rpm`
   - `https://pennant.laylinedigital.com/download/cli`
   - `https://pennant.laylinedigital.com/download/cli-windows`
   - `https://pennant.laylinedigital.com/download/npm`
5. `https://pennant.laylinedigital.com/mcp/` answers after the worker deploy.

On Windows, hash a downloaded file with:

```
Get-FileHash -Algorithm SHA256 -Path .\Pennant.Social_X.Y.Z_x64-setup.exe
```

The `Hash` value must match the `SHA256SUMS.txt` line for that filename. Compare without regard to letter case.
