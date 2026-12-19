# Public snapshot and repository maintenance

This repository is the public distribution of KYNTHARA FemBot. It is maintained
as an isolated source snapshot rather than as a mirror of a maintainer's
development workspace. The public branch is `main`; its initial publication
used a single root commit so unrelated workspace history was not imported.

## What belongs in the public repository

The public source tree contains the runnable application, its tests, reviewed
documentation, configuration template, dependency manifests, licence and
the CI workflow. The repository should not contain deployment state or
machine-specific outputs.

Expected exclusions include:

- `.env`, `env.txt`, service tokens, API keys, private keys and credential files;
- Discord exports, server transcripts, user uploads, screenshots and logs;
- SQLite databases, persistent memory, research workspaces and local state;
- benchmark reports or model-evaluation output produced on a maintainer's
  machine;
- dependency directories, caches, coverage data, archives and compiled binaries;
- personal home-directory paths or environment-specific hostnames.

The tracked-tree checks and `scripts/verify-snapshot.js` enforce a subset of
these rules. They are not a substitute for human review of newly added files,
external release assets, hosted services or a deployment's runtime environment.

## Checks required for a public change

Run these checks from a clean checkout before publishing a documentation or
source change:

```bash
npm ci
npm test
npm run check
npm audit
```

`npm run check` validates syntax, imports, the English-only tree and the
tracked-file secret scan. The CI workflow repeats the project checks on the
supported Node.js versions. A green CI run does not prove live model quality,
deployment configuration or the privacy of a third-party service.

## Credentials and external services

Never commit a live Discord token, Gemini API key, OpenCode/TinyFish key or
deployment credential. Configure secrets through the deployment environment
or a local, untracked `.env` file. If a credential may have been exposed,
revoke or rotate it at the issuing provider; deleting a file is not sufficient.

Optional cloud providers and public retrieval services have their own data
handling terms. The Gemini path has a separate data-flow explanation in
[HYBRID-AI.md](HYBRID-AI.md) and links to Google's
[Gemini API Additional Terms](https://ai.google.dev/gemini-api/terms).
Do not describe a third-party API as private or zero-retention unless its
current terms explicitly support that claim.

## Contribution and release discipline

- Keep normal project development and public distribution in this repository.
- Do not add generated reports, local databases or real user data to a change.
- Do not force-push or rewrite shared history to remove ordinary mistakes; rotate
  exposed credentials and remove sensitive data from future snapshots.
- Review the full diff, resulting tree, CI status and any release assets before
  publishing a release.
- Keep the repository licence and security reporting instructions accurate.

This document describes the current public repository policy. It does not
catalogue private workspaces, historical credentials, old archives or
maintainer-specific machine paths.
