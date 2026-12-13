import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const html = readFileSync(new URL('../public/app/index.html', import.meta.url), 'utf8');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);

// Run the actual page scripts with Telegram's visibility events under test control.
function node() {
  return {
    nodeType: 1, classList: { add() {}, remove() {} },
    append() {}, replaceChildren() {}, addEventListener() {}, setAttribute() {},
  };
}

async function launch(id, hidden) {
  const events = {};
  const start = 'g-123_screenshots_' + id;
  const tg = {
    initData: 'start_param=' + start, initDataUnsafe: { start_param: start },
    ready() {}, BackButton: { hide() {}, show() {}, onClick() {} },
    onEvent(name, callback) { events[name] = callback; },
    isActive: !hidden,
  };
  const document = {
    hidden, documentElement: node(), body: node(), getElementById: node,
    addEventListener(name, fn) { events[name] = fn; }, createElement: node, createTextNode: node,
  };
  const fetch = vi.fn(async path => path.endsWith('screenshots')
    ? Response.json({ ok: true, entries: [1, 2].map(id => ({ id, label: 'Court ' + id })) })
    : new Response(new Uint8Array([255, 216, 255, 217]), {
      headers: { 'Content-Type': 'image/jpeg', 'X-Remaining-Ms': '120000' },
    }));
  const context = createContext({
    document, window: { Telegram: { WebApp: tg }, addEventListener() {}, scrollTo() {} },
    URL, URLSearchParams, location: { hash: '', search: '' }, setTimeout, clearTimeout, fetch,
  });
  for (const script of scripts) await runInContext(script, context);
  return { events, document, tg, fetch, screen: () => runInContext('state.screen', context) };
}

it('keeps the outline up for a linked screenshot instead of drawing the list first', async () => {
  const { events, document, tg, screen } = await launch(2, true);
  // The list has been read, but a link to one screenshot must not open on it.
  expect(screen()).toBe('loading');
  document.hidden = false;
  tg.isActive = true;
  await events.activated();
  expect(screen()).toBe('proof');
  // The list is underneath, for Back and Done.
  events.deactivated();
  expect(screen()).toBe('screenshots');
});

it('waits for the visible Mini App and opens only the requested image once', async () => {
  const { events, document, tg, fetch, screen } = await launch(2, true);
  expect(fetch).toHaveBeenCalledTimes(1);
  document.hidden = false;
  document.visibilityState = 'visible';
  events.visibilitychange();
  expect(fetch).toHaveBeenCalledTimes(1);
  tg.isActive = true;
  await events.activated();
  expect(screen()).toBe('proof');
  expect(fetch.mock.calls[1][0]).toBe('/api/app/screenshots/2');
  events.deactivated();
  await events.activated();
  expect(screen()).toBe('screenshots');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('closes a cancelled receipt on the next access check without reloading the JPEG', async () => {
  vi.useFakeTimers();
  try {
    const { fetch, screen } = await launch(2, false);
    expect(screen()).toBe('proof');
    fetch.mockResolvedValueOnce(Response.json({ ok: true, entries: [] }));
    await vi.advanceTimersByTimeAsync(60000);
    expect(screen()).toBe('screenshots');
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([
      '/api/app/screenshots', '/api/app/screenshots/2', '/api/app/screenshots',
    ]);
  } finally { vi.useRealTimers(); }
});

it('never substitutes a different receipt for a stale direct link', async () => {
  vi.useFakeTimers();
  try {
    const { fetch, screen } = await launch(99, false);
    expect(screen()).toBe('screenshots');
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});
