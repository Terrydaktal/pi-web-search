/**
 * Owned, resumable Google AI mode conversations.
 *
 * Ported from ~/Dev/chatbot/google-ai-mode.js. Connects to a Chrome/Chromium
 * instance exposing the remote debugging protocol (by default the
 * chromium-chatbot profile on 127.0.0.1:9233, the same one the chatbot uses),
 * creates an owned tab for a new query, then retains completed and pending
 * conversations for explicit handle-based follow-up, resume and close.
 * A missing/expired handle never silently starts a new conversation.
 */

import { launchBrowserDetached, resolveChromePath } from 'chatbot/lib/browser-launcher.js';
import CDP from 'chrome-remote-interface';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { PageIssueError, PageMonitor, PageWaitTimeout, waitForContent, bounded, isNewResponseTurn, type PageSnapshot } from './page-loading.ts';
import {
  buildTurndown,
  normalizeMarkdownOutput,
  applyTurnSeparators,
  TURN_SEPARATOR_TOKEN,
} from './markdown.ts';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AimodeOptions {
  /** Search query to send to Google AI mode. */
  query?: string;
  /** With conversationId, submit a new question in that retained conversation.
   * With query, ask a second question after the new initial response completes.
   * Pending turns resume using the handle alone, without resubmitting either question. */
  followUp?: string;
  /** Opaque handle returned by an earlier call; never inferred from query text. */
  conversationId?: string;
  /** Stable, private chat identity supplied by the harness (not model input). */
  ownerId: string;
  /** Close this owner's retained conversation. No question is submitted. */
  closeConversation?: boolean;
  /** Retention bounds, intended for operators/tests. Defaults 30 min / 32 tabs. */
  conversationTtlMs?: number;
  maxConversations?: number;
  /** Debug host. Default: CHROME_REMOTE_DEBUGGING_HOST or 127.0.0.1 */
  host?: string;
  /** Debug port. Default: CHROME_REMOTE_DEBUGGING_PORT or 9233 */
  port?: number;
  /** AI mode base URL. Default: AI_MODE_URL or https://www.google.com/search?udm=50 */
  baseUrl?: string;
  /** Response inactivity timeout in ms. Default: AI_MODE_TIMEOUT_MS or 180000 */
  timeoutMs?: number;
  /** Maximum wait per response, even with continuing activity. Default: AI_MODE_MAX_WAIT_MS or 600000. */
  maxWaitMs?: number;
  /** Poll interval in ms. Default: 500 */
  pollIntervalMs?: number;
  /** Minimum answer length before we consider a response started. Default: 1 */
  minAnswerLength?: number;
  /** How long the answer must be unchanged before we consider it done. Default: random 5-7s */
  stableMs?: number;
  /** Skip the signed-in check. Default: AI_MODE_SKIP_LOGIN_CHECK */
  skipLoginCheck?: boolean;
  /** Append the "### Sources" section. Default: AI_MODE_INCLUDE_SOURCES (true) */
  includeSources?: boolean;
  /** Launch the browser detached if the port is not reachable. Default: true */
  launchIfMissing?: boolean;
  /** Browser profile dir used when auto-launching. Default: CHROME_USER_DATA_DIR or ~/.config/chromium-chatbot */
  userDataDir?: string;
  /** Browser binary used when auto-launching. Default: CHROME_PATH or auto-detected */
  chromePath?: string;
  /** Abort signal. */
  signal?: AbortSignal;
  /** Progress callback: (phase, detail?) */
  onProgress?: (phase: string, detail?: string) => void;
}

export interface AimodeResult {
  /** Pending results are incomplete, with the existing tab retained for resumption. */
  status: 'complete' | 'pending' | 'closed';
  conversationId: string;
  turnId?: string;
  previousTurnId?: string;
  newTurnVerified?: boolean;
  cleanupConfirmed?: boolean;
  tabId?: string;
  pageUrl?: string;
  /** A temporary session is signed out and isolated from the regular profile. */
  browserSession?: 'temporary';
  /** Full AI mode response as Markdown (with Sources section when available). */
  markdown: string;
  /**
   * The follow-up response body as Markdown (without the Sources section),
   * present only when a followUp was provided. The combined `markdown` already
   * includes it; this is exposed for tool details.
   */
  followUpMarkdown?: string;
  /** Number of cited sources appended. */
  sources: number;
  /** Total wall time in ms. */
  elapsedMs: number;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function randomMs(minMs: number, maxMs: number): number {
  const min = Number(minMs);
  const max = Number(maxMs);
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return min;
  return Math.round(min + Math.random() * (max - min));
}

function buildSearchUrl(query: string, baseUrl: string): string {
  const url = new URL(baseUrl);
  if (query) url.searchParams.set('q', query);
  return url.toString();
}

function resolveBoolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return !/^(0|false|no|off)$/i.test(raw.trim());
}

// ---------------------------------------------------------------------------
// In-page evaluation
// ---------------------------------------------------------------------------

async function evalInPage(Runtime: any, fn: (...args: any[]) => any, ...args: any[]): Promise<any> {
  const expression = `(${fn})(...${JSON.stringify(args)})`;
  const result = await Runtime.evaluate({
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    const description =
      (result.exceptionDetails.exception && result.exceptionDetails.exception.description) ||
      result.exceptionDetails.text ||
      'Runtime.evaluate failed';
    throw new Error(description);
  }
  return result.result.value;
}

async function evalInPageSafe(Runtime: any, fn: (...args: any[]) => any, ...args: any[]): Promise<any> {
  const expression = `(() => {
    try {
      return { ok: true, value: (${fn})(...${JSON.stringify(args)}) };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  })()`;
  const result = await Runtime.evaluate({
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    const description =
      (result.exceptionDetails.exception && result.exceptionDetails.exception.description) ||
      result.exceptionDetails.text ||
      'Runtime.evaluate failed';
    throw new Error(description);
  }
  return result.result.value;
}

// ---------------------------------------------------------------------------
// Login check
// ---------------------------------------------------------------------------

async function checkSignedIn(Runtime: any): Promise<{ signedIn: boolean; detail: string }> {
  return evalInPage(Runtime, () => {
    const normalize = (value: any) => (value || '').toString().toLowerCase();
    const text = normalize(document.body && document.body.innerText ? document.body.innerText : '');
    const isVisible = (el: any) => {
      if (!el) return false;
      const rects = el.getClientRects();
      return Boolean(rects && rects.length);
    };
    const accountSelectors = [
      'a[aria-label*="Google Account"]',
      'button[aria-label*="Google Account"]',
      'button[aria-label*="Account"]',
      'a[aria-label*="Account"]',
      'button[aria-label*="Profile"]',
      '[data-test-id="account-menu"]',
      '[data-testid="account-menu"]',
      'img[alt*="Google Account"]',
      'img[alt*="Account"]',
    ];
    const accountIndicator = accountSelectors
      .map((selector) => document.querySelector(selector))
      .find((el) => isVisible(el));
    const signInCandidates = Array.from(document.querySelectorAll('a, button')).filter((el) => {
      if (!isVisible(el)) return false;
      const label = normalize(el.textContent || '');
      if (!label.includes('sign in')) return false;
      const href = typeof el.href === 'string' ? el.href : '';
      return href.includes('accounts.google.com') || el.tagName === 'BUTTON';
    });
    const hasAuthForm = Boolean(
      document.querySelector('input[type="email"], input[name="identifier"], form[action*="ServiceLogin"]')
    );
    const hasSignedOutText = text.includes("you're signed out");
    const hasSignInCandidates = signInCandidates.length > 0;

    if (accountIndicator) {
      return { signedIn: true, detail: 'account indicator present' };
    }
    if (hasSignedOutText || hasAuthForm || (hasSignInCandidates && !text.includes('google search'))) {
      return { signedIn: false, detail: 'sign-in prompt detected' };
    }
    // No indicator and no sign-in prompt: assume signed in (AI mode may render
    // without an account chip).
    return { signedIn: true, detail: 'no sign-in prompt found' };
  });
}

// ---------------------------------------------------------------------------
// Source URL resolution + Markdown building (Node side)
// ---------------------------------------------------------------------------

/**
 * Resolve Google `/goto?url=…` redirect links to their real destination URLs.
 * The `/goto` endpoint answers a GET with a 302 whose `Location` header is the
 * destination (a HEAD returns 200, so we must use GET). Done on the Node side
 * because CORS prevents reading the redirect from inside the browser.
 * Non-`/goto` URLs and failures are left unchanged.
 */
async function resolveSourceUrls(rawSources: any[], signal?: AbortSignal): Promise<any[]> {
  if (!rawSources || rawSources.length === 0) return rawSources;
  const isGoto = (url: string) => { try { const parsed = new URL(url); return /^(www\.)?google\.com$/i.test(parsed.hostname) && parsed.pathname === '/goto' && parsed.searchParams.has('url'); } catch { return false; } };
  await Promise.all(
    rawSources.map(async (src) => {
      if (!isGoto(src.url)) return;
      try {
        const fetchSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000);
        const res = await fetch(src.url, {
          method: 'GET',
          redirect: 'manual',
          signal: fetchSignal,
        });
        const loc = res.headers.get('location');
        if (loc) {
          src.url = new URL(loc, src.url).toString();
        }
      } catch {
        signal?.throwIfAborted();
        // keep the original /goto URL on failure
      }
    })
  );
  return rawSources;
}

/** Build the `### Sources` Markdown section from resolved source entries. */
function buildSourcesMarkdown(resolved: any[]): string {
  if (!resolved || resolved.length === 0) return '';
  let md = '\n\n### Sources\n\n';
  resolved.forEach((src, idx) => {
    if (src.url) {
      md += `${idx + 1}. **[${src.name || src.title}](${src.url})**\n`;
    } else {
      md += `${idx + 1}. **${src.name}**${src.title ? ` – ${src.title}` : ''}\n`;
    }
    if (src.domain) md += `   *Source: ${src.domain}*\n`;
    if (src.snippet) md += `   > ${src.snippet}\n`;
    md += '\n';
  });
  return md;
}

// ---------------------------------------------------------------------------
// Follow-up submission (browser side)
// ---------------------------------------------------------------------------

/**
 * Type a follow-up question into the AI mode input and submit it, in the same
 * session. Returns true when the question was dispatched.
 */
/** Serialized browser helper: require a conversation composer, never the page's search form. */
export async function submitFollowUp(Runtime: any, followUp: string): Promise<boolean> {
  return evalInPage(Runtime, (text: string) => {
    const visible = (el: Element) => {
      if (!el.getClientRects().length || el.closest('[hidden],[aria-hidden="true"]')) return false;
      for (let node: Element | null = el; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      }
      return true;
    };
    const turns = Array.from(document.querySelectorAll('[data-xid="aim-mars-turn-root"]')).filter(visible);
    const latest = turns.at(-1);
    if (!latest) return false;
    const candidates = Array.from(document.querySelectorAll('textarea,input,[role="textbox"],[contenteditable="true"]'))
      .filter(el => visible(el) && !(el as HTMLInputElement).disabled && el.getAttribute('aria-disabled') !== 'true');
    const scored = candidates.map(el => {
      const label = [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('data-placeholder')].join(' ');
      const form = el.closest('form');
      const searchForm = el.closest('[role="search"],header') || form?.getAttribute('action')?.match(/\/search(?:[?#]|$)/);
      if (searchForm || /^(search|search google|new search|ask anything)(?:\s|$)/i.test(label.trim())) return { el, score: -1 };
      const explicit = /follow[ -]?up|ask a follow|ask another|continue (the|this) conversation/i.test(label);
      const owner = el.closest('[data-xid="aim-mars-turn-root"]');
      const after = Boolean(latest.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
      // Positional fallback is allowed only when it leaves exactly one non-search composer.
      return { el, score: explicit ? 3 : owner === latest ? 2 : after ? 1 : -1 };
    }).filter(candidate => candidate.score > 0);
    const best = Math.max(0, ...scored.map(candidate => candidate.score));
    const matches = scored.filter(candidate => candidate.score === best);
    if (matches.length !== 1) return false;
    const input: any = matches[0].el;
    input.focus();
    if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
      const descriptor = Object.getOwnPropertyDescriptor(input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value');
      descriptor?.set?.call(input, text);
    } else {
      input.textContent = text;
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    // Sending must be scoped to the selected composer, not a global Send/Ask button.
    let scope: Element | null = input.closest('form,[data-testid*="composer"],[data-test-id*="composer"],[data-xid*="input"],[data-xid*="composer"]') || input.parentElement;
    let send: Element | undefined;
    while (scope && scope !== document.body && scope !== document.documentElement) {
      if (scope.querySelectorAll('textarea,input,[role="textbox"],[contenteditable="true"]').length > 1) break;
      const sends = Array.from(scope.querySelectorAll('button,[role="button"],input[type="submit"]')).filter(el =>
        visible(el) && !(el as HTMLButtonElement).disabled && el.getAttribute('aria-disabled') !== 'true' &&
        /^(send|submit|ask|ask follow[ -]?up|send message)(?:\s|$)/i.test(el.getAttribute('aria-label') || el.textContent || '')
      );
      if (sends.length > 1) return false;
      if (sends.length === 1) { send = sends[0]; break; }
      scope = scope.parentElement;
    }
    if (!send && input.nextElementSibling && visible(input.nextElementSibling) &&
      /^(send|submit|ask)(?:\s|$)/i.test(input.nextElementSibling.getAttribute('aria-label') || input.nextElementSibling.textContent || '') &&
      ['BUTTON'].includes(input.nextElementSibling.tagName)) send = input.nextElementSibling;
    if (send) (send as HTMLElement).click();
    else input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    return true;
  }, followUp);
}

// ---------------------------------------------------------------------------
// Response capture (browser side) — shared by first response and follow-up
// ---------------------------------------------------------------------------

/**
 * Extract the response HTML with the full processing pipeline (LaTeX images →
 * `$...$`, strip media, remove boilerplate, convert empty /goto citation links
 * into `[n]` markers, hoist markers out of attribution spans, normalize
 * whitespace). Returns the processed innerHTML of the last response element
 * (or the largest fallback container).
 */
export async function extractResponseHtml(Runtime: any, answerSelectors: string[], turnId?: string): Promise<string> {
  return evalInPage(
    Runtime,
    (selectors: string[], separatorToken: string, expectedTurnId?: string) => {
      const visible = (el: Element) => {
        if (!el.getClientRects().length || el.closest('[hidden],[aria-hidden="true"]')) return false;
        for (let node: Element | null = el; node; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
        }
        return true;
      };
      const orderedSelectors = Array.isArray(selectors) ? selectors : [selectors];
      const findAll = () => {
        for (const selector of orderedSelectors) {
          const els = document.querySelectorAll(selector);
          const valid = Array.from(els).filter(visible);
          if (valid.length > 0) return valid;
        }
        return [];
      };
      const els = findAll();
      // Unknown Google markup is unsupported; extracting body/main could return old turns or UI.
      if (els.length === 0) return '';

      // A follow-up must contain only its own turn, including all answer sections.
      const lastTurn = els[els.length - 1].closest('[data-xid="aim-mars-turn-root"]');
      if (!lastTurn || (expectedTurnId && (globalThis as any).__piAimodeTurnIdentity?.nodes.get(lastTurn) !== expectedTurnId)) return '';
      const current = lastTurn ? els.filter(el => el.closest('[data-xid="aim-mars-turn-root"]') === lastTurn) : els.slice(-1);
      return current
        .map((el) => {
          const clone = el.cloneNode(true) as any;

          // A detached clone loses the page's styles. Remove hidden UI using
          // the live nodes before converting HTML, including clipboard/error
          // announcements that are not part of the generated answer.
          const originals = Array.from(el.querySelectorAll('*'));
          const copies = Array.from(clone.querySelectorAll('*')) as Element[];
          originals.forEach((original, index) => {
            const style = getComputedStyle(original);
            if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
              copies[index].remove();
            }
          });
          clone.querySelectorAll('script,style,template,[hidden],[aria-hidden="true"],[role="status"],[role="alert"]').forEach((node: Element) => node.remove());

          clone.querySelectorAll('img[data-xpm-latex]').forEach((img: any) => {
            const latex = img.getAttribute('data-xpm-latex');
            if (!latex) return;
            const container = img.closest('.mTEjhd') || img;
            const textNode = document.createTextNode(`$${latex}$`);
            if (container.parentNode) {
              container.parentNode.replaceChild(textNode, container);
            }
          });

          clone.querySelectorAll('img, picture, figure, svg').forEach((node: any) => node.remove());

          const footerNodes = Array.from(clone.querySelectorAll('*')).filter((node: any) => {
            const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
            // A short answer and its footer can share an ancestor under 120
            // characters. Remove only standalone disclaimer containers.
            return /^AI responses may include mistakes\.?(?:\s*Learn more\.?)?$/.test(text);
          });
          footerNodes.forEach((node: any) => {
            if (node.parentNode) node.parentNode.removeChild(node);
          });

          const aboutNodes = Array.from(clone.querySelectorAll('*')).filter((node: any) => {
            const text = (node.textContent || '').trim();
            return text.startsWith('About this response') && text.length < 300;
          });
          aboutNodes.forEach((node: any) => {
            if (node.parentNode) node.parentNode.removeChild(node);
          });
          const shareNodes = Array.from(clone.querySelectorAll('*')).filter((node: any) => {
            const text = (node.textContent || '').trim();
            return text.startsWith('Share public link') && text.length < 600;
          });
          shareNodes.forEach((node: any) => {
            if (node.parentNode) node.parentNode.removeChild(node);
          });

          const strayNodes = Array.from(clone.querySelectorAll('*')).filter((node: any) => {
            const text = (node.textContent || '').replace(/[\u00a0\u200b]/g, ' ').trim();
            return text === '[object Object]';
          });
          strayNodes.forEach((node: any) => {
            if (node.parentNode) node.parentNode.removeChild(node);
          });

          const citeButtons = Array.from(clone.querySelectorAll('button')).filter((b: any) => {
            const aria = b.getAttribute('aria-label') || '';
            return aria.endsWith('Related results');
          });
          const emptyGotos = Array.from(clone.querySelectorAll('a[href*="/goto"]')).filter(
            (a: any) => !(a.textContent || '').trim()
          );
          emptyGotos.forEach((link: any) => {
            let container: any = link.parentElement;
            let idx = -1;
            while (container && idx < 0) {
              const btn = Array.from(container.querySelectorAll('button')).find((b: any) => {
                const aria = b.getAttribute('aria-label') || '';
                return aria.endsWith('Related results');
              });
              if (btn) idx = citeButtons.indexOf(btn);
              container = container.parentElement;
            }
            const marker = idx >= 0 ? `[${idx + 1}]` : '';
            const textNode = document.createTextNode(marker);
            if (link.parentNode) link.parentNode.replaceChild(textNode, link);
          });

          clone.querySelectorAll('span.WBgIic, span.DHPVt').forEach((span: any) => {
            const markers: any[] = [];
            Array.from(span.querySelectorAll('*')).forEach((el: any) => {
              Array.from(el.childNodes).forEach((c: any) => {
                if (c.nodeType === Node.TEXT_NODE && /^\[\d+\]$/.test((c.nodeValue || '').trim())) {
                  markers.push(c);
                }
              });
            });
            Array.from(span.childNodes).forEach((c: any) => {
              if (c.nodeType === Node.TEXT_NODE && /^\[\d+\]$/.test((c.nodeValue || '').trim())) {
                markers.push(c);
              }
            });
            const parent = span.parentNode;
            if (!parent) return;
            markers.forEach((m: any) => parent.insertBefore(m, span));
            parent.removeChild(span);
          });

          const ensureSpaceAround = (node: any) => {
            const noSpaceBefore = /[([{]$/;
            const noSpaceAfter = /^[\])}.,;:!?]/;
            const prev = node.previousSibling;
            if (prev) {
              if (prev.nodeType === Node.TEXT_NODE) {
                if (prev.nodeValue && !/\s$/.test(prev.nodeValue) && !noSpaceBefore.test(prev.nodeValue)) {
                  prev.nodeValue += ' ';
                }
              } else if (prev.nodeType === Node.ELEMENT_NODE) {
                const prevText = prev.textContent || '';
                if (prevText && !/\s$/.test(prevText) && !noSpaceBefore.test(prevText)) {
                  node.parentNode.insertBefore(document.createTextNode(' '), node);
                }
              }
            }
            const next = node.nextSibling;
            if (next) {
              if (next.nodeType === Node.TEXT_NODE) {
                if (next.nodeValue && !/^\s/.test(next.nodeValue) && !noSpaceAfter.test(next.nodeValue)) {
                  next.nodeValue = ' ' + next.nodeValue;
                }
              } else if (next.nodeType === Node.ELEMENT_NODE) {
                const nextText = next.textContent || '';
                if (nextText && !/^\s/.test(nextText) && !noSpaceAfter.test(nextText)) {
                  node.parentNode.insertBefore(document.createTextNode(' '), next);
                }
              }
            }
          };

          clone.querySelectorAll('strong, b').forEach((node: any) => {
            node.textContent = (node.textContent || '').replace(/\s+/g, ' ').trim();
            ensureSpaceAround(node);
          });

          clone.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"]').forEach((node: any) => {
            node.textContent = (node.textContent || '').replace(/\s+/g, ' ').trim();
          });

          return clone.innerHTML;
        })
        .join(`<br>${separatorToken}<br>`);
    },
    answerSelectors,
    TURN_SEPARATOR_TOKEN,
    turnId
  );
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------

interface CapturedTurn { markdown: string; snapshot: PageSnapshot; sources: number }
interface AimodeSession {
  id: string;
  ownerId: string;
  host: string;
  port: number;
  url: string;
  client: any;
  target: any;
  monitor: PageMonitor;
  active: boolean;
  disconnected?: boolean;
  expiresAt: number;
  ttlMs: number;
  timer?: ReturnType<typeof setTimeout>;
  phase: 'initial' | 'followup';
  queuedFollowUp?: string;
  pairOrigin?: boolean;
  previous?: PageSnapshot;
  first?: CapturedTurn;
  latest?: CapturedTurn;
  result?: AimodeResult;
  temporaryContext?: { browser: any; browserContextId?: string };
}

export class ConversationError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.name = 'ConversationError'; this.code = code; }
}
const conversations = new Map<string, AimodeSession>();
let startupReservations = 0;
const expiredConversations = new Set<string>();

function responseMarkdown(html: string, text: string): string {
  let markdown = html ? buildTurndown().turndown(html).trim() : text;
  markdown = applyTurnSeparators(markdown)
    .replace(/cap [A-Z] sub \d+/gi, '')
    .replace(/\*\*\s*\n+\s*([^*]+)\s*\n+\s*\*\*/g, '**$1**')
    .replace(/~+([0-9a-z]+)~+/gi, '~$1~')
    .replace(/\^([0-9a-z]+)\^/gi, '^$1^')
    .replace(/Creating a public link(\.\.\.|\u2026)/gi, '')
    .replace(/AI responses may include mistakes\. Learn more/gi, '')
    .replace(/Share more feedbackReport a problemClose/gi, '')
    .replace(/About this response[\s\S]*$/g, '')
    .replace(/Share public link[\s\S]*$/g, '')
    .replace(/\\([\\`*_{}\[\]()#+\-.!|~])/g, '$1')
    .replace(/\[object[\s\u00a0\u200b]*Object\]/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  return applyTurnSeparators(normalizeMarkdownOutput(markdown));
}

function positiveTimeout(value: number | string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function closeAimodeSession(host: string, port: number, client: any, target: any,
  monitor?: PageMonitor, temporaryContext?: AimodeSession['temporaryContext']): Promise<boolean> {
  monitor?.dispose();
  const cleanup: Promise<unknown>[] = [];
  let targetClosed: Promise<boolean> | undefined;
  const temporaryConfirmed: Promise<boolean>[] = [];
  if (temporaryContext?.browserContextId) {
    const disposed = bounded(temporaryContext.browser.Target.disposeBrowserContext({ browserContextId: temporaryContext.browserContextId }), 2000).then(() => true, () => false);
    temporaryConfirmed.push(disposed);
    cleanup.push(disposed);
  } else if (target) {
    targetClosed = bounded(CDP.Close({ host, port, id: target.id }), 2000).then(() => true, () => false);
    cleanup.push(targetClosed);
  }
  if (client) cleanup.push(bounded(client.close(), 2000).catch(() => {}));
  if (temporaryContext) {
    const detached = bounded(temporaryContext.browser.close(), 2000).then(() => true, () => false);
    temporaryConfirmed.push(detached);
    cleanup.push(detached);
  }
  await Promise.all(cleanup);
  // The close endpoint may acknowledge before Chrome removes the target.
  // Wait for that actual boundary rather than reporting completion mid-close.
  if (targetClosed && await targetClosed) {
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
      const tabs = await bounded(CDP.List({ host, port }), Math.max(1, deadline - Date.now())).catch(() => null);
      if (!tabs) return false;
      if (!tabs.some((tab: any) => tab.id === target.id)) return true;
      await delay(20);
    }
    return false;
  }
  return temporaryContext ? (await Promise.all(temporaryConfirmed)).some(Boolean) : !targetClosed;
}

async function discardSession(session: AimodeSession, expired = false) {
  conversations.delete(session.id);
  if (session.timer) clearTimeout(session.timer);
  if (expired) {
    expiredConversations.add(session.id);
    if (expiredConversations.size > 256) expiredConversations.delete(expiredConversations.values().next().value!);
  }
  return closeAimodeSession(session.host, session.port, session.client, session.target, session.monitor, session.temporaryContext);
}
function retainSession(session: AimodeSession) {
  if (session.timer) clearTimeout(session.timer);
  session.expiresAt = Date.now() + session.ttlMs;
  session.timer = setTimeout(() => { if (!session.active) void discardSession(session, true); }, session.ttlMs);
  session.timer.unref();
}
/** Harness shutdown/CLI cleanup can dispose owned tabs without leaving browser work. */
export async function disposeAimodeConversations(ownerId?: string): Promise<void> {
  for (const session of [...conversations.values()]) {
    if (!ownerId || ownerId === session.ownerId) await discardSession(session);
  }
}

/** Collect only current-turn sources. A global panel is accepted only when the
 * current turn's trigger explicitly owns it, or it newly appeared after clicking. */
export async function extractTurnSources(Runtime: any, turnId: string, signal?: AbortSignal): Promise<any[]> {
  signal?.throwIfAborted();
  const ticket = await evalInPage(Runtime, (id: string) => {
    const visible = (el: Element) => {
      if (!el.getClientRects().length || el.closest('[hidden],[aria-hidden="true"]')) return false;
      for (let node: Element | null = el; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      }
      return true;
    };
    const state = (globalThis as any).__piAimodeTurnIdentity;
    const turn = Array.from(document.querySelectorAll('[data-xid="aim-mars-turn-root"]')).find(node => state?.nodes.get(node) === id && visible(node));
    if (!turn) throw new Error('The verified answer turn disappeared before source extraction.');
    const panels = Array.from(document.querySelectorAll('[role="dialog"],ul.bTFeG,ul.EJw9bc'));
    const fingerprint = (el: Element) => JSON.stringify([(el.textContent || '').trim(), Array.from(el.querySelectorAll('a[href]')).map(link => [link.getAttribute('href'), link.textContent])]);
    const beforeDetails = panels.map(el => { let key = state.nodes.get(el); if (!key) { key = `${state.nonce}:${++state.next}`; state.nodes.set(el, key); } return { key, elementId: el.id, fingerprint: fingerprint(el) }; });
    const before = beforeDetails.map(value => value.key);
    const trigger = Array.from(turn.querySelectorAll('button,[role="button"]')).find(el => visible(el) &&
      (el.getAttribute('aria-label') === 'View related links' || el.classList.contains('rBl3me')));
    const controlled = (trigger?.getAttribute('aria-controls') || '').split(/\s+/).filter(Boolean);
    if (trigger) (trigger as HTMLElement).click();
    return { before, beforeDetails, controlled, clicked: Boolean(trigger) };
  }, turnId);
  const collect = () => evalInPage(Runtime, (id: string, ticket: any) => {
    const visible = (el: Element) => {
      if (!el.getClientRects().length || el.closest('[hidden],[aria-hidden="true"]')) return false;
      for (let node: Element | null = el; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      }
      return true;
    };
    const state = (globalThis as any).__piAimodeTurnIdentity;
    const turn = Array.from(document.querySelectorAll('[data-xid="aim-mars-turn-root"]')).find(node => state?.nodes.get(node) === id && visible(node));
    if (!turn) throw new Error('The verified answer turn disappeared before source extraction.');
    const scopes: Element[] = [turn];
    const fingerprint = (el: Element) => JSON.stringify([(el.textContent || '').trim(), Array.from(el.querySelectorAll('a[href]')).map(link => [link.getAttribute('href'), link.textContent])]);
    const ready = (el: Element) => !el.matches('[aria-busy="true"]') && !el.querySelector('[aria-busy="true"],[role="progressbar"]');
    for (const controlled of ticket.controlled) {
      const el = document.getElementById(controlled);
      const previous = ticket.beforeDetails.find((value: any) => value.elementId === controlled);
      if (el && visible(el) && ready(el) && (!previous || previous.fingerprint !== fingerprint(el))) scopes.push(el);
    }
    const possiblePanels = Array.from(document.querySelectorAll('[role="dialog"],ul.bTFeG,ul.EJw9bc')).filter(el =>
      visible(el) && ready(el) && !ticket.before.includes(state.nodes.get(el)) && !scopes.some(scope => scope.contains(el)));
    const newPanels = possiblePanels.filter(el => !possiblePanels.some(other => other !== el && other.contains(el)));
    // Multiple unrelated panels appearing together have no safe ownership relation.
    if (ticket.clicked && !ticket.controlled.length && newPanels.length === 1) scopes.push(newPanels[0]);
    const results: any[] = [];
    for (const scope of scopes) {
      const links = Array.from(scope.querySelectorAll('li a[href],a[href*="/goto?url="],a[data-source][href]')).filter(visible);
      for (const link of links) {
        const item = link.closest('li') || link.parentElement!;
        const titleNode = item.querySelector('.Nn35F,.title');
        let title = ((titleNode && visible(titleNode) ? (titleNode as HTMLElement).innerText : '') || link.getAttribute('aria-label') || link.getAttribute('title') || (link as HTMLElement).innerText || '').trim();
        const url = (link as HTMLAnchorElement).href;
        if (!url || !/^https?:/i.test(url)) continue;
        if (!title) title = new URL(url).hostname;
        const domainNode = item.querySelector('.R0r5R,.site-name');
        const snippetNode = item.querySelector('.vhJ6Pe');
        if (!results.some(source => source.url === url)) results.push({ title, url,
          domain: domainNode && visible(domainNode) ? (domainNode as HTMLElement).innerText.trim() : '',
          snippet: snippetNode && visible(snippetNode) ? (snippetNode as HTMLElement).innerText.trim() : '' });
      }
      for (const button of Array.from(scope.querySelectorAll('button')).filter(visible)) {
        const label = button.getAttribute('aria-label') || '';
        const match = label.match(/^(.+?) \(\+(\d+)\) – (.+?)\. Related results$/);
        if (match && !results.some(source => source.name === match[1].trim())) results.push({ name: match[1].trim(), title: match[3].trim(), url: '', domain: '', snippet: '' });
      }
    }
    return results;
  }, turnId, ticket);
  // Source panels may load asynchronously; wait for attributable content without
  // turning an old panel's visibility change into new citation evidence.
  if (!ticket.clicked) { signal?.throwIfAborted(); return collect(); }
  for (let attempt = 0; attempt < 8; attempt++) {
    await delay(250, undefined, { signal });
    signal?.throwIfAborted();
    const sources = await collect();
    if (sources.length) return sources;
  }
  return [];
}

export async function runAimodeQuery(options: AimodeOptions): Promise<AimodeResult> {
  if (typeof options.ownerId !== 'string' || !options.ownerId.trim() || options.ownerId.length > 256)
    throw new ConversationError('OWNER_REQUIRED', 'Search requires a stable chat owner identity.');
  if ((options.query !== undefined && typeof options.query !== 'string') ||
    (options.followUp !== undefined && typeof options.followUp !== 'string') ||
    (options.conversationId !== undefined && (typeof options.conversationId !== 'string' || !/^[0-9a-f-]{36}$/i.test(options.conversationId))))
    throw new ConversationError('INVALID_SEARCH_REQUEST', 'Question fields must be strings and conversationId must be a returned handle.');
  const query = options.query?.trim() || '';
  const followUp = options.followUp?.trim() || '';
  if ((options.query !== undefined && typeof options.query !== 'string') || Buffer.byteLength(query) > 8192 || Buffer.byteLength(followUp) > 4096)
    throw new ConversationError('INVALID_SEARCH_REQUEST', 'Query/follow-up exceeds the supported UTF-8 byte limit.');
  if (options.conversationId && query) throw new ConversationError('INVALID_SEARCH_REQUEST', 'To continue a conversation supply its handle and followUp, or its handle alone to resume. Do not supply query.');
  if (!options.conversationId && (!query || options.closeConversation)) throw new ConversationError('INVALID_SEARCH_REQUEST', 'A new conversation requires query. Resume, follow-up and close require conversationId.');
  if (options.closeConversation && followUp) throw new ConversationError('INVALID_SEARCH_REQUEST', 'Closing a conversation cannot also submit a follow-up.');
  return runAimodeQueryAttempt({ ...options, query: query || undefined, followUp: followUp || undefined }, false);
}

async function runAimodeQueryAttempt(options: AimodeOptions, useTemporarySession: boolean): Promise<AimodeResult> {
  const startTime = Date.now();
  const progress = (phase: string, detail?: string) => options.onProgress?.(phase, detail);
  options.signal?.throwIfAborted();
  const host = options.host || process.env.CHROME_REMOTE_DEBUGGING_HOST || '127.0.0.1';
  const port = options.port || positiveTimeout(process.env.CHROME_REMOTE_DEBUGGING_PORT, 9233);
  const timeoutMs = positiveTimeout(options.timeoutMs ?? process.env.AI_MODE_TIMEOUT_MS, 180000);
  const maxWaitMs = positiveTimeout(options.maxWaitMs ?? process.env.AI_MODE_MAX_WAIT_MS, Math.max(timeoutMs, 600000));
  const pollIntervalMs = options.pollIntervalMs || 500;
  const stableMs = options.stableMs ?? randomMs(5000, 7000);
  const includeSources = options.includeSources ?? resolveBoolEnv('AI_MODE_INCLUDE_SOURCES', true);
  const answerSelectors = ["[data-xid='aim-mars-turn-root'] [data-xid='VpUvz']"];
  let session: AimodeSession | undefined;
  let client: any;
  let target: any;
  let monitor: PageMonitor | undefined;
  let temporaryContext: AimodeSession['temporaryContext'];
  let retained = false;
  let acquired = false;
  let startupReserved = false;
  let abandoned = false;
  let abortCleanup: Promise<boolean> | undefined;
  const onAbort = () => {
    if (session && acquired) abortCleanup = discardSession(session);
    else abortCleanup = closeAimodeSession(host, port, client, target, monitor, temporaryContext);
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    if (options.conversationId) {
      session = conversations.get(options.conversationId);
      if (!session) throw new ConversationError(expiredConversations.has(options.conversationId) ? 'CONVERSATION_EXPIRED' : 'CONVERSATION_NOT_FOUND', 'This search conversation is missing or expired. Start a new search explicitly.');
      if (session.ownerId !== options.ownerId) throw new ConversationError('CONVERSATION_OWNER_MISMATCH', 'This search conversation belongs to another chat.');
      if (session.disconnected) { await discardSession(session); throw new ConversationError('CONVERSATION_TAB_MISSING', 'The conversation tab or browser connection was closed. Continuity is lost; start a new search explicitly.'); }
      if (session.active) throw new ConversationError('CONVERSATION_BUSY', 'This search conversation already has an active call.');
      if (session.host !== host || session.port !== port) throw new ConversationError('CONVERSATION_ENDPOINT_MISMATCH', 'The conversation belongs to another browser endpoint.');
      if (session.expiresAt <= Date.now()) { await discardSession(session, true); throw new ConversationError('CONVERSATION_EXPIRED', 'This search conversation expired. Start a new search explicitly.'); }
      session.active = true;
      acquired = true;
      if (session.timer) clearTimeout(session.timer);
      ({ client, target, monitor, temporaryContext } = session);
      const tabs = await bounded(CDP.List({ host, port }), 10000, options.signal);
      if (!tabs.some((tab: any) => tab.id === target.id)) throw new ConversationError('CONVERSATION_TAB_MISSING', 'The conversation tab was closed. Continuity is lost; start a new search explicitly.');
      if (options.closeConversation) {
        const cleanupConfirmed = await discardSession(session);
        return { status: 'closed', conversationId: session.id, tabId: target.id, cleanupConfirmed, markdown: cleanupConfirmed ? 'Search conversation closed.' : 'Search conversation released; browser tab closure could not be confirmed.', sources: 0, elapsedMs: Date.now() - startTime };
      }
      if (options.followUp && !session.result) { retained = true; throw new ConversationError('CONVERSATION_BUSY', 'The previous turn is still pending. Resume using conversationId alone before asking another question.'); }
      if (!options.followUp && session.result) { retained = true; return { ...session.result, elapsedMs: Date.now() - startTime }; }
      progress('Resuming existing AI mode tab', target.id);
      if (options.followUp) { session.previous = session.latest!.snapshot; session.phase = 'followup'; session.pairOrigin = false; session.queuedFollowUp = options.followUp; session.result = undefined; }
    } else {
      const capacity = Math.max(1, Math.min(128, Math.floor(options.maxConversations || 32)));
      // Reserve before any asynchronous browser work, so concurrent starts
      // cannot pass the capacity test together and orphan extra tabs.
      while (conversations.size + startupReservations >= capacity) {
        const oldest = [...conversations.values()].filter(value => !value.active && value.result).sort((a, b) => a.expiresAt - b.expiresAt)[0];
        if (!oldest) throw new ConversationError('CONVERSATION_LIMIT', 'Retained conversation limit reached while existing searches are pending or active. Close one before starting another.');
        void discardSession(oldest, true);
      }
      startupReservations++;
      startupReserved = true;
      progress('Connecting to browser', `${host}:${port}`);
      let reachable = false;
      try { await bounded(CDP.Version({ host, port }), 10000, options.signal); reachable = true; } catch { options.signal?.throwIfAborted(); /* optional launch below */ }
      if (!reachable) {
        if (options.launchIfMissing === false) throw new Error(`No Chrome found at ${host}:${port}.`);
        const chromePath = resolveChromePath(options.chromePath);
        if (!chromePath) throw new Error('No Chrome/Chromium binary found. Install Chromium or set CHROME_PATH.');
        await launchBrowserDetached({ chromePath, host, port, userDataDir: options.userDataDir || process.env.CHROME_USER_DATA_DIR || `${process.env.HOME || '/root'}/.config/chromium-chatbot`, waitMs: 30000, signal: options.signal });
      }
      options.signal?.throwIfAborted();
      if (useTemporarySession) {
        const version = await bounded(CDP.Version({ host, port }), 10000, options.signal);
        temporaryContext = { browser: await bounded(CDP({ target: version.webSocketDebuggerUrl }), 10000, options.signal) };
        const context = await bounded(temporaryContext.browser.Target.createBrowserContext({ disposeOnDetach: true }), 10000, options.signal);
        temporaryContext.browserContextId = context.browserContextId;
        const created = await bounded(temporaryContext.browser.Target.createTarget({ url: 'about:blank', browserContextId: context.browserContextId }), 10000, options.signal);
        target = { id: created.targetId };
      } else target = await bounded(CDP.New({ host, port, url: 'about:blank' }).then(value => {
        if (abandoned || options.signal?.aborted) void CDP.Close({ host, port, id: value.id }).catch(() => {});
        return value;
      }), 10000, options.signal);
      options.signal?.throwIfAborted();
      client = await bounded(CDP({ host, port, target: target.id }).then(value => {
        if (abandoned || options.signal?.aborted) void value.close().catch(() => {});
        return value;
      }), 10000, options.signal);
      monitor = new PageMonitor(client);
      const url = buildSearchUrl(options.query!, options.baseUrl || process.env.AI_MODE_URL || 'https://www.google.com/search?udm=50');
      session = { id: randomUUID(), ownerId: options.ownerId, host, port, url, client, target, monitor,
        active: true, ttlMs: Math.min(24 * 60 * 60 * 1000, Math.max(10, positiveTimeout(options.conversationTtlMs, 30 * 60 * 1000))), expiresAt: Infinity,
        phase: 'initial', pairOrigin: Boolean(options.followUp), queuedFollowUp: options.followUp, temporaryContext };
      conversations.set(session.id, session);
      const createdSession = session;
      client.on('disconnect', () => { createdSession.disconnected = true; });
      acquired = true;
      startupReservations--;
      startupReserved = false;
      await bounded(Promise.all([client.Page.enable(), client.Runtime.enable(), client.Network.enable()]), 10000, options.signal);
      options.signal?.addEventListener('abort', onAbort, { once: true });
      options.signal?.throwIfAborted();
      progress('Navigating to Google AI mode', url);
      await monitor.navigate(url, timeoutMs, pollIntervalMs, options.signal);
      await evalInPage({ evaluate: (params: any) => { options.signal?.throwIfAborted(); return bounded(client.Runtime.evaluate(params), 10000, options.signal); } }, () => {
        const buttons = Array.from(document.querySelectorAll('button, input[type="submit"]'));
        const match = buttons.find((button: any) => button.getClientRects().length && ['accept all', 'i agree', 'agree', 'accept'].includes((button.innerText || button.value || '').trim().toLowerCase()));
        (match as HTMLElement | undefined)?.click();
      });
      if (!(options.skipLoginCheck ?? resolveBoolEnv('AI_MODE_SKIP_LOGIN_CHECK', false))) {
        const status = await checkSignedIn({ evaluate: (params: any) => { options.signal?.throwIfAborted(); return bounded(client.Runtime.evaluate(params), 10000, options.signal); } });
        if (!status.signedIn) progress('Not signed in to Google; continuing anyway', status.detail);
      }
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });
    options.signal?.throwIfAborted();
    const Runtime = { evaluate: (params: any) => { options.signal?.throwIfAborted(); return bounded(client.Runtime.evaluate(params), 10000, options.signal); } };
    const waitOptions = { selectors: answerSelectors, timeoutMs, maxWaitMs, stableMs, pollIntervalMs,
      minAnswerLength: options.minAnswerLength ?? 1, signal: options.signal, onProgress: progress };
    const capture = async (previous?: PageSnapshot): Promise<CapturedTurn> => {
      const snapshot = await waitForContent(monitor!, { ...waitOptions, previousAnswer: previous });
      const html = await extractResponseHtml(Runtime, answerSelectors, snapshot.turnId);
      if (!html) throw new Error('The verified AI mode turn disappeared or contains no visible extractable answer.');
      let markdown = responseMarkdown(html, '');
      let sources = 0;
      if (includeSources && snapshot.turnId) {
        progress('Extracting sources');
        const raw = await extractTurnSources(Runtime, snapshot.turnId, options.signal);
        const resolved = await resolveSourceUrls(raw, options.signal);
        sources = resolved.length;
        markdown += buildSourcesMarkdown(resolved);
      }
      options.signal?.throwIfAborted();
      return { markdown, snapshot, sources };
    };
    if (session.phase === 'initial') {
      progress('Waiting for AI mode response', 'waiting for generation and content requests to finish');
      session.first = session.latest = await capture();
      if (session.queuedFollowUp) { session.previous = session.latest.snapshot; session.phase = 'followup'; }
    }
    if (session.phase === 'followup') {
      if (session.queuedFollowUp) {
        progress('Submitting follow-up', session.queuedFollowUp);
        if (!await submitFollowUp(Runtime, session.queuedFollowUp)) throw new ConversationError('FOLLOWUP_COMPOSER_UNAVAILABLE', 'No unambiguous conversation follow-up composer was found; no fresh search was submitted.');
        session.queuedFollowUp = undefined;
      }
      progress('Waiting for follow-up response', 'waiting for a new conversation turn, not a change to the previous answer');
      session.latest = await capture(session.previous);
    }
    const latest = session.latest!;
    const combined = session.first && session.first !== latest && session.pairOrigin ? `${session.first.markdown}\n\n---\n\n## Follow-up\n\n${latest.markdown}` : latest.markdown;
    session.result = { status: 'complete', conversationId: session.id, tabId: target.id, pageUrl: latest.snapshot.url,
      turnId: latest.snapshot.turnId, previousTurnId: session.previous?.turnId,
      newTurnVerified: session.phase === 'followup' ? true : undefined,
      browserSession: temporaryContext ? 'temporary' : undefined,
      markdown: temporaryContext ? 'Answer from a temporary, signed-out Google session.\n\n' + combined : combined,
      followUpMarkdown: session.phase === 'followup' ? latest.markdown : undefined,
      sources: latest.sources + (session.pairOrigin && session.first !== latest ? session.first?.sources || 0 : 0), elapsedMs: Date.now() - startTime };
    retained = true;
    return session.result;
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason || new Error('Cancelled');
    if (session?.disconnected && !(error instanceof ConversationError)) throw new ConversationError('CONVERSATION_TAB_MISSING', 'The conversation tab or browser connection was closed. Continuity is lost; start a new search explicitly.');
    if (error instanceof PageIssueError && error.snapshot.issue?.code === 'ai_generation_failed' &&
      !options.conversationId && !session?.first && !temporaryContext && !useTemporarySession &&
      resolveBoolEnv('AI_MODE_FRESH_SESSION_FALLBACK', true)) {
      progress('Google generation failed; retrying once in an isolated signed-out session', error.snapshot.issue.detail);
      if (session) await discardSession(session);
      client = target = null; session = undefined; monitor = undefined;
      const recovered = await runAimodeQueryAttempt(options, true);
      return { ...recovered, elapsedMs: Date.now() - startTime };
    }
    if (!(error instanceof PageWaitTimeout) || !session) throw error;
    retained = true;
    const partial = error.snapshot && (!session.previous || isNewResponseTurn(error.snapshot, session.previous)) ? error.snapshot.text?.trim() || '' : '';
    let markdown = `Search pending — ${error.message}.\n\nConversation: ${session.id}\n` +
      'Resume using conversationId alone in this chat. Do not repeat query or submit another follow-up while it is pending.\n';
    if (session.first && session.phase === 'followup') markdown += `\n## Completed first response\n\n${session.first.markdown}\n`;
    if (partial) markdown += `\n## Partial ${session.phase === 'followup' ? 'follow-up' : 'response'} — not complete\n\n${partial}\n`;
    progress('Search pending; tab kept open', `${target.id}; ${partial.length} chars available`);
    return { status: 'pending', conversationId: session.id, tabId: target.id, pageUrl: error.snapshot?.url || session.url,
      turnId: error.snapshot?.turnId, previousTurnId: session.previous?.turnId,
      newTurnVerified: undefined, browserSession: temporaryContext ? 'temporary' : undefined,
      markdown, sources: 0, elapsedMs: Date.now() - startTime };
  } finally {
    abandoned = true;
    if (startupReserved) startupReservations--;
    options.signal?.removeEventListener('abort', onAbort);
    if (abortCleanup) await abortCleanup;
    if (session && acquired) {
      session.active = false;
      if (retained && !options.signal?.aborted && conversations.has(session.id)) retainSession(session);
      else if (conversations.has(session.id)) await discardSession(session);
    } else if (!session && (client || target || temporaryContext)) await closeAimodeSession(host, port, client, target, monitor, temporaryContext);
  }
}

// ---------------------------------------------------------------------------
// Page fetch engine (for the `fetch_webpage` and `extract_webpage_snippets` tools)
// ---------------------------------------------------------------------------

export interface FetchPageOptions {
  /** The URL to navigate to. */
  url: string;
  /** Debug host. Default: CHROME_REMOTE_DEBUGGING_HOST or 127.0.0.1 */
  host?: string;
  /** Debug port. Default: CHROME_REMOTE_DEBUGGING_PORT or 9233 */
  port?: number;
  /** Stability timeout in ms. Default: AI_MODE_TIMEOUT_MS or 120000 */
  timeoutMs?: number;
  /** Poll interval in ms. Default: 500 */
  pollIntervalMs?: number;
  /** Text stability interval, allowing live numeric updates. Default: random 3-5s */
  stableMs?: number;
  /** Launch the browser detached if the port is not reachable. Default: true */
  launchIfMissing?: boolean;
  /** Browser profile dir used when auto-launching. */
  userDataDir?: string;
  /** Browser binary used when auto-launching. */
  chromePath?: string;
  /** Abort signal. */
  signal?: AbortSignal;
  /** Progress callback: (phase, detail?) */
  onProgress?: (phase: string, detail?: string) => void;
}

export interface FetchPageResult {
  /** Full document HTML (<html>...</html>). */
  html: string;
  /** Final URL after redirects. */
  finalUrl: string;
  /** Document title. */
  title: string;
  /** Total wall time in ms. */
  elapsedMs: number;
}

/**
 * Open a fresh tab, navigate to `url`, wait for the page to settle
 * (text settles apart from numeric counters, with content requests finished), and
 * return the document HTML. The tab is closed when done.
 */
export async function fetchPageHtml(options: FetchPageOptions): Promise<FetchPageResult> {
  const startTime = Date.now();
  const progress = (phase: string, detail?: string) => {
    if (options.onProgress) options.onProgress(phase, detail);
  };
  const throwIfAborted = () => options.signal?.throwIfAborted();

  const host = options.host || process.env.CHROME_REMOTE_DEBUGGING_HOST || '127.0.0.1';
  const port =
    options.port ||
    (Number.isFinite(Number(process.env.CHROME_REMOTE_DEBUGGING_PORT))
      ? Number(process.env.CHROME_REMOTE_DEBUGGING_PORT)
      : 9233);
  const timeoutMs = positiveTimeout(options.timeoutMs ?? process.env.AI_MODE_TIMEOUT_MS, 120000);
  const pollIntervalMs = options.pollIntervalMs || 500;
  const stableMs =
    options.stableMs !== undefined ? options.stableMs : randomMs(3000, 5000);
  const launchIfMissing = options.launchIfMissing !== undefined ? options.launchIfMissing : true;
  const userDataDir =
    options.userDataDir ||
    process.env.CHROME_USER_DATA_DIR ||
    `${process.env.HOME || '/root'}/.config/chromium-chatbot`;

  let client: any = null;
  let target: any = null;
  let monitor: PageMonitor | undefined;
  let abandoned = false;
  let abortCleanup: Promise<boolean> | undefined;
  const onAbort = () => { abortCleanup = closeAimodeSession(host, port, client, target, monitor); };
  throwIfAborted();
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    // 1. Ensure the debug port is reachable (auto-launch if allowed).
    progress('Connecting to browser', `${host}:${port}`);
    let reachable = false;
    try {
      await bounded(CDP.Version({ host, port }), 10000, options.signal);
      reachable = true;
    } catch {
      options.signal?.throwIfAborted();
      reachable = false;
    }
    if (!reachable) {
      if (!launchIfMissing) {
        throw new Error(
          `No Chrome found at ${host}:${port}. Start it with --remote-debugging-port=${port}.`
        );
      }
      const chromePath = resolveChromePath(options.chromePath);
      if (!chromePath) {
        throw new Error(
          'No Chrome/Chromium binary found and the debug port is not reachable. '
            + 'Install Chromium or set CHROME_PATH.'
        );
      }
      progress('Browser not running; launching', chromePath);
      await launchBrowserDetached({ chromePath, host, port, userDataDir, waitMs: 30000, signal: options.signal });
      progress('Browser launched', `${host}:${port}`);
    }

    // 2. Open a fresh tab and connect.
    target = await bounded(CDP.New({ host, port, url: 'about:blank' }).then(value => {
      if (abandoned || options.signal?.aborted) void CDP.Close({ host, port, id: value.id }).catch(() => {});
      return value;
    }), 10000, options.signal);
    client = await bounded(CDP({ host, port, target: target.id }).then(value => {
      if (abandoned || options.signal?.aborted) void value.close().catch(() => {});
      return value;
    }), 10000, options.signal);
    const { Page, Network } = client;
    const Runtime = { evaluate: (params: any) => { options.signal?.throwIfAborted(); return bounded(client.Runtime.evaluate(params), 10000, options.signal); } };
    monitor = new PageMonitor(client);
    await bounded(Promise.all([Page.enable(), client.Runtime.enable(), Network.enable()]), 10000, options.signal);

    // Allow all normal resources; content may depend on styles, scripts and APIs.
    progress('Navigating', options.url);
    await monitor.navigate(options.url, timeoutMs, pollIntervalMs, options.signal);
    progress('Waiting for page to settle', 'waiting for content requests and loading indicators');
    await waitForContent(monitor, { timeoutMs, stableMs, pollIntervalMs, signal: options.signal, onProgress: progress });

    // 5. Extract the document HTML and metadata.
    progress('Extracting HTML');
    const html = await evalInPage(Runtime, () => document.documentElement.outerHTML);
    const finalUrl = await evalInPage(Runtime, () => location.href);
    const title = await evalInPage(Runtime, () => document.title || '');

    throwIfAborted();
    return {
      html,
      finalUrl,
      title,
      elapsedMs: Date.now() - startTime,
    };
  } finally {
    abandoned = true;
    options.signal?.removeEventListener('abort', onAbort);
    if (abortCleanup) await abortCleanup;
    await closeAimodeSession(host, port, client, target, monitor);
  }
}
