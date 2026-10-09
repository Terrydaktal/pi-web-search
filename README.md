# Searchtool

A Google AI-mode browser engine with a Pi extension exposing `search`, `fetch` and `extract`. This snapshot is the recovered baseline before the subsequent repairs.

## Project structure

```text
index.ts          Pi tool registration, arguments, progress and result formatting
lib/
  aimode.ts        Browser connection, search answers and rendered HTML retrieval
  page-loading.ts Navigation, network activity and content-settling checks
  markdown.ts     HTML-to-Markdown conversion and citation/source formatting
  webpage.ts      Main-page extraction and keyword context windows
package.json      Runtime dependencies and Pi extension entry point
package-lock.json Exact resolved dependency tree
```

## Inputs, outputs and operation

Pi passes a query to `search`; the engine opens a Google AI-mode tab and returns Markdown with source URLs. `query` plus `followUp` asks a second question within that call. `fetch` takes a source URL, waits for rendered page content and returns main-content Markdown. `extract` takes a URL and phrase and returns surrounding text windows. The extension bounds the displayed output and saves full oversized results to temporary files.

Install dependencies first. The shared browser launcher is supplied by the local `chatbot` dependency at `../../Dev/chatbot`. Link this directory into your Pi extensions directory or list it in the agent's extension settings, then restart Pi or reload its extensions. The default browser debugging endpoint is `127.0.0.1:9233`; a dedicated browser profile is used for Google interaction.

This baseline closes completed search tabs; its paired follow-up does not continue a previous completed call. It also retains the historical pending-search lookup and temporary-output behavior. Later commits repair conversation ownership, turn verification, cancellation and output storage.

## Reconstructed history

The two initial commits logically separate engine and adapter from the same runtime archive prepared on 13 September 2026, SHA-256 `8cfb47b761a4d710f469dfc4622e6d6932bb42a4c8611b96199eb6501913fcdd`. They are reconstructed now, not backdated original commits. Together their seven runtime files reproduce the recovered snapshot exactly. No older README, CLI or test suite was recovered; this stage's README was written for the reconstruction.
