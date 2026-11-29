import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, openSync, closeSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir, homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { before, after, test } from 'node:test';
import CDP from 'chrome-remote-interface';
import { fetchPageHtml, runAimodeQuery, disposeAimodeConversations } from '../web-search/aimode.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const chromePath = process.env.CHROME_TEST_BINARY || '/usr/bin/google-chrome-stable';
const available = existsSync(chromePath);
const headless = process.env.CHROME_TEST_HEADLESS === '1' || (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);
const counts = new Map<string, number>();
const timers = new Set<ReturnType<typeof setTimeout>>();
let dir: string;
let chrome: ChildProcess;
let port: number;
let origin: string;
let browserWebSocket: string;
const later = (ms: number, fn: () => void) => {
  const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms);
  timers.add(timer);
};
const html = (res: ServerResponse, body: string) => {
  res.setHeader('content-type', 'text/html');
  res.end(`<!doctype html><html><head><title>Browser fixture</title></head><body>${body}</body></html>`);
};
const answer = (text: string, busy = false) =>
  `<section data-xid="aim-mars-turn-root" aria-busy="${busy}"><div data-xid="VpUvz">${text}</div></section>`;
const server = createServer((req, res) => {
  const url = new URL(req.url!, 'http://fixture');
  counts.set(url.pathname + url.search, (counts.get(url.pathname + url.search) || 0) + 1);
  if (url.pathname === '/style.css') {
    res.setHeader('content-type', 'text/css');
    return res.end('main {color:rgb(12, 34, 56)}');
  }
  if (url.pathname === '/logo.svg') {
    res.setHeader('content-type', 'image/svg+xml');
    return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>');
  }
  if (url.pathname === '/googleusercontent.com/app.js') {
    res.setHeader('content-type', 'text/javascript');
    return res.end(`fetch('/article').then(r=>r.text()).then(text=>{
      document.querySelector('main').textContent=text;
      document.body.dataset.style=getComputedStyle(document.querySelector('main')).color;
      document.body.dataset.image=String(document.querySelector('img').naturalWidth > 0);
    });`);
  }
  if (url.pathname === '/article') return later(1800, () => res.end('Rendered article: needleword arrives from a delayed API after scripts, images and styles load. '.repeat(5)));
  if (url.pathname === '/never-image') { res.setHeader('content-type', 'image/png'); res.flushHeaders(); return; }
  if (url.pathname === '/never-frame') { res.setHeader('content-type', 'text/html'); res.write('<!doctype html><main>Loading iframe'); return; }
  if (url.pathname === '/events') { res.setHeader('content-type', 'text/event-stream'); res.write('data: ready\n\n'); return; }
  if (url.pathname === '/page') return html(res, '<link rel="stylesheet" href="/style.css"><img src="/logo.svg"><main>Loading article...</main><script src="/googleusercontent.com/app.js"></script>');
  if (url.pathname === '/ticker') return html(res, `<header>Live report</header><div id="clock">00:01:00</div>
    <link rel="stylesheet" href="/style.css"><img src="/logo.svg"><main>Loading article...</main>
    <script>let seconds=60; setInterval(()=>{ document.querySelector('#clock').textContent='00:00:'+String(seconds--).padStart(2,'0'); },60);</script>
    <script src="/googleusercontent.com/app.js"></script>`);
  if (url.pathname === '/numeric-content') return html(res, `<main aria-busy="true"><p id="value">123</p></main><script>
    setTimeout(()=>{ document.querySelector('#value').textContent='456'; document.querySelector('main').setAttribute('aria-busy','false'); },900);
  </script>`);
  if (url.pathname === '/language-stats') return html(res, `<main><h1>Working with a repository</h1><article>Completed README content.</article>
    <span role="progressbar" aria-label="JavaScript: 66.3%" aria-valuenow="66" aria-valuemin="0" aria-valuemax="100" style="display:block;width:100px;height:8px;background:blue"></span></main>`);
  if (url.pathname === '/loading-progress') return html(res, `<main><p id="article">Draft content.</p>
    <span id="label">Loading report</span><div id="progress" role="progressbar" ${url.searchParams.has('indeterminate') ? '' : 'aria-valuenow="25" aria-labelledby="label"'} style="width:100px;height:8px;background:blue"></div></main>
    <script>setTimeout(()=>{ document.querySelector('#article').textContent='Completed report.'; document.querySelector('#progress').remove(); document.querySelector('#label').remove(); },900);</script>`);
  if (url.pathname === '/forever') return html(res, '<main aria-busy="true">Loading article...</main>');
  if (url.pathname === '/followup-event') return res.end('ok');
  if (url.pathname !== '/ai') { res.statusCode = 404; return res.end('Missing fixture'); }
  const query = url.searchParams.get('q');
  if (query === 'hidden-tail') return html(res, answer('Visible current answer.') + '<section data-xid="aim-mars-turn-root" hidden><div data-xid="VpUvz">Hidden stale answer.</div></section>');
  if (query === 'wrong-composer' || query === 'changed-old' || query === 'sources') return html(res,
    '<form role="search" action="/search"><textarea aria-label="Search Google"></textarea><button aria-label="Send">New search</button></form>' +
    answer('First complete answer.' + (query === 'sources' ? '<ul class="bTFeG"><li><a href="https://first.example/">First source</a></li></ul>' : '')) +
    '<form id="followup-composer"><textarea aria-label="Ask a follow-up"></textarea><button aria-label="Send">Follow-up</button></form><script>' +
    `document.querySelector('[role="search"] button').onclick=(e)=>{e.preventDefault();fetch('/wrong-fresh-search');};
    document.querySelector('#followup-composer button').onclick=(e)=>{e.preventDefault();fetch('/correct-followup');
      ${query === 'changed-old' ? "document.querySelector('[data-xid=\"VpUvz\"]').textContent='Mutated old answer, not a new response.';" : ''}
      setTimeout(()=>{const section=document.createElement('section');section.dataset.xid='aim-mars-turn-root';
        section.innerHTML='<div data-xid="VpUvz">Verified second answer.${query === 'sources' ? '<ul class="bTFeG"><li><a href="https://second.example/">Second source</a></li></ul>' : ''}</div>';
        document.body.append(section);},${query === 'changed-old' ? 700 : 10});};</script>`);
  if (query === 'hidden-reused-sources' || query === 'delayed-controlled-sources') return html(res,
    answer('First answer.') + '<ul id="shared-sources" class="bTFeG" hidden><li><a href="https://stale.example/">Stale first source</a></li></ul>' +
    '<form id="followup-composer"><textarea aria-label="Ask a follow-up"></textarea><button aria-label="Send">Follow-up</button></form><script>' +
    `document.querySelector('#followup-composer button').onclick=(e)=>{e.preventDefault();
      const section=document.createElement('section');section.dataset.xid='aim-mars-turn-root';
      section.innerHTML='<div data-xid="VpUvz">Second answer.</div><button aria-label="View related links" ${query === 'delayed-controlled-sources' ? 'aria-controls="shared-sources"' : ''}>Sources</button>';
      section.querySelector('button').onclick=()=>{document.querySelector('#shared-sources').hidden=false;
        ${query === 'delayed-controlled-sources' ? "setTimeout(()=>{document.querySelector('#shared-sources').innerHTML='<li><a href=\"https://current.example/\">Current second source</a></li>';},600);" : ''}};
      document.body.append(section);};</script>`);
  if (query === 'old-only' || query === 'section-only') return html(res,
    answer('Original complete answer.') + '<form id="followup-composer"><textarea aria-label="Ask a follow-up"></textarea><button aria-label="Send">Follow-up</button></form><script>' +
    `document.querySelector('#followup-composer button').onclick=(e)=>{e.preventDefault();
      ${query === 'old-only' ? "document.querySelector('[data-xid=\"VpUvz\"]').textContent='Mutated old response.';" : "const section=document.createElement('div');section.dataset.xid='VpUvz';section.textContent='Extra old-answer section.';document.querySelector('[data-xid=\"aim-mars-turn-root\"]').append(section);"}};</script>`);
  if (query === 'short') return html(res, answer('Paris.'));
  if (query === 'short-with-footer') return html(res, answer(`<div>
    <p>The capital city of France is <strong>Paris</strong>.</p>
    <div><div>AI responses may include mistakes. <a href="#learn-more">Learn more</a></div></div>
    <span role="status">Copied to clipboard</span>
    <span role="alert" hidden>Failed to copy to clipboard. Please try again later.</span>
  </div><div></div>`));
  if (query === 'numeric-progress') return html(res, answer('100') + `<script>
    [150,300,450,600,750].forEach((ms,i)=>setTimeout(()=>{ document.querySelector('[data-xid="VpUvz"]').textContent=String(200+i*100); },ms));
  </script>`);
  if (query === 'hidden') return html(res, answer("The phrase 'content wasn't generated' and ERR_CONNECTION_RESET describe errors, but this is an answer." +
    '<span style="display:none">Hidden interface feedback</span><span role="status">Copied to clipboard</span><span role="alert" style="display:none">Failed to copy to clipboard. Please try again later.</span>') +
    '<div role="alert" style="display:none">Something went wrong</div><input name="g-recaptcha-response" type="hidden"><iframe src="about:blank#recaptcha" style="display:none"></iframe>');
  if (query === 'error') return html(res, '<main><div role="alert">Something went wrong and the content wasn\'t generated.</div><button>Try again</button></main>');
  const googleError = '<section data-xid="aim-mars-turn-root"><div id="aim-chrome-initial-inline-async-container"><div><p><i>Something went wrong and an AI response wasn\'t generated.</i></p></div></div></section>';
  if (query === 'google-error') return html(res, googleError);
  if (query === 'old-google-error') return html(res, googleError.replace('<p>', '<p role="alert">') + answer('A later turn completed successfully.'));
  if (query === 'quoted-google-error') return html(res, answer("Something went wrong and an AI response wasn't generated."));
  if (query === 'session-recovery' || query === 'session-resume') {
    if (req.headers.cookie?.includes('broken_ai_session=1')) return html(res, googleError);
    if (query === 'session-recovery') return html(res, answer('Recovered without changing the regular profile.'));
    return html(res, answer('Temporary session is generating.', true) + `<script>
      setTimeout(()=>{ document.querySelector('[data-xid="VpUvz"]').textContent='Temporary session completed in its original tab.'; document.querySelector('section').setAttribute('aria-busy','false'); },3600);
    </script>`);
  }
  if (query === 'forbidden') { res.statusCode = 403; return html(res, '<main>Forbidden</main>'); }
  if (query === 'slow-load') return html(res, answer('The answer is ready despite the image still loading.') +
    `<img src="/never-image"><iframe style="display:none" src="${origin.replace('127.0.0.1', 'localhost')}/never-frame"></iframe><script>new EventSource("/events")</script>`);
  if (query === 'progress') return html(res, answer('Answer beginning.', true) + `<button aria-label="Stop generating">Stop</button><script>
    const output=document.querySelector('[data-xid="VpUvz"]');
    [300, 800, 1300, 1800, 2300].forEach((ms,i)=>setTimeout(()=>{ output.textContent+=' Progress '+i+'.'; },ms));
    setTimeout(()=>{ output.textContent+=' FINAL.'; document.querySelector('section').setAttribute('aria-busy','false'); document.querySelector('button').remove(); },2400);
  </script>`);
  if (query === 'resume' || query === 'cancel') return html(res, answer('Partial response.', true) + `<script>
    setTimeout(()=>{ document.querySelector('[data-xid="VpUvz"]').textContent='Completed in the original tab.'; document.querySelector('section').setAttribute('aria-busy','false'); },1800);
  </script>`);
  if (query === 'followup') return html(res, answer('First complete answer.') + `<textarea aria-label="Ask a follow-up"></textarea><button aria-label="Send">Send</button><script>
    document.querySelector('button').onclick=()=>{
      fetch('/followup-event');
      const section=document.createElement('section'); section.dataset.xid='aim-mars-turn-root'; section.setAttribute('aria-busy','true');
      section.innerHTML='<div data-xid="VpUvz">Partial second answer.</div>'; document.body.append(section);
      setTimeout(()=>{ section.firstChild.textContent='Second complete answer.'; section.setAttribute('aria-busy','false'); },1800);
    };
  </script>`);
  return html(res, answer('Completed extension search fixture.'));
});

before(async () => {
  if (!available) return;
  dir = await mkdtemp(join(tmpdir(), 'pi-page-loading-test-'));
  const profile = join(dir, 'profile');
  const logFd = openSync(join(dir, 'chrome.log'), 'wx', 0o600);
  chrome = spawn(chromePath, [
    ...(headless ? ['--headless=new'] : ['--window-size=720,540']),
    `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', 'about:blank',
  ], { detached: true, stdio: ['ignore', 'ignore', logFd] });
  closeSync(logFd);
  let startupError: Error | undefined;
  chrome.on('error', error => { startupError = error; });
  const started = Date.now();
  while (Date.now() - started < 15000) {
    if (startupError) throw startupError;
    if (chrome.exitCode !== null) throw new Error(`Chrome exited: ${await readFile(join(dir, 'chrome.log'), 'utf8')}`);
    try {
      port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
      const version = await CDP.Version({ host: '127.0.0.1', port });
      browserWebSocket = version.webSocketDebuggerUrl;
      break;
    } catch { await delay(50); }
  }
  assert(port && browserWebSocket, 'isolated Chrome must become ready');
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  origin = `http://127.0.0.1:${address.port}`;
}, { timeout: 20000 });

after(async () => {
  await disposeAimodeConversations();
  for (const timer of timers) clearTimeout(timer);
  server.closeAllConnections();
  if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  if (browserWebSocket) {
    const client = await CDP({ target: browserWebSocket }).catch(() => null);
    if (client) { await client.Browser.close().catch(() => {}); await client.close().catch(() => {}); }
  }
  if (chrome?.pid) {
    for (let i = 0; i < 40 && chrome.exitCode === null && chrome.signalCode === null; i++) await delay(50);
    if (chrome.exitCode === null && chrome.signalCode === null) process.kill(-chrome.pid, 'SIGTERM');
  }
  if (dir) await rm(dir, { recursive: true, force: true });
});

const search = (query: string, extra = {}) => runAimodeQuery({
  query, ownerId: 'browser-fixture-owner', maxConversations: 128, baseUrl: `${origin}/ai`, port, launchIfMissing: false, skipLoginCheck: true, includeSources: false,
  timeoutMs: 4000, maxWaitMs: 5000, stableMs: 120, pollIntervalMs: 40, ...extra,
});
const browserTest = (name: string, fn: (t: any) => Promise<void>, timeout = 15000) => test(name, { skip: !available, timeout }, fn);

browserTest('fetch loads CSS, images and previously blocked scripts, and waits for delayed content', async () => {
  const page = await fetchPageHtml({ url: `${origin}/page`, port, timeoutMs: 6000, stableMs: 150, pollIntervalMs: 40 });
  assert.match(page.html, /Rendered article: needleword/);
  assert.match(page.html, /data-style="rgb\(12, 34, 56\)"/);
  assert.match(page.html, /data-image="true"/);
  assert(page.elapsedMs >= 1800);
});

browserTest('fetch completes with a live countdown after delayed article content loads', async () => {
  const page = await fetchPageHtml({ url: `${origin}/ticker`, port, timeoutMs: 4000, stableMs: 250, pollIntervalMs: 40 });
  assert.match(page.html, /<main>Rendered article: needleword/);
  assert.match(page.html, /id="clock">00:00:-?\d+</);
  assert.doesNotMatch(page.html, /id="clock">00:00:#/);
  assert(page.elapsedMs >= 1800, 'the live counter must not cause the delayed article to be skipped');
  assert(page.elapsedMs < 4000, 'the live counter must not hold the finished article open');
});

browserTest('fetch still waits for explicit loading of numeric content', async () => {
  const page = await fetchPageHtml({ url: `${origin}/numeric-content`, port, timeoutMs: 4000, stableMs: 250, pollIntervalMs: 40 });
  assert.match(page.html, /id="value">456</);
  assert(page.elapsedMs >= 900);
});

browserTest('fetch accepts static language statistics and a heading beginning with Working', async () => {
  const page = await fetchPageHtml({ url: `${origin}/language-stats`, port, timeoutMs: 1500, stableMs: 150, pollIntervalMs: 40 });
  assert.match(page.html, /<article>Completed README content\.<\/article>/);
});

browserTest('fetch still waits for labelled and indeterminate loading progress bars', async () => {
  for (const suffix of ['', '?indeterminate']) {
    const page = await fetchPageHtml({ url: `${origin}/loading-progress${suffix}`, port, timeoutMs: 4000, stableMs: 150, pollIntervalMs: 40 });
    assert.match(page.html, /id="article">Completed report\.<\/p>/);
    assert(page.elapsedMs >= 900);
  }
});

browserTest('numeric changes in an AI response still reset its completion wait', async () => {
  const result = await search('numeric-progress', { stableMs: 300 });
  assert.equal(result.status, 'complete');
  assert.equal(result.markdown, '600');
  assert(result.elapsedMs >= 1000);
});

browserTest('search ignores hidden error/captcha elements and error phrases in answer text', async () => {
  const result = await search('hidden');
  assert.equal(result.status, 'complete');
  assert.match(result.markdown, /this is an answer/);
  assert.doesNotMatch(result.markdown, /clipboard|Hidden interface feedback/);
});

browserTest('valid short answers are accepted', async () => {
  const result = await search('short');
  assert.equal(result.status, 'complete');
  assert.equal(result.markdown, 'Paris.');
});

browserTest('removing the Google disclaimer preserves a short answer in the same container', async () => {
  const result = await search('short-with-footer');
  assert.equal(result.status, 'complete');
  assert.equal(result.markdown, 'The capital city of France is **Paris**.');
  assert.doesNotMatch(result.markdown, /AI responses|Learn more|clipboard/);
});

browserTest('slow images, child-frame documents and EventSource streams do not impose a load-event deadline', async () => {
  const result = await search('slow-load');
  assert.equal(result.status, 'complete');
  assert.match(result.markdown, /answer is ready/);
  assert(result.elapsedMs < 3000);
});

browserTest('generation pauses do not finish early and progress extends the inactivity timeout', async () => {
  const result = await search('progress', { timeoutMs: 900 });
  assert.equal(result.status, 'complete');
  assert.match(result.markdown, /Progress 4\. FINAL\./);
  assert(result.elapsedMs > 2400);
});

browserTest('a maximum wait returns pending, keeps the tab, and resumes without another navigation', async () => {
  const pending = await search('resume', { maxWaitMs: 450 });
  assert.equal(pending.status, 'pending');
  assert.match(pending.markdown, /Partial response/);
  assert((await CDP.List({ port })).some((tab: any) => tab.id === pending.tabId));
  const done = await search(undefined as any, { conversationId: pending.conversationId });
  assert.equal(done.status, 'complete');
  assert.match(done.markdown, /Completed in the original tab/);
  assert.equal(counts.get('/ai?q=resume'), 1);
  assert((await CDP.List({ port })).some((tab: any) => tab.id === pending.tabId), 'completed conversations remain available for later follow-up');
  await search(undefined as any, { conversationId: done.conversationId, closeConversation: true });
  assert(!(await CDP.List({ port })).some((tab: any) => tab.id === pending.tabId));
});

browserTest('a pending follow-up resumes once and preserves the completed first answer', async () => {
  const pending = await search('followup', { followUp: 'Second question', maxWaitMs: 450 });
  assert.equal(pending.status, 'pending');
  assert.match(pending.markdown, /First complete answer/);
  const done = await search(undefined as any, { conversationId: pending.conversationId });
  assert.equal(done.status, 'complete');
  assert.equal(done.followUpMarkdown, 'Second complete answer.');
  assert.match(done.markdown, /First complete answer/);
  assert.equal(counts.get('/followup-event'), 1);
  assert.equal(counts.get('/ai?q=followup'), 1);
});

browserTest('persistent visible failures and main-document HTTP errors still report their evidence', async () => {
  await assert.rejects(search('error'), /Something went wrong and the content wasn't generated/);
  await assert.rejects(search('forbidden'), /HTTP 403/);
});

browserTest('Google plain-text failure is detected without treating old errors or quoted answers as failures', async () => {
  await assert.rejects(search('google-error'), /Something went wrong and an AI response wasn't generated/);
  assert.equal(counts.get('/ai?q=google-error'), 2, 'a second confirmed failure must stop the isolated-session retry');
  const recovered = await search('old-google-error');
  assert.equal(recovered.status, 'complete');
  assert.equal(recovered.markdown, 'A later turn completed successfully.');
  const quoted = await search('quoted-google-error');
  assert.equal(quoted.status, 'complete');
  assert.match(quoted.markdown, /an AI response wasn't generated/);
});

async function withBrokenProfile(fn: () => Promise<void>) {
  const target = await CDP.New({ port, url: 'about:blank' });
  const client = await CDP({ port, target: target.id });
  const browser = await CDP({ target: browserWebSocket });
  const before = await browser.Target.getBrowserContexts();
  try {
    await client.Network.setCookie({ name: 'broken_ai_session', value: '1', url: origin });
    await fn();
    const cookies = await client.Network.getCookies({ urls: [origin] });
    assert(cookies.cookies.some((cookie: any) => cookie.name === 'broken_ai_session' && cookie.value === '1'), 'the regular profile must be preserved');
    await disposeAimodeConversations('browser-fixture-owner');
    assert.deepEqual(await browser.Target.getBrowserContexts(), before, 'temporary contexts must be disposed when the retained conversation is closed');
  } finally {
    await client.Network.deleteCookies({ name: 'broken_ai_session', url: origin });
    await client.close();
    await CDP.Close({ port, id: target.id });
    await browser.close();
  }
}

browserTest('a confirmed profile-specific failure recovers once in an isolated context', () => withBrokenProfile(async () => {
  const result = await search('session-recovery');
  assert.equal(result.status, 'complete');
  assert.equal(result.browserSession, 'temporary');
  assert.match(result.markdown, /signed-out Google session/);
  assert.match(result.markdown, /Recovered without changing/);
  assert.equal(counts.get('/ai?q=session-recovery'), 2);
}));

browserTest('a pending isolated recovery resumes its existing generation and disposes its context', () => withBrokenProfile(async () => {
  const pending = await search('session-resume', { maxWaitMs: 2600 });
  assert.equal(pending.status, 'pending');
  assert.equal(pending.browserSession, 'temporary');
  const done = await search(undefined as any, { conversationId: pending.conversationId });
  assert.equal(done.status, 'complete');
  assert.equal(done.browserSession, 'temporary');
  assert.match(done.markdown, /completed in its original tab/);
  assert.equal(counts.get('/ai?q=session-resume'), 2, 'resume must not submit another search');
}));

browserTest('isolated-session recovery can be disabled', async () => {
  const saved = process.env.AI_MODE_FRESH_SESSION_FALLBACK;
  process.env.AI_MODE_FRESH_SESSION_FALLBACK = '0';
  const before = counts.get('/ai?q=google-error') || 0;
  try {
    await assert.rejects(search('google-error'), /Something went wrong and an AI response wasn't generated/);
    assert.equal(counts.get('/ai?q=google-error'), before + 1);
  } finally {
    if (saved === undefined) delete process.env.AI_MODE_FRESH_SESSION_FALLBACK;
    else process.env.AI_MODE_FRESH_SESSION_FALLBACK = saved;
  }
});

browserTest('cancelling an active search promptly closes its owned tab', async () => {
  const before = new Set((await CDP.List({ port })).map((tab: any) => tab.id));
  const controller = new AbortController();
  await assert.rejects(search('cancel', {
    signal: controller.signal,
    onProgress: (phase: string) => { if (phase === 'Waiting for AI mode response') later(100, () => controller.abort()); },
  }), /abort/i);
  assert.deepEqual(new Set((await CDP.List({ port })).map((tab: any) => tab.id)), before);
});

browserTest('fetch does not present a permanent loading placeholder as a completed article', async () => {
  await assert.rejects(fetchPageHtml({ url: `${origin}/forever`, port, timeoutMs: 400, stableMs: 80, pollIntervalMs: 30 }), /Page content did not settle/);
});

browserTest('all three registered tools work through the installed Pi extension loader', async (t) => {
  const sdk = process.env.PI_TEST_SDK || join(homedir(), '.local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works/pi-coding-agent');
  if (!existsSync(sdk)) { t.skip('Installed Pi SDK unavailable; this loader integration is not validated in this environment.'); return; }
  const names = ['CHROME_REMOTE_DEBUGGING_PORT', 'AI_MODE_URL', 'AI_MODE_SKIP_LOGIN_CHECK', 'AI_MODE_INCLUDE_SOURCES'];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  Object.assign(process.env, { CHROME_REMOTE_DEBUGGING_PORT: String(port), AI_MODE_URL: `${origin}/ai`, AI_MODE_SKIP_LOGIN_CHECK: '1', AI_MODE_INCLUDE_SOURCES: '0' });
  try {
    const { loadExtensions } = await import(pathToFileURL(join(sdk, 'dist/core/extensions/loader.js')).href);
    const loaded = await loadExtensions([join(root, 'web-search/index.ts')], root);
    assert.deepEqual(loaded.errors, []);
    const tools = loaded.extensions[0].tools;
    assert.deepEqual([...tools.keys()], ['google_ai_search', 'fetch_webpage', 'extract_webpage_snippets']);
    for (const [name, params] of [
      ['google_ai_search', { query: 'extension' }], ['fetch_webpage', { url: `${origin}/page` }],
      ['extract_webpage_snippets', { url: `${origin}/page`, query: 'needleword' }],
    ] as const) {
      const result = await tools.get(name).definition.execute(`fixture-${name}`, params, undefined, undefined, { sessionManager: { getSessionId: () => 'browser-loader-fixture', getSessionFile: () => '/fixture/session.jsonl' } });
      const text = result.content.map((part: any) => part.text || '').join('\n');
      assert.match(text, name === 'google_ai_search' ? /Completed extension search fixture/ : /needleword/);
    }
  } finally {
    for (const name of names) if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
  }
}, 45000);


browserTest('completed conversations accept a later follow-up without a fresh navigation', async () => {
  const first = await search('wrong-composer');
  const done = await search(undefined as any, { conversationId: first.conversationId, followUp: 'Second question' });
  assert.equal(done.status, 'complete');
  assert.equal(done.markdown, 'Verified second answer.');
  assert.equal(done.conversationId, first.conversationId);
  assert.notEqual(done.turnId, first.turnId);
  assert.equal(done.previousTurnId, first.turnId);
  assert.equal(done.newTurnVerified, true);
  assert.equal(counts.get('/wrong-fresh-search'), undefined, 'the new-search composer must never be selected');
});

browserTest('mutating the previous answer cannot certify a follow-up', async () => {
  const first = await search('changed-old');
  const done = await search(undefined as any, { conversationId: first.conversationId, followUp: 'Second question' });
  assert.equal(done.status, 'complete');
  assert.equal(done.markdown, 'Verified second answer.');
  assert(done.elapsedMs >= 700);
});

browserTest('hidden response roots cannot replace the visible current answer', async () => {
  const done = await search('hidden-tail');
  assert.equal(done.markdown, 'Visible current answer.');
});

browserTest('follow-up sources belong to its verified turn', async () => {
  const first = await search('sources', { includeSources: true });
  assert.match(first.markdown, /https:\/\/first.example/);
  const done = await search(undefined as any, { conversationId: first.conversationId, followUp: 'Second question', includeSources: true });
  assert.match(done.markdown, /https:\/\/second.example/);
  assert.doesNotMatch(done.markdown, /https:\/\/first.example/);
  assert.equal(done.sources, 1);
});

browserTest('foreign handle rejection cannot close the owning chat conversation', async () => {
  const first = await search('short');
  await assert.rejects(search(undefined as any, { conversationId: first.conversationId, ownerId: 'another-owner' }), error => (error as any).code === 'CONVERSATION_OWNER_MISMATCH');
  assert((await CDP.List({ port })).some((tab: any) => tab.id === first.tabId));
  const own = await search(undefined as any, { conversationId: first.conversationId });
  assert.equal(own.markdown, 'Paris.');
});

browserTest('a manually closed pending tab fails explicitly instead of starting a new search', async () => {
  const pending = await search('resume', { maxWaitMs: 200 });
  const navigations = counts.get('/ai?q=resume');
  await CDP.Close({ port, id: pending.tabId });
  await assert.rejects(search(undefined as any, { conversationId: pending.conversationId }), error => (error as any).code === 'CONVERSATION_TAB_MISSING');
  assert.equal(counts.get('/ai?q=resume'), navigations);
});

browserTest('expired conversations fail explicitly and release their tabs', async () => {
  const first = await search('short', { conversationTtlMs: 40 });
  await delay(150);
  await assert.rejects(search(undefined as any, { conversationId: first.conversationId }), error => (error as any).code === 'CONVERSATION_EXPIRED');
  assert(!(await CDP.List({ port })).some((tab: any) => tab.id === first.tabId));
});

browserTest('same-question concurrent calls have separate owned handles and tabs', async () => {
  const [one, two] = await Promise.all([search('resume', { maxWaitMs: 200 }), search('resume', { maxWaitMs: 200 })]);
  assert.notEqual(one.conversationId, two.conversationId);
  assert.notEqual(one.tabId, two.tabId);
  assert.equal(one.status, 'pending'); assert.equal(two.status, 'pending');
  const done = await search(undefined as any, { conversationId: one.conversationId });
  assert.equal(done.tabId, one.tabId);
  assert((await CDP.List({ port })).some((tab: any) => tab.id === two.tabId));
});

browserTest('a second call cannot claim a busy handle or close its active tab', async () => {
  const pending = await search('resume', { maxWaitMs: 200 });
  let busy: Promise<any> | undefined;
  const first = search(undefined as any, { conversationId: pending.conversationId, onProgress: (phase: string) => {
    if (phase === 'Resuming existing AI mode tab') busy = assert.rejects(search(undefined as any, { conversationId: pending.conversationId }), error => (error as any).code === 'CONVERSATION_BUSY');
  } });
  while (!busy) await delay(5);
  await busy;
  assert.equal((await first).status, 'complete');
});

browserTest('cancellation during source extraction cannot return complete', async () => {
  const before = new Set((await CDP.List({ port })).map((tab: any) => tab.id));
  const controller = new AbortController();
  await assert.rejects(search('short', { includeSources: true, signal: controller.signal, onProgress: (phase: string) => {
    if (phase === 'Extracting sources') controller.abort();
  } }), /abort/i);
  assert.deepEqual(new Set((await CDP.List({ port })).map((tab: any) => tab.id)), before);
});


browserTest('concurrent starts reserve capacity before creating tabs', async () => {
  await disposeAimodeConversations();
  const [one, two] = await Promise.allSettled([search('resume', { maxWaitMs: 200, maxConversations: 1 }), search('resume', { maxWaitMs: 200, maxConversations: 1 })]);
  assert.equal([one, two].filter(value => value.status === 'fulfilled').length, 1);
  const rejected = [one, two].find(value => value.status === 'rejected') as PromiseRejectedResult;
  assert.equal(rejected.reason.code, 'CONVERSATION_LIMIT');
  await disposeAimodeConversations();
});


browserTest('cancelling fetch closes its owned browser work promptly', async () => {
  const before = new Set((await CDP.List({ port })).map((tab: any) => tab.id));
  const controller = new AbortController();
  await assert.rejects(fetchPageHtml({ url: `${origin}/forever`, port, timeoutMs: 4000, signal: controller.signal,
    onProgress: (phase: string) => { if (phase === 'Waiting for page to settle') later(30, () => controller.abort()); }
  }), /abort/i);
  assert.deepEqual(new Set((await CDP.List({ port })).map((tab: any) => tab.id)), before);
});


browserTest('an old hidden global source panel becoming visible is not new citation evidence', async () => {
  const first = await search('hidden-reused-sources', { includeSources: true });
  const done = await search(undefined as any, { conversationId: first.conversationId, followUp: 'Second', includeSources: true });
  assert.equal(done.status, 'complete');
  assert.equal(done.sources, 0);
  assert.doesNotMatch(done.markdown, /stale.example|Stale first source/);
});

browserTest('an owned reused source panel waits for changed source contents', async () => {
  const first = await search('delayed-controlled-sources', { includeSources: true });
  const done = await search(undefined as any, { conversationId: first.conversationId, followUp: 'Second', includeSources: true });
  assert.equal(done.status, 'complete');
  assert.equal(done.sources, 1);
  assert.match(done.markdown, /current.example/);
  assert.doesNotMatch(done.markdown, /stale.example/);
  assert(done.elapsedMs >= 600);
});

browserTest('pending old-turn mutations and added answer sections are not presented as follow-up text', async () => {
  for (const query of ['old-only', 'section-only']) {
    const first = await search(query);
    const pending = await search(undefined as any, { conversationId: first.conversationId, followUp: 'Second', maxWaitMs: 300 });
    assert.equal(pending.status, 'pending');
    assert.doesNotMatch(pending.markdown, /Mutated old response|Extra old-answer section/);
    assert.match(pending.markdown, /Original complete answer/);
    await search(undefined as any, { conversationId: pending.conversationId, closeConversation: true });
  }
});

browserTest('cleanup remains bounded even if the tab-close endpoint stops responding', async () => {
  const first = await search('short');
  const original = CDP.Close;
  const start = Date.now();
  try {
    CDP.Close = (() => new Promise(() => {})) as typeof CDP.Close;
    const closed = await search(undefined as any, { conversationId: first.conversationId, closeConversation: true });
    assert.equal(closed.status, 'closed');
    assert.equal(closed.cleanupConfirmed, false);
    assert.match(closed.markdown, /closure could not be confirmed/);
    assert(Date.now() - start < 3000);
  } finally {
    CDP.Close = original;
    await original({ port, id: first.tabId });
  }
});
