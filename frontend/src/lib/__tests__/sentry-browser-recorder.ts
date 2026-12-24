import * as SentryBrowser from '@sentry/browser';
import { createTransport } from '@sentry/core';
import type { ErrorEvent } from '@sentry/core';
import { createBrowserSentryOptions } from '@/lib/sentry-browser';

function parseEventItems(body: string | Uint8Array): ErrorEvent[] {
  const text = typeof body === 'string' ? body : new TextDecoder().decode(body);
  const lines = text.split('\n').filter(Boolean);
  const events: ErrorEvent[] = [];
  // 첫 줄은 envelope header, 이후 item header와 payload가 번갈아 온다.
  for (let index = 1; index + 1 < lines.length; index += 2) {
    const header: unknown = JSON.parse(lines[index]);
    if (typeof header === 'object' && header !== null && 'type' in header && header.type === 'event') {
      events.push(JSON.parse(lines[index + 1]) as ErrorEvent);
    }
  }
  return events;
}

// 실제 브라우저 SDK client를 기록용 transport로 띄운다.
// @sentry/nextjs의 client init은 브라우저 기본 integration에 BrowserTracing을 더하므로 같게 구성한다.
export async function startRecordingBrowserSentry() {
  const options = createBrowserSentryOptions('https://public@example.invalid/1');
  if (!options) throw new Error('DSN이 있으면 옵션이 있어야 한다');

  const removable = [
    SentryBrowser.browserTracingIntegration(),
    SentryBrowser.browserSessionIntegration(),
    SentryBrowser.replayIntegration(),
  ];
  const defaults = SentryBrowser.getDefaultIntegrations({});
  const events: ErrorEvent[] = [];
  const client = SentryBrowser.init({
    ...options,
    defaultIntegrations: [...defaults, ...removable],
    transport: (transportOptions) =>
      createTransport(transportOptions, async (request) => {
        events.push(...parseEventItems(request.body));
        return { statusCode: 200 };
      }),
  });
  if (!client) throw new Error('Sentry client가 만들어져야 한다');

  return {
    client,
    sentry: SentryBrowser,
    removedNames: removable.map((integration) => integration.name),
    keptNames: defaults
      .map((integration) => integration.name)
      .filter((name) => !removable.some((integration) => integration.name === name)),
    async flush() {
      await SentryBrowser.flush(2000);
      return [...events];
    },
    async close() {
      await client.close(2000);
      SentryBrowser.getCurrentScope().clear();
      SentryBrowser.getIsolationScope().clear();
      SentryBrowser.getGlobalScope().clear();
    },
  };
}
