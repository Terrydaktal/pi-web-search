const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { startBrowserGuard } = require('./browser-process-guard.cjs');

function resolveChromePath(explicit) {
  return [explicit, process.env.CHROME_PATH, process.env.CHROMIUM_PATH, process.env.CHROMIUM_BIN,
    '/usr/bin/chromium', '/bin/chromium', '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'].find(candidate => candidate && fs.existsSync(candidate)) || null;
}

async function launchBrowserDetached({ chromePath, host = '127.0.0.1', port = 9233, userDataDir, waitMs = 30000, signal }) {
  signal?.throwIfAborted();
  fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  // One bounded log per persistent profile, including failed launch attempts.
  const logPath = path.join(userDataDir, 'chatbot-launch.log');
  fs.writeFileSync(logPath, '', { mode: 0o600 });
  const guard = await startBrowserGuard();
  try {
    await guard.launch({ executablePath: chromePath, logPath,
      args: [`--user-data-dir=${userDataDir}`, `--remote-debugging-port=${port}`, `--remote-debugging-address=${host}`,
        '--start-minimized', '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
      env: { ...process.env, DISPLAY: process.env.DISPLAY || ':0', XAUTHORITY: process.env.XAUTHORITY || `${process.env.HOME || '/root'}/.Xauthority` },
    });
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      let reachable = false;
      try {
        const timeout = AbortSignal.timeout(Math.max(1, Math.min(500, deadline - Date.now())));
        const response = await fetch(`http://${host.includes(':') ? `[${host}]` : host}:${port}/json/version`, {
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (!response.ok || !(await response.json()).Browser) throw new Error('Invalid Chrome debug endpoint');
        reachable = true;
      } catch { signal?.throwIfAborted(); }
      if (reachable) { await guard.detach(); return; }
      if (guard.failure) throw new Error(guard.failure);
      await delay(Math.min(100, Math.max(0, deadline - Date.now())), undefined, { signal });
    }
    throw new Error(`Launched ${chromePath} but the debug port ${host}:${port} did not become reachable within ${waitMs}ms.`);
  } catch (error) {
    try { await guard.cleanup(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], `Browser launch and cleanup failed: ${error.message}; ${cleanupError.message}`); }
    if (signal?.aborted) throw signal.reason;
    let stderr = '';
    try { stderr = fs.readFileSync(logPath).subarray(-8192).toString('utf8').trim(); } catch {}
    throw new Error(`${error.message}\nBrowser log: ${logPath}${stderr ? `\nBrowser stderr (last 8 KiB):\n${stderr}` : ''}`, { cause: error });
  }
}

module.exports = { resolveChromePath, launchBrowserDetached };
