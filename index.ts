/**
 * Pi extension: web tools backed by the chromium-chatbot browser profile.
 *
 * - `search`: sends a query to Google AI mode and returns the response as
 *   Markdown, including cited sources.
 * - `fetch`: fetches a URL and returns the page's main content as Markdown
 *   (Readability + turndown; handles JavaScript-rendered pages).
 * - `extract`: fetches a URL and returns the sections around a keyword or
 *   phrase (snippeting).
 *
 * All tools run against the logged-in browser profile and auto-launch the
 * browser if it is not running.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  truncateHead,
  formatSize,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { runAimodeQuery, fetchPageHtml } from "./lib/aimode.ts";
import { extractMainContent, extractWindows } from "./lib/webpage.ts";

export type SearchToolInput = {
  query: string;
};

export type FetchToolInput = {
  url: string;
};

export type ExtractToolInput = {
  url: string;
  query: string;
  contextChars?: number;
  maxMatches?: number;
};

const TOOL_NAMES = ["search", "fetch", "extract"];

/** Normalize a user-supplied URL: add https:// when no scheme is present. */
function normalizeUrl(raw: string): string {
  const url = raw.trim();
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url) ? url : `https://${url}`;
}

export default function (pi: ExtensionAPI) {
  // Custom tools are not active by default; enable all of them for every
  // session so the model (e.g. Qwen) can call them.
  pi.on("session_start", (event) => {
    const active = pi.getActiveTools();
    const toAdd = TOOL_NAMES.filter((name) => !active.includes(name));
    if (toAdd.length > 0) {
      pi.setActiveTools([...active, ...toAdd]);
    }
  });

  pi.registerTool({
    name: "search",
    label: "Search",
    description:
      "Search Google AI mode (Google Search AI) with a query and return the full AI mode response as Markdown, including cited sources. Optionally ask a follow-up question in the same session (richer responses, no re-navigation). Runs against the logged-in chromium-chatbot browser profile; the browser is auto-launched if not running.",
    promptSnippet: "Search Google AI mode and return the response",
    promptGuidelines: [
      "Use search when you need current web information, facts, news, or research that Google AI mode can answer.",
      "Write rich, directive queries (e.g. 'find insider comments, leaks, and prediction-market data that hint at X') — AI mode responds better to them than to bare questions.",
      "To drill down, pass followUp to ask a second question in the same session instead of making a fresh search call.",
      "The response includes a Sources section with URLs you can pass to fetch or extract to read the original pages.",
      "If search returns pending, the answer is incomplete and its Chrome tab remains open. Repeat the same query and followUp to resume that tab; do not start a replacement search or present partial text as complete.",
    ],
    parameters: Type.Object({
      query: Type.String({
        description: "The search query to send to Google AI mode",
      }),
      followUp: Type.Optional(
        Type.String({
          description:
            "Optional follow-up question to ask in the same AI mode session after the first response (e.g. to dig for leaks or narrow the answer).",
        })
      ),
    }),
    async execute(toolCallId, params, signal, onUpdate, _ctx) {
      const query = (params.query || "").trim();
      if (!query) {
        throw new Error("query is required");
      }
      const followUp = (params.followUp || "").trim() || undefined;

      onUpdate?.({
        content: [{ type: "text", text: `Searching Google AI mode: ${query}` }],
      });

      const result = await runAimodeQuery({
        query,
        followUp,
        signal,
        onProgress: (phase, detail) => {
          onUpdate?.({
            content: [
              { type: "text", text: detail ? `${phase} (${detail})` : phase },
            ],
          });
        },
      });

      // Truncate large responses to protect the LLM context; the full
      // Markdown is saved to a temp file and referenced.
      const truncation = truncateHead(result.markdown, {
        maxLines: DEFAULT_MAX_LINES,
        maxBytes: DEFAULT_MAX_BYTES,
      });

      let output = truncation.content;
      if (truncation.truncated) {
        const tempFile = join(tmpdir(), `search-${toolCallId}.md`);
        await writeFile(tempFile, result.markdown, "utf8");
        output += `\n\n[Output truncated: ${truncation.outputLines} of ${truncation.totalLines} lines`;
        output += ` (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).`;
        output += ` Full response saved to: ${tempFile}]`;
      }

      return {
        content: [{ type: "text", text: output }],
        details: {
          query,
          status: result.status,
          tabId: result.tabId,
          pageUrl: result.pageUrl,
          browserSession: result.browserSession,
          followUp: result.followUpMarkdown ? true : undefined,
          sources: result.sources,
          elapsedMs: result.elapsedMs,
        },
      };
    },
  });

  pi.registerTool({
    name: "fetch",
    label: "Fetch",
    description:
      "Fetch a web page and return its main content as Markdown. Uses the logged-in browser profile and handles JavaScript-rendered pages. Navigation chrome (nav, footers, sidebars) is stripped via Readability.",
    promptSnippet: "Fetch a web page's main content as Markdown",
    promptGuidelines: [
      "Use fetch to read the full content of a specific URL, e.g. a source returned by search.",
      "For long pages, consider extract to pull only the relevant part.",
    ],
    parameters: Type.Object({
      url: Type.String({
        description: "The URL to fetch",
      }),
    }),
    async execute(toolCallId, params, signal, onUpdate, _ctx) {
      const url = (params.url || "").trim();
      if (!url) {
        throw new Error("url is required");
      }
      const targetUrl = normalizeUrl(url);

      onUpdate?.({
        content: [{ type: "text", text: `Fetching: ${targetUrl}` }],
      });

      const page = await fetchPageHtml({
        url: targetUrl,
        signal,
        onProgress: (phase, detail) => {
          onUpdate?.({
            content: [
              { type: "text", text: detail ? `${phase} (${detail})` : phase },
            ],
          });
        },
      });

      const main = extractMainContent(page.html);
      const header = `# ${main.title || targetUrl}\n\n`;
      const fullText = header + main.markdown;

      const truncation = truncateHead(fullText, {
        maxLines: DEFAULT_MAX_LINES,
        maxBytes: DEFAULT_MAX_BYTES,
      });

      let output = truncation.content;
      if (truncation.truncated) {
        const tempFile = join(tmpdir(), `fetch-${toolCallId}.md`);
        await writeFile(tempFile, fullText, "utf8");
        output += `\n\n[Output truncated: ${truncation.outputLines} of ${truncation.totalLines} lines`;
        output += ` (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).`;
        output += ` Full content saved to: ${tempFile}]`;
      }

      return {
        content: [{ type: "text", text: output }],
        details: {
          url: targetUrl,
          finalUrl: page.finalUrl,
          title: main.title,
          usedReadability: main.usedReadability,
          elapsedMs: page.elapsedMs,
        },
      };
    },
  });

  pi.registerTool({
    name: "extract",
    label: "Extract",
    description:
      "Fetch a web page and return the sections around a keyword or phrase (snippeting). Useful for pulling the relevant part of a long page without reading the whole thing.",
    promptSnippet: "Extract the relevant part of a web page around a keyword",
    promptGuidelines: [
      "Use extract to pull the part of a page that discusses a specific keyword or phrase.",
      "Increase contextChars for more surrounding text; increase maxMatches for more occurrences.",
    ],
    parameters: Type.Object({
      url: Type.String({
        description: "The URL to fetch",
      }),
      query: Type.String({
        description: "The keyword or phrase to find on the page",
      }),
      contextChars: Type.Optional(
        Type.Number({
          description:
            "Characters of context before and after each match (default 400)",
        })
      ),
      maxMatches: Type.Optional(
        Type.Number({
          description: "Maximum number of matches to return (default 5)",
        })
      ),
    }),
    async execute(toolCallId, params, signal, onUpdate, _ctx) {
      const url = (params.url || "").trim();
      const query = (params.query || "").trim();
      if (!url) {
        throw new Error("url is required");
      }
      if (!query) {
        throw new Error("query is required");
      }
      const targetUrl = normalizeUrl(url);
      const contextChars = params.contextChars ?? 400;
      const maxMatches = params.maxMatches ?? 5;

      onUpdate?.({
        content: [
          { type: "text", text: `Extracting "${query}" from: ${targetUrl}` },
        ],
      });

      const page = await fetchPageHtml({
        url: targetUrl,
        signal,
        onProgress: (phase, detail) => {
          onUpdate?.({
            content: [
              { type: "text", text: detail ? `${phase} (${detail})` : phase },
            ],
          });
        },
      });

      const main = extractMainContent(page.html);
      const windows = extractWindows(main.markdown, query, contextChars, maxMatches);

      if (windows.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: `No matches for "${query}" on ${targetUrl}.`,
            },
          ],
          details: { url: targetUrl, matches: 0 },
        };
      }

      let output = `Found ${windows.length} match(es) for "${query}" on ${targetUrl}:\n\n`;
      for (const w of windows) {
        output += `--- Match ${w.index} (chars ${w.start}-${w.end}) ---\n`;
        output += w.text.trim() + "\n\n";
      }

      return {
        content: [{ type: "text", text: output }],
        details: { url: targetUrl, matches: windows.length },
      };
    },
  });
}
