import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { expect, it } from 'vitest';

// Exercise the shipped page's event handlers without operating a desktop or
// replacing them with a second implementation of Join/Leave/Undo.
function page() {
  const html = readFileSync(new URL('../public/app/index.html', import.meta.url), 'utf8');
  const script = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].at(-1)[1]
    .replace(/\nstart\(\);\s*$/, '');
  const nodes = new Map();
  const node = (tag = 'div') => ({
    tagName: tag.toUpperCase(), nodeType: 1, children: [], listeners: {},
    classList: { add() {}, remove() {} },
    setAttribute(key, value) { this[key] = value; },
    addEventListener(key, value) { this.listeners[key] = value; },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; }, contains() { return false; },
  });
  const document = {
    documentElement: node(), body: node(), addEventListener() {},
    getElementById(id) { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); },
    createElement: node, createTextNode: (textContent) => ({ nodeType: 3, textContent }),
  };
  const context = vm.createContext({
    window: { scrollTo() {}, addEventListener() {} }, document, location: { hostname: 'squash.test', search: '', hash: '' },
    URL, URLSearchParams, setTimeout(callback) { callback(); }, clearTimeout() {}, console,
  });
  vm.runInContext(script, context);
  vm.runInContext(`globalThis.ui = {
    set(value) { state = value; }, get() { return state; }, list, moveSlot, previewApi,
    setApi(value) { api = value; },
  }`, context);
  const flatten = (entries) => entries.flatMap((entry) => [entry, ...flatten(entry.children || [])]);
  return { ...context.ui, node, undo: () => flatten(context.ui.list()).find((entry) =>
    entry.tagName === 'BUTTON' && entry.children.some((child) => child.textContent === '↩ Undo')) };
}

const court = { id: 1, court: 'Court 4', date: 'Mon 7 Dec', time: '9pm', heads: 2,
  capacity: 3, mine: false, players: [] };
const listed = (extra = {}) => ({ ok: true, admin: false, courts: [court], ...extra });

it('keeps a confirmation and sends the server-issued token when Undo is clicked', async () => {
  const ui = page(), requests = [];
  ui.set({ screen: 'list', data: listed() });
  ui.setApi(async (method, path, body) => {
    requests.push({ method, path, body });
    return path.endsWith('/join') ? listed({ message: 'You are in.', undo: 'server-token' })
      : listed({ message: 'You are out.', undo: null });
  });
  await ui.moveSlot(ui.node('button'), court, 'join');
  expect(ui.get().slotReceipt.message).toBe('You are in.');
  const undo = ui.undo();
  expect(undo).toBeTruthy();
  await undo.listeners.click({ currentTarget: undo });
  expect(requests[1]).toEqual({ method: 'POST', path: 'court/1/undo', body: { token: 'server-token' } });
  expect(ui.get().slotReceipt.message).toBe('You are out.');
  expect(ui.undo()).toBeUndefined();
});

it('keeps a capacity-blocked Undo available and removes an expired one', async () => {
  const ui = page();
  ui.set({ screen: 'list', data: listed(),
    slotReceipt: { court, undo: 'server-token', message: 'You are out.' } });
  ui.setApi(async () => listed({ ok: false, status: 'full', message: 'That court is full.' }));
  await ui.moveSlot(ui.node('button'), court, 'undo', 'server-token');
  expect(ui.undo()).toBeTruthy();
  ui.setApi(async () => listed({ ok: false, status: 'undo-expired', message: 'That Undo has expired.' }));
  await ui.moveSlot(ui.node('button'), court, 'undo', 'server-token');
  expect(ui.get().slotReceipt).toBeUndefined();
});

it('the localhost preview also restores an original +1 and consumes its Undo', async () => {
  const ui = page();
  await ui.previewApi('POST', 'court/1/guest', { on: true });
  const left = await ui.previewApi('POST', 'court/1/leave', {});
  expect(left.undo).toBeTruthy();
  const restored = await ui.previewApi('POST', 'court/1/undo', { token: left.undo });
  expect(restored.ok).toBe(true);
  expect(restored.courts[0].players.find((player) => player.name === '@nicholaswan').heads).toBe(2);
  expect((await ui.previewApi('POST', 'court/1/undo', { token: left.undo })).status).toBe('undo-expired');
});

it('shows the saved receipt and Undo even if the optional court-list redraw failed', async () => {
  const ui = page(), requests = [];
  ui.set({ screen: 'list', data: listed() });
  ui.setApi(async (method, path) => {
    requests.push({ method, path });
    return method === 'POST'
      ? { ok: true, message: 'You are in.', undo: 'server-token', refreshRequired: true }
      : listed();
  });
  await ui.moveSlot(ui.node('button'), court, 'join');
  expect(ui.get().slotReceipt.message).toBe('You are in.');
  expect(ui.undo()).toBeTruthy();
  expect(requests.some((request) => request.method === 'GET' && request.path === 'courts')).toBe(true);
});
