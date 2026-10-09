# Searchtool browser engine

Google AI-mode search and rendered-page retrieval through a Chrome/Chromium remote-debugging endpoint. This is the core-engine stage of reconstructed repository history; Pi registration is added in the next commit.

## Project structure

```text
lib/
  aimode.ts        Browser connection, search answers and rendered HTML retrieval
  page-loading.ts Navigation, network activity and content-settling checks
  markdown.ts     HTML-to-Markdown conversion and citation/source formatting
  webpage.ts      Main-page extraction and keyword context windows
package.json      Runtime dependencies, including the shared chatbot launcher
package-lock.json Exact resolved dependency tree
```

## Inputs, outputs and operation

`runAimodeQuery` accepts a query, browser connection options and an optional paired follow-up. It opens a Google AI-mode tab, waits for an answer and returns Markdown, sources and status. `fetchPageHtml` loads a URL and returns its rendered HTML; `extractMainContent` converts that HTML into main-content Markdown. `extractWindows` selects text around a keyword or phrase.

Install the recorded dependencies before importing the TypeScript modules with a Node version supporting TypeScript stripping. The local `chatbot` dependency resolves to `../../Dev/chatbot`; browser launching remains in that project's shared launcher. Search requires a usable browser profile and network access. Page retrieval and conversion are separate from search.

## Reconstructed history

This commit is a logical core-engine split from the archived runtime prepared on 13 September 2026. The source archive SHA-256 is `8cfb47b761a4d710f469dfc4622e6d6932bb42a4c8611b96199eb6501913fcdd`. These commits are created now and do not assert original development dates or an independently recovered earlier revision. The engine sources and lockfile retain their archived bytes. The package's Pi registration is deferred until the adapter commit; this README describes the reconstructed stage.
