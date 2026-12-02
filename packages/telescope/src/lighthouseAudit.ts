import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import lighthouse from 'lighthouse';
import desktopConfig from 'lighthouse/core/config/desktop-config.js';
import { launch } from 'chrome-launcher';
import playwright from 'playwright';
import { startAgentBrowserProxy } from './agentBrowserProxy.js';
import type { LaunchOptions } from './types.js';

/** Run a separate desktop audit without changing the timed capture's context. */
export async function runLighthouseAudit(
  options: LaunchOptions,
  directory: string,
): Promise<void> {
  const destination = path.join(directory, 'lighthouse.json');
  let chrome: Awaited<ReturnType<typeof launch>> | undefined;
  let proxy: Awaited<ReturnType<typeof startAgentBrowserProxy>> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  try {
    options.signal?.throwIfAborted();
    const chromePath = playwright.chromium.executablePath();
    if (!existsSync(chromePath)) throw new Error('Chromium unavailable');
    if (options.allowedHosts)
      proxy = await startAgentBrowserProxy(options.allowedHosts);
    chrome = await launch({
      chromePath,
      handleSIGINT: false,
      connectionPollInterval: 100,
      maxConnectionRetries: 100,
      chromeFlags: [
        '--headless=new',
        '--disable-dev-shm-usage',
        '--no-first-run',
        '--disable-quic',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        ...(proxy
          ? [
              `--proxy-server=${proxy.server}`,
              '--proxy-bypass-list=<-loopback>',
              '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
            ]
          : []),
      ],
    });
    const stopped = new Promise<never>((_, reject) => {
      const stop = () => reject(new Error('Audit stopped'));
      if (controller.signal.aborted) stop();
      else controller.signal.addEventListener('abort', stop, { once: true });
      timer = setTimeout(() => controller.abort(), 120_000);
    });
    const result = await Promise.race([
      stopped,
      lighthouse(
        options.url,
        {
          port: chrome.port,
          logLevel: 'silent',
          output: 'json',
          onlyCategories: [
            'performance',
            'accessibility',
            'best-practices',
            'seo',
          ],
          formFactor: 'desktop',
          throttlingMethod: 'simulate',
          screenEmulation: {
            mobile: false,
            width: options.width ?? 1365,
            height: options.height ?? 768,
            deviceScaleFactor: 1,
            disabled: false,
          },
          maxWaitForLoad: Math.min(options.timeout ?? 30_000, 60_000),
        },
        desktopConfig,
      ),
    ]);
    if (!result || result.lhr.runtimeError)
      throw new Error('Audit unavailable');
    await writeFile(
      destination,
      JSON.stringify({
        schemaVersion: 1,
        status: 'completed',
        scope: 'starting-page',
        browser: 'chromium',
        preset: 'desktop',
        throttling: 'simulate',
        report: result.lhr,
      }),
      { mode: 0o600 },
    );
  } catch {
    // Keep the native capture and avoid serializing target details from thrown errors.
    await writeFile(
      destination,
      JSON.stringify({
        schemaVersion: 1,
        status: options.signal?.aborted ? 'cancelled' : 'unavailable',
        scope: 'starting-page',
      }),
      { mode: 0o600 },
    );
  } finally {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
    try {
      await chrome?.kill();
    } catch {
      /* The process may already have exited. */
    }
    try {
      await proxy?.close();
    } catch {
      /* Preserve capture diagnostics. */
    }
  }
}
