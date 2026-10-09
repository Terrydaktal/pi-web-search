# Reconstructed repository history

Searchtool previously existed as unversioned source and deployed runtime
archives. This repository was created on 9 October 2026 with three logical
commits, using actual creation dates and Terrydaktal's Git identity.

| Commit | Source and scope |
| --- | --- |
| `0c57b96` — browser engine | Archived CDP engine, page monitor, Markdown conversion, extraction and dependency lock. Pi registration is deferred. |
| `59ac466` — Pi integration | Archived `index.ts` and exact package descriptor register `search`, `fetch` and `extract`. |
| Following repair commit | Current conversation-continuity repairs, cancellation, input/output bounds, safe output files, CLI, tests and documentation. |

The first two commits split **one recovered snapshot by responsibility**. They
are not two independently recovered versions. Their READMEs, ignore rules and
the first commit's core-only package descriptor were written for this
reconstruction. At the second commit, all seven recovered source files match
the archive byte for byte.

The archive was prepared on 13 September 2026. Its SHA-256 matches the preserved
runtime provenance record:

```text
8cfb47b761a4d710f469dfc4622e6d6932bb42a4c8611b96199eb6501913fcdd
```

[history-source.json](history-source.json) records the seven archived file
hashes. No earlier CLI, README or tests were recovered, so those are recorded
with the current changes rather than represented as archived implementations.
The baseline already includes the shared launcher, isolated signed-out initial
error recovery, numeric-counter tolerance and broader Readability fallback.

Archived module/extraction smoke checks and the real Pi extension-loader check
passed offline. The current suite passed **65/65 checks, zero skipped**, using
synthetic pages, isolated Chrome and installed Pi/Opsec integration fixtures.
These checks do not certify Google's changing live DOM. No Google query or
private transcript was used for this validation.

Only source, tests, dependency metadata and documentation are tracked. Local
Pi state, browser profiles, credentials, installed dependencies and captures
are excluded. The live working source was preserved while archived blobs were
staged directly into the repository index.
