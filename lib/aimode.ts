/**
 * Single-shot Google AI mode query engine.
 *
 * Ported from ~/Dev/chatbot/google-ai-mode.js. Connects to a Chrome/Chromium
 * instance exposing the remote debugging protocol (by default the
 * chromium-chatbot profile on 127.0.0.1:9233, the same one the chatbot uses),
 * opens a fresh tab, navigates to Google AI mode with the query, waits for
 * the response to finish, and returns the response as Markdown.
 */

import { launchBrowserDetached, resolveChromePath } from 'chatbot/lib/browser-launcher.js';
import CDP from 'chrome-remote-interface';
import { PageIssueError, PageMonitor, PageWaitTimeout, waitForContent, type PageSnapshot } from './page-loading.ts';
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
  query: string;
  /**
   * Optional follow-up question to ask in the SAME AI mode session after the
   * first response has appeared. This captures the conversational pattern that
   * gets the richest AI mode responses (build on the previous turn) without
   * re-navigating (and without the extra captcha exposure of a fresh search).
   */
  followUp?: string;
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
  status: 'complete' | 'pending';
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
async function resolveSourceUrls(rawSources: any[]): Promise<any[]> {
  if (!rawSources || rawSources.length === 0) return rawSources;
  const isGoto = (url: string) => /\/goto\?url=/.test(url || '');
  await Promise.all(
    rawSources.map(async (src) => {
      if (!isGoto(src.url)) return;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        const res = await fetch(src.url, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
        });
        clearTimeout(timer);
        const loc = res.headers.get('location');
        if (loc) {
          src.url = new URL(loc, src.url).toString();
        }
      } catch {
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
async function submitFollowUp(Runtime: any, followUp: string): Promise<boolean> {
  return evalInPage(Runtime, (text: string) => {
    const inputCandidates = [
      'textarea',
      'rich-textarea',
      '[role="textbox"]',
      'div[contenteditable="true"]',
      'div.ql-editor',
    ];
    let input: any = null;
    for (const sel of inputCandidates) {
      const els = Array.from(document.querySelectorAll(sel));
      const visible = els.find((el) => el.offsetParent !== null);
      if (visible) {
        input = visible;
        break;
      }
    }
    if (!input) return false;

    input.focus();

    if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
      input.value = text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      try {
        document.execCommand('insertText', false, text);
      } catch {
        input.textContent = text;
      }
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }

    const sendCandidates = [
      'button[aria-label*="Send"]',
      'button[aria-label*="send"]',
      'button[aria-label*="Ask"]',
      'button[aria-label*="Submit"]',
    ];
    let send: any = null;
    for (const sel of sendCandidates) {
      const els = Array.from(document.querySelectorAll(sel));
      const visible = els.find((el) => el.offsetParent !== null);
      if (visible) {
        send = visible;
        break;
      }
    }
    if (send) {
      send.click();
      return true;
    }

    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        keyCode: 13,
        which: 13,
        bubbles: true,
      })
    );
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
async function extractResponseHtml(Runtime: any, answerSelectors: string[]): Promise<string> {
  return evalInPage(
    Runtime,
    (selectors: string[], separatorToken: string) => {
      const orderedSelectors = Array.isArray(selectors) ? selectors : [selectors];
      const findAll = () => {
        for (const selector of orderedSelectors) {
          const els = document.querySelectorAll(selector);
          if (els && els.length > 0) return Array.from(els);
        }
        return [];
      };
      const pickFallback = () => {
        const fallbackSelectors = ['main', '[role="main"]', 'article', 'body'];
        let best: any = null;
        let bestLength = 0;
        for (const selector of fallbackSelectors) {
          const el = document.querySelector(selector);
          if (!el) continue;
          const text = (el.innerText || '').trim();
          if (text.length > bestLength) {
            best = el;
            bestLength = text.length;
          }
        }
        return best;
      };

      const els = findAll();
      if (els.length === 0) {
        const fb = pickFallback();
        if (fb) els.push(fb);
      }
      if (els.length === 0) return '';

      // A follow-up must contain only its own turn, including all answer sections.
      const lastTurn = els[els.length - 1].closest('[data-xid="aim-mars-turn-root"]');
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
            const text = (node.textContent || '').trim();
            return text.includes('AI responses may include mistakes') && text.length < 120;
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
    TURN_SEPARATOR_TOKEN
  );
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------

interface AimodeSession {
  client: any;
  target: any;
  monitor: PageMonitor;
  first?: { markdown: string; snapshot: PageSnapshot };
  followUpSubmitted: boolean;
  temporaryContext?: { browser: any; browserContextId?: string };
}

// Keep the CDP subscription alive for pending searches so a repeated call sees
// the same generation and its in-flight requests. Never re-submit that query.
const pendingAimodeSessions = new Map<string, AimodeSession>();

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

export async function runAimodeQuery(options: AimodeOptions): Promise<AimodeResult> {
  return runAimodeQueryAttempt(options, false);
}

async function closeAimodeSession(host: string, port: number, client: any, target: any,
  monitor?: PageMonitor, temporaryContext?: AimodeSession['temporaryContext']) {
  monitor?.dispose();
  if (client) await client.close().catch(() => {});
  if (temporaryContext) {
    if (temporaryContext.browserContextId) {
      await temporaryContext.browser.Target.disposeBrowserContext({ browserContextId: temporaryContext.browserContextId }).catch(() => {});
    }
    await temporaryContext.browser.close().catch(() => {});
  } else if (target) {
    await CDP.Close({ host, port, id: target.id }).catch(() => {});
  }
}

async function runAimodeQueryAttempt(options: AimodeOptions, useTemporarySession: boolean): Promise<AimodeResult> {
  const startTime = Date.now();
  const progress = (phase: string, detail?: string) => options.onProgress?.(phase, detail);
  options.signal?.throwIfAborted();
  const host = options.host || process.env.CHROME_REMOTE_DEBUGGING_HOST || '127.0.0.1';
  const port = options.port || positiveTimeout(process.env.CHROME_REMOTE_DEBUGGING_PORT, 9233);
  const baseUrl = options.baseUrl || process.env.AI_MODE_URL || 'https://www.google.com/search?udm=50';
  const url = buildSearchUrl(options.query, baseUrl);
  const timeoutMs = positiveTimeout(options.timeoutMs ?? process.env.AI_MODE_TIMEOUT_MS, 180000);
  const maxWaitMs = positiveTimeout(options.maxWaitMs ?? process.env.AI_MODE_MAX_WAIT_MS, Math.max(timeoutMs, 600000));
  const pollIntervalMs = options.pollIntervalMs || 500;
  const stableMs = options.stableMs ?? randomMs(5000, 7000);
  const skipLoginCheck = options.skipLoginCheck ?? resolveBoolEnv('AI_MODE_SKIP_LOGIN_CHECK', false);
  const includeSources = options.includeSources ?? resolveBoolEnv('AI_MODE_INCLUDE_SOURCES', true);
  const userDataDir = options.userDataDir || process.env.CHROME_USER_DATA_DIR || `${process.env.HOME || '/root'}/.config/chromium-chatbot`;
  const answerSelectors = ["[data-xid='aim-mars-turn-root'] [data-xid='VpUvz']"];
  const key = JSON.stringify([host, port, url, options.followUp?.trim() || '']);
  let session = pendingAimodeSessions.get(key);
  pendingAimodeSessions.delete(key);
  let client: any = session?.client || null;
  let target: any = session?.target || null;
  let monitor: PageMonitor | undefined = session?.monitor;
  let temporaryContext = session?.temporaryContext;
  let keepOpen = false;

  try {
    // A manually closed tab cannot be resumed. Do not reuse its stale CDP connection.
    if (session) {
      const tabs = await CDP.List({ host, port });
      if (!tabs.some((tab: any) => tab.id === target.id)) {
        await closeAimodeSession(host, port, client, target, monitor, temporaryContext);
        session = undefined;
        client = target = null;
        monitor = undefined;
        temporaryContext = undefined;
      }
    }
    if (!session) {
      progress('Connecting to browser', `${host}:${port}`);
      let reachable = false;
      try { await CDP.Version({ host, port }); reachable = true; } catch { /* auto-launch below */ }
      if (!reachable) {
        if (options.launchIfMissing === false) {
          throw new Error(`No Chrome found at ${host}:${port}. Start it with --remote-debugging-port=${port} (e.g. run the chatbot, or let this tool auto-launch it).`);
        }
        const chromePath = resolveChromePath(options.chromePath);
        if (!chromePath) throw new Error('No Chrome/Chromium binary found. Install Chromium or set CHROME_PATH.');
        progress('Browser not running; launching', chromePath);
        await launchBrowserDetached({ chromePath, host, port, userDataDir, waitMs: 30000, signal: options.signal });
        progress('Browser launched', `${host}:${port}`);
      }
      if (useTemporarySession) {
        const version = await CDP.Version({ host, port });
        temporaryContext = { browser: await CDP({ target: version.webSocketDebuggerUrl }) };
        const context = await temporaryContext.browser.Target.createBrowserContext({ disposeOnDetach: true });
        temporaryContext.browserContextId = context.browserContextId;
        const created = await temporaryContext.browser.Target.createTarget({ url: 'about:blank', browserContextId: context.browserContextId });
        target = { id: created.targetId };
      } else {
        target = await CDP.New({ host, port, url: 'about:blank' });
      }
      client = await CDP({ host, port, target: target.id });
      monitor = new PageMonitor(client);
      session = { client, target, monitor, followUpSubmitted: false, temporaryContext };
      await Promise.all([client.Page.enable(), client.Runtime.enable(), client.Network.enable()]);
      // Load scripts, styles, images, fonts and API requests normally in every tool.
      progress('Navigating to Google AI mode', url);
      await monitor.navigate(url, timeoutMs, pollIntervalMs, options.signal);
    } else {
      progress('Resuming existing AI mode tab', target.id);
    }
    const { Runtime } = client;
    const waitOptions = {
      selectors: answerSelectors, timeoutMs, maxWaitMs, stableMs, pollIntervalMs,
      minAnswerLength: options.minAnswerLength ?? 1,
      signal: options.signal, onProgress: progress,
    };

    if (!session.first) {
      await evalInPage(Runtime, () => {
        const buttons = Array.from(document.querySelectorAll('button, input[type="submit"]'));
        const match = buttons.find((button: any) => button.getClientRects().length &&
          ['accept all', 'i agree', 'agree', 'accept'].includes((button.innerText || button.value || '').trim().toLowerCase()));
        (match as HTMLElement | undefined)?.click();
      });
      if (!skipLoginCheck) {
        const status = await checkSignedIn(Runtime);
        if (!status.signedIn) progress('Not signed in to Google; continuing anyway', status.detail);
      }
      progress('Waiting for AI mode response', 'waiting for generation and content requests to finish');
      const snapshot = await waitForContent(monitor!, waitOptions);
      const html = await extractResponseHtml(Runtime, answerSelectors);
      const markdown = responseMarkdown(html, snapshot.text);
      if (!markdown) throw new Error('The completed AI mode response contained no extractable text.');
      session.first = { markdown, snapshot };
      progress('Response complete', `${snapshot.text.length} chars`);
    }
    const markdown = session.first.markdown;
    let followUpMarkdown: string | undefined;
    if (options.followUp?.trim()) {
      if (!session.followUpSubmitted) {
        progress('Submitting follow-up', options.followUp.trim());
        if (!await submitFollowUp(Runtime, options.followUp.trim())) {
          throw new Error('The AI mode follow-up input was not available.');
        }
        session.followUpSubmitted = true;
      }
      progress('Waiting for follow-up response', 'waiting for generation and content requests to finish');
      const snapshot = await waitForContent(monitor!, { ...waitOptions, previousAnswer: session.first.snapshot });
      followUpMarkdown = responseMarkdown(await extractResponseHtml(Runtime, answerSelectors), snapshot.text);
      if (!followUpMarkdown) throw new Error('The completed follow-up contained no extractable text.');
      progress('Follow-up response complete', `${snapshot.text.length} chars`);
    }

    // 10. Interactive source extraction.
    let sources = 0;
    let sourcesSection = '';
    if (includeSources) {
      progress('Extracting sources');
      let sourcesMd: any = null;
      try {
        sourcesMd = await evalInPage(
          Runtime,
          async () => {
          const sleepLocal = (ms: number) => new Promise((r) => setTimeout(r, ms));

          // 1. Find and click the trigger.
          const buttons = Array.from(document.querySelectorAll('button'));
          let target: any = buttons.find(
            (b) =>
              b.getAttribute('aria-label') === 'View related links' ||
              b.classList.contains('rBl3me')
          );

          if (!target) {
            const citations = Array.from(document.querySelectorAll('a, span'));
            target = citations.find((el) => {
              const text = (el as any).innerText.trim();
              return /^\[\d+\]$/.test(text) && (el as any).offsetParent !== null;
            });
          }

          if (target) {
            target.click();
            await sleepLocal(2000);
          }

          // 2. Extract the source list.
          const results: any[] = [];
          const lists = document.querySelectorAll('ul.bTFeG, ul.EJw9bc, [role="dialog"] ul');

          lists.forEach((list) => {
            const items = list.querySelectorAll('li');
            items.forEach((item) => {
              const titleEl = item.querySelector('.Nn35F, .title');
              const linkEl = item.querySelector('a');
              const domainEl = item.querySelector('.R0r5R, .site-name');
              const snippetEl = item.querySelector('.vhJ6Pe');

              if (linkEl) {
                const rawTitle = titleEl ? (titleEl.innerText || '').trim() : '';
                const ariaTitle = (linkEl.getAttribute('aria-label') || '').trim();
                const attrTitle = (linkEl.getAttribute('title') || '').trim();
                const linkText = (linkEl.innerText || linkEl.textContent || '').trim();
                const looksEncoded = /%[0-9A-Fa-f]{2}/.test(rawTitle);
                const looksLikeFragment = rawTitle.includes('#:~:text=');
                let title = !looksEncoded && !looksLikeFragment ? rawTitle : '';
                if (!title) title = ariaTitle || attrTitle || linkText;
                if (/%[0-9A-Fa-f]{2}/.test(title)) {
                  try {
                    title = decodeURIComponent(title);
                  } catch {
                    /* ignore */
                  }
                }
                title = title
                  .replace(/\.?\s*Opens in a new tab\.?$/i, '')
                  .replace(/\.?\s*Open in a new tab\.?$/i, '')
                  .replace(/\s+/g, ' ')
                  .trim();
                let href = (linkEl as any).href;
                if (href) {
                  try {
                    const parsed = new URL(href);
                    if (parsed.hash && parsed.hash.startsWith('#:~:text=')) {
                      parsed.hash = '';
                      href = parsed.toString();
                    }
                  } catch {
                    /* ignore */
                  }
                }
                if (!title && href) {
                  try {
                    const parsed = new URL(href);
                    const slug = parsed.pathname.split('/').filter(Boolean).pop() || parsed.hostname;
                    title = decodeURIComponent(slug).replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
                  } catch {
                    title = '';
                  }
                }
                if (!title) return;
                if (!results.find((r) => r.url === href)) {
                  results.push({
                    title,
                    url: href,
                    domain: domainEl ? domainEl.innerText.trim() : '',
                    snippet: snippetEl ? snippetEl.innerText.replace(/\s+/g, ' ').trim() : '',
                  });
                }
              }
            });
          });

          if (results.length === 0) {
            // Attempt 2: parse the citation buttons. Works in the signed-out
            // state. aria-label pattern:
            //   "NAME (+N) – SOURCE TITLE. Related results"
            const citeButtons = Array.from(document.querySelectorAll('button')).filter((b) => {
              const aria = b.getAttribute('aria-label') || '';
              return aria.endsWith('Related results') && b.offsetParent !== null;
            });
            citeButtons.forEach((b) => {
              const aria = b.getAttribute('aria-label') || '';
              const m = aria.match(/^(.+?) \(\+(\d+)\) – (.+?)\. Related results$/);
              const name = m ? m[1].trim() : (b.textContent || '').trim();
              const title = m ? m[3].trim() : '';
              if (!name) return;
              if (!results.find((r) => r.name === name)) {
                results.push({
                  name,
                  title,
                  url: '',
                  domain: '',
                  snippet: '',
                });
              }
            });
          }

          if (results.length === 0) return null;
          return results;
        }
        );
      } catch {
        // Source extraction is best-effort; the answer body is unaffected.
      }
      if (sourcesMd) {
        const resolved = await resolveSourceUrls(sourcesMd);
        sourcesSection = buildSourcesMarkdown(resolved);
        sources = resolved.length;
      }
    }

    let finalMarkdown = markdown;
    if (followUpMarkdown) finalMarkdown += `\n\n---\n\n## Follow-up: ${options.followUp!.trim()}\n\n${followUpMarkdown}`;
    if (sourcesSection) finalMarkdown += sourcesSection;
    if (temporaryContext) finalMarkdown = 'Answer from a temporary, signed-out Google session.\n\n' + finalMarkdown;
    return {
      status: 'complete',
      browserSession: temporaryContext ? 'temporary' : undefined,
      markdown: applyTurnSeparators(normalizeMarkdownOutput(finalMarkdown)),
      followUpMarkdown, sources, elapsedMs: Date.now() - startTime,
    };
  } catch (error) {
    // A confirmed failure in Google's initial response can be tied to profile
    // session state. Retry once without those cookies/cache, leaving the user's
    // profile intact. Never restart an in-progress answer, a failed follow-up,
    // a captcha, or an HTTP/network error through this recovery path.
    if (error instanceof PageIssueError && error.snapshot.issue?.code === 'ai_generation_failed' &&
        !session?.first && !temporaryContext && !useTemporarySession && !options.signal?.aborted &&
        resolveBoolEnv('AI_MODE_FRESH_SESSION_FALLBACK', true)) {
      progress('Google generation failed; retrying once in an isolated signed-out session', error.snapshot.issue.detail);
      await closeAimodeSession(host, port, client, target, monitor, temporaryContext);
      client = target = null;
      monitor = undefined;
      session = undefined;
      const recovered = await runAimodeQueryAttempt(options, true);
      return { ...recovered, elapsedMs: Date.now() - startTime };
    }
    if (!(error instanceof PageWaitTimeout) || !session || options.signal?.aborted) throw error;
    keepOpen = true;
    pendingAimodeSessions.set(key, session);
    const pageUrl = error.snapshot?.url || url;
    const partial = error.snapshot?.text?.trim() || '';
    let markdown = `Search pending — ${error.message}.\n\nThe existing Chrome tab (${target.id}) is still open: ${pageUrl}\n` +
      'Repeat search with the same query and followUp in this Pi session to continue waiting in that tab; do not restart the search.\n';
    if (temporaryContext) markdown += 'This is a temporary, signed-out Google session.\n';
    if (session.first) markdown += `\n## Completed first response\n\n${session.first.markdown}\n`;
    if (partial) markdown += `\n## Partial ${session.followUpSubmitted ? 'follow-up' : 'response'} — not complete\n\n${partial}\n`;
    progress('Search pending; tab kept open', `${target.id}; ${partial.length} chars available`);
    return { status: 'pending', tabId: target.id, pageUrl, browserSession: temporaryContext ? 'temporary' : undefined,
      markdown, sources: 0, elapsedMs: Date.now() - startTime };
  } finally {
    if (!keepOpen) {
      await closeAimodeSession(host, port, client, target, monitor, temporaryContext);
    }
  }
}

// ---------------------------------------------------------------------------
// Page fetch engine (for the `fetch` and `extract` tools)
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
  const throwIfAborted = () => {
    if (options.signal && options.signal.aborted) {
      throw new Error('Cancelled');
    }
  };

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
  throwIfAborted();

  try {
    // 1. Ensure the debug port is reachable (auto-launch if allowed).
    progress('Connecting to browser', `${host}:${port}`);
    let reachable = false;
    try {
      await CDP.Version({ host, port });
      reachable = true;
    } catch {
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
    target = await CDP.New({ host, port, url: 'about:blank' });
    client = await CDP({ host, port, target: target.id });
    const { Page, Runtime, Network } = client;
    monitor = new PageMonitor(client);
    await Promise.all([Page.enable(), Runtime.enable(), Network.enable()]);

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

    return {
      html,
      finalUrl,
      title,
      elapsedMs: Date.now() - startTime,
    };
  } finally {
    monitor?.dispose();
    if (client) {
      try {
        await client.close();
      } catch {
        /* ignore */
      }
    }
    if (target) {
      try {
        await CDP.Close({ host, port, id: target.id });
      } catch {
        /* ignore */
      }
    }
  }
}
