# Repository hygiene: public tree and verification boundaries

This page describes what is part of the public KYNTHARA FemBot repository and
what the repository's automated checks can prove. It does not inventory
maintainer workspaces or private development systems.

## 1. Public tree

The published tree is source-oriented. It contains application code, tests,
Markdown documentation, JSON fixtures/configuration, PowerShell and shell
scripts, dependency manifests, the licence and the CI workflow.

The tree is not intended to contain:

| Category | Expected state |
| --- | --- |
| Runtime configuration | Only `.env.example`; no live `.env` or `env.txt` |
| Credentials | No Discord tokens, API keys, private keys or embedded basic-auth URLs |
| Runtime state | No databases, memory stores, logs or research workspaces |
| Generated output | No benchmark reports, evaluation output, coverage or build directories |
| Dependencies | No `node_modules/` or vendored dependency tree |
| Archives and binaries | No ZIP/TAR archives, executables, native libraries or generated model files |
| Personal data | No real Discord exports, personal home paths, screenshots or private transcripts |

`.gitignore` excludes local configuration, databases, logs, archives, generated
reports, dependency directories and editor noise. Ignore rules prevent future
accidental additions; they do not remove a file that has already been committed.

## 2. Automated checks

```bash
npm run check:secrets
node scripts/check-secrets.js --json
node scripts/check-secrets.js --all-history
node scripts/check-secrets.js --selftest
```

The secret scanner checks the tracked tree for known credential shapes,
private-key blocks, credential-looking assignments and personal paths. Its
self-test exercises synthetic canaries. Findings are reported by file, line,
rule and a value fingerprint/length; the scanner is designed not to print the
matched secret itself.

The English-only checker enforces English developer-maintained text while
allowing documented runtime language data in the specific files listed in
`scripts/english-only-exceptions.json`. It is a review gate, not a guarantee
that every string in the application is suitable for every language.

## 3. What the checks do not prove

- A clean tracked-tree scan does not inspect untracked local files, a running
  deployment's environment, external logs, hosted secrets or third-party
  service accounts.
- Pattern matching cannot detect every secret assembled dynamically or every
  proprietary value encoded or encrypted in an arbitrary format.
- Git scans do not inspect files stored outside the repository or data held by
  third-party services.
- Dependency audit results are tied to the lockfile and the advisory database
  available when the audit runs.
- A passing secret scan does not prove the application is free of security
  vulnerabilities.

The public repository's history begins with its isolated publication snapshot.
That is a property of this repository only; it is not a statement about the
contents or security of any separate local or hosted environment.

## 4. Review checklist for changes

Before merging or publishing a change, review:

1. the complete diff and all newly added files;
2. whether any sample value is a real identifier, credential or personal detail;
3. whether new runtime files need an entry in the English-only exception list;
4. whether generated files, logs, local databases or personal benchmark output
   have been added;
5. the output of `npm test`, `npm run check` and `npm audit`;
6. the resulting public tree and any release assets.

For the source snapshot and release policy, see
[PUBLIC-RELEASE.md](PUBLIC-RELEASE.md).
