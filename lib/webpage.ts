/**
 * Webpage content extraction and snippeting.
 *
 * - `extractMainContent`: runs Mozilla's Readability over a document HTML
 *   string (via JSDOM) to isolate the main content, then converts it to
 *   Markdown with the shared turndown setup. Falls back to cleaned page content
 *   when Readability finds nothing or selects only a small widget.
 * - `extractWindows`: finds matches for a keyword/phrase in a text and
 *   returns context windows around them (merging overlaps) — "grep with
 *   context" for webpages.
 */

import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';
import { buildTurndown } from './markdown.ts';

// ---------------------------------------------------------------------------
// Main content extraction
// ---------------------------------------------------------------------------

export interface MainContent {
  /** Best-known title (Readability's, else the document's). */
  title: string;
  /** Main content as HTML. */
  contentHtml: string;
  /** Main content as plain text. */
  text: string;
  /** Main content as Markdown. */
  markdown: string;
  /** True when Readability isolated content; false when we used broader page content. */
  usedReadability: boolean;
}

export function extractMainContent(html: string): MainContent {
  const dom = new JSDOM(html);
  const doc = dom.window.document;
  const fallbackDoc = doc.cloneNode(true) as Document;
  const fallbackRoot = fallbackDoc.querySelector('main, [role="main"]') || fallbackDoc.body || fallbackDoc.documentElement;
  // Compare against readable page content, not scripts or a large navigation
  // menu. Keep article headers, which often contain the title and introduction.
  for (const el of fallbackRoot.querySelectorAll(
    'script, style, noscript, template, nav, aside, [role="navigation"], [role="banner"], [role="contentinfo"], [hidden], [aria-hidden="true"]'
  )) el.remove();
  for (const el of fallbackRoot.querySelectorAll('header, footer')) {
    if (!el.closest('article')) el.remove();
  }
  const fallbackText = (fallbackRoot.textContent || '').trim();
  const pageLength = fallbackText.replace(/\s+/g, ' ').length;

  let title = doc.title || '';
  let contentHtml = '';
  let text = '';
  let usedReadability = false;

  try {
    // Readability mutates the document it is given, so pass a clone.
    const article = new Readability(doc.cloneNode(true) as any).parse();
    if (article && article.content) {
      const articleText = (article.textContent || '').trim();
      // Landing pages are not always articles. Readability can select an
      // activity widget and discard nearly all the actual sections. Prefer
      // broader content when it kept less than a fifth of a substantial page.
      const onlySmallFragment = pageLength > 2000 && articleText.replace(/\s+/g, ' ').length < pageLength * 0.2;
      if (!onlySmallFragment) {
        title = article.title || title;
        contentHtml = article.content;
        text = articleText;
        usedReadability = true;
      }
    }
  } catch {
    // Fall through to the cleaned-page fallback.
  }

  if (!usedReadability) {
    contentHtml = fallbackRoot.innerHTML;
    text = fallbackText;
  }

  const turndown = buildTurndown();
  const markdown = turndown.turndown(contentHtml).trim();

  return { title, contentHtml, text, markdown, usedReadability };
}

// ---------------------------------------------------------------------------
// Snippeting (context windows)
// ---------------------------------------------------------------------------

export interface SnippetWindow {
  /** 1-based match number. */
  index: number;
  /** Character offset of the window start in the source text. */
  start: number;
  /** Character offset of the window end in the source text. */
  end: number;
  /** Window content. */
  text: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function extractWindows(
  text: string,
  query: string,
  contextChars: number,
  maxMatches: number
): SnippetWindow[] {
  if (!text || !query) return [];

  const escaped = escapeRegExp(query);
  let re: RegExp;
  try {
    // Prefer word-boundary matching; fall back to plain substring.
    re = new RegExp(`\\b${escaped}\\b`, 'gi');
    let hasMatch = re.test(text);
    re.lastIndex = 0;
    if (!hasMatch) {
      re = new RegExp(escaped, 'gi');
    }
  } catch {
    re = new RegExp(escaped, 'gi');
  }

  const matches: { start: number; end: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null && matches.length < maxMatches) {
    matches.push({ start: m.index, end: m.index + m[0].length });
    if (m.index === re.lastIndex) re.lastIndex++; // guard against zero-length matches
  }

  // Build context windows, merging overlapping ones.
  const windows: SnippetWindow[] = [];
  let prevEnd = -1;
  for (let i = 0; i < matches.length; i += 1) {
    const start = Math.max(0, matches[i].start - contextChars);
    const end = Math.min(text.length, matches[i].end + contextChars);
    if (start <= prevEnd) {
      const prev = windows[windows.length - 1];
      prev.end = end;
      prev.text = text.slice(prev.start, end);
      prevEnd = end;
    } else {
      windows.push({ index: i + 1, start, end, text: text.slice(start, end) });
      prevEnd = end;
    }
  }

  return windows;
}
