# salt-and-prepper/clio-mcp

A fork of [oktopeak/clio-mcp](https://github.com/oktopeak/clio-mcp) that
carries tools we need before upstream ships them. Every change is offered
upstream; once upstream releases it, the fork drops its copy.

## Branches and tags

- **`main`** tracks upstream `main` unchanged.
- **Feature branches** (for example `feat/communications`) start from
  upstream `main`. Each one is also the branch of its upstream pull request,
  so it carries only the feature: no fork metadata.
- **`ellwood`** is the release branch: upstream's latest release tag plus our
  pending features (cherry-picked), plus the fork-only commits below.
- **Tags** `v<upstream version>-ellwood.<n>` on `ellwood` build a release
  with [`.github/workflows/release.yml`](.github/workflows/release.yml).

## What differs from upstream on `ellwood`

- **Tools:** Clio Communications (logged emails and phone calls):
  `list_communications` and `get_communication` (reads), and
  `create_communication` and `update_communication` (writes; no delete);
  `search_matters` (find matters by text and filters); and file exchange with
  the caller through a shared folder (`download_document`,
  `get_upload_folder`, `upload_document` limited to the caller's folder). See
  `CHANGELOG.md`.
- **Behaviour:** lists return `next_cursor` instead of `next_page_token`
  (Paperclip hides fields named like credentials), and writes that only add
  records carry `destructiveHint: false`.
- **Not upstream yet:** the 2.5.0-ellwood.4 to .10 changes (lookups, list
  filters, upload clean-up, download redirect fix, web links, billing and
  trust reads, get_current_user, document metadata and versions, matter
  timeline) were made on `ellwood` directly (no `feat/*`
  branch). They need splitting off upstream `main` if
  they are ever offered upstream.
- **Dependencies:** zod 4 instead of zod 3 (an advisory fixed only in zod 4).
- **Package:** published as `@salt-and-prepper/clio-mcp`, never to npm. The
  release attaches the `npm pack` tarball, `SHA256SUMS`, `SHA512SUMS` and
  `integrity.txt` (the npm lockfile integrity), with a build provenance
  attestation:

  ```sh
  gh attestation verify salt-and-prepper-clio-mcp-<version>.tgz --repo salt-and-prepper/clio-mcp
  ```

  Consumers install it under upstream's name with an npm alias, so imports
  stay `@oktopeak/clio-mcp/lib`.
- **Metadata:** `repository` and `bugs` point here. `server.json` carries
  the fork version but is not published to the MCP Registry.
- **Tests:** `versionSync.test.ts` accepts a pre-release suffix on the
  changelog heading. Everything else, upstream CI included, is unchanged.

## Rules

- The fork is public: no secrets, no client data, synthetic fixtures only.
- Workflows use GitHub-owned actions pinned to full commit SHAs.

Consumer: the apps-catalog `apps/clio-mcp` adapter (Paperclip's Clio
connector).
