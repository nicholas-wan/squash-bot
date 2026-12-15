// Builds the screenshot-import eval dataset: synthetic ActiveSG confirmations
// (page.html, invented data) rendered at phone and desktop sizes through
// headless Chrome, then degraded the way real uploads are: Telegram's resize
// and JPEG, low quality, grain, dimming, blur. Optionally also noisy variants
// of a real screenshot you supply, which stay on this machine.
//
//   node bench/receipts/generate.mjs                  synthetic dev + holdout sets
//   node bench/receipts/generate.mjs --real shot.png --court 3 --start 2027-03-05T08:00+08:00 \
//        --now 2027-03-02T12:00+08:00                 noisy variants of a real screenshot
//
// Output goes to bench/receipts/out/<set>/ (gitignored) with a cases.json that
// bench/receipt-eval.mjs reads. The holdout set is for the final, blind run:
// do not tune prompts against it.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  PhotonImage, SamplingFilter, adjust_brightness, adjust_contrast, gaussian_blur, resize, crop,
} from '@cf-wasm/photon';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, 'out');
const PAGE = pathToFileURL(join(here, 'page.html')).href;
const CHROME = process.env.CHROME || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
].find(existsSync);
const TZ = 'Asia/Singapore';
const HOUR = 3600000;
const DAY = 24 * HOUR;
// The eval pretends it is this moment, so the dataset never goes stale.
const NOW = Date.parse('2026-12-15T21:50:00+08:00');

const VIEWPORTS = {
  iphone: { width: 390, height: 844, scale: 3, mobile: true },
  iphoneMax: { width: 430, height: 932, scale: 3, mobile: true },
  android: { width: 412, height: 915, scale: 2.625, mobile: true },
  small: { width: 360, height: 780, scale: 3, mobile: true },
  long: { width: 390, height: 1560, scale: 3, mobile: true },
  desktop: { width: 1280, height: 900, scale: 1, mobile: false },
  desktopHiDpi: { width: 1440, height: 900, scale: 2, mobile: false },
};
const NOISE = {
  telegram: { max: 1280, quality: 87 },
  hd: { max: 2560, quality: 87 },
  lowq: { max: 1280, quality: 50 },
  grain: { max: 1280, quality: 80, noise: 14 },
  dim: { max: 1280, quality: 85, brightness: -28, contrast: -12 },
  blur: { max: 1280, quality: 85, blur: 1 },
  shrink: { max: 900, quality: 72 },
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
function rng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rand, list) => list[Math.floor(rand() * list.length)];

function sgParts(ms) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true,
  }).formatToParts(ms).map(p => [p.type, p.value]));
  return { ...parts, time: `${parts.hour}:${parts.minute} ${parts.dayPeriod.toLowerCase()}` };
}

// --- headless Chrome over the DevTools protocol -------------------------------
async function startChrome() {
  if (!CHROME) throw new Error('No Chrome or Edge found. Set CHROME to its path.');
  const port = 9300 + Math.floor(Math.random() * 600);
  const profile = mkdtempSync(join(tmpdir(), 'receipt-chrome-'));
  const proc = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--disable-gpu', '--disable-extensions',
    'about:blank'], { stdio: 'ignore' });
  let page;
  for (let i = 0; i < 100 && !page; i++) {
    await sleep(150);
    try {
      page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === 'page');
    } catch {}
  }
  if (!page) throw new Error('Chrome did not start');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  const listeners = new Set();
  ws.onmessage = event => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
    } else if (msg.method) for (const listener of listeners) listener(msg);
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    pending.set(++id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const once = method => new Promise(res => {
    const listener = msg => { if (msg.method === method) { listeners.delete(listener); res(msg.params); } };
    listeners.add(listener);
  });
  await send('Page.enable');
  return {
    async shot(url, vp) {
      await send('Emulation.setDeviceMetricsOverride',
        { width: vp.width, height: vp.height, deviceScaleFactor: vp.scale, mobile: vp.mobile });
      const loaded = once('Page.loadEventFired');
      await send('Page.navigate', { url });
      await loaded;
      await sleep(120);
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      return Buffer.from(data, 'base64');
    },
    async close() {
      ws.close();
      proc.kill();
      await sleep(500);
      try { rmSync(profile, { recursive: true, force: true }); } catch {}
    },
  };
}

// --- degradation -------------------------------------------------------------
export function degrade(bytes, preset, cropBox = null) {
  let img = PhotonImage.new_from_byteslice(new Uint8Array(bytes));
  try {
    if (cropBox) {
      const [top, bottom] = cropBox;
      const cut = crop(img, 0, top, img.get_width(), img.get_height() - bottom);
      img.free();
      img = cut;
    }
    if (preset.blur) gaussian_blur(img, preset.blur);
    if (preset.brightness) adjust_brightness(img, preset.brightness);
    if (preset.contrast) adjust_contrast(img, preset.contrast);
    if (preset.noise) {
      // Zero-mean noise. Photon's add_noise_rand also brightens the image,
      // washing out the grey lines, which no real upload does.
      const px = img.get_raw_pixels();
      const rand = rng(px.length);
      for (let i = 0; i < px.length; i += 4) {
        const n = (rand() + rand() + rand() - 1.5) * preset.noise;
        for (let c = 0; c < 3; c++) px[i + c] = Math.max(0, Math.min(255, px[i + c] + n));
      }
      const noisy = new PhotonImage(px, img.get_width(), img.get_height());
      img.free();
      img = noisy;
    }
    const w = img.get_width(), h = img.get_height();
    const k = Math.min(1, preset.max / Math.max(w, h));
    if (k < 1) {
      const smaller = resize(img, Math.round(w * k), Math.round(h * k), SamplingFilter.Lanczos3);
      img.free();
      img = smaller;
    }
    return Buffer.from(img.get_bytes_jpeg(preset.quality));
  } finally {
    img.free();
  }
}

// --- cases -------------------------------------------------------------------
function syntheticCases(set, seed, count) {
  const rand = rng(seed);
  const cases = [];
  const kinds = ['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'cancelled', 'pending', 'tennis', 'venue'];
  for (let n = 0; n < count; n++) {
    // Every negative kind appears at least once per set, the rest are bookings.
    const kind = n < 4 ? ['cancelled', 'pending', 'tennis', 'venue'][n] : pick(rand, kinds);
    const days = 1 + Math.floor(rand() * 13);
    const hour = 7 + Math.floor(rand() * 15);
    const court = 1 + Math.floor(rand() * 5);
    const startsAt = Date.parse(new Date(NOW + days * DAY).toLocaleDateString('en-CA', { timeZone: TZ })
      + `T${String(hour).padStart(2, '0')}:00:00+08:00`);
    const showEnd = rand() < 0.15;
    const endsAt = startsAt + HOUR;
    const s = sgParts(startsAt), e = sgParts(endsAt);
    const sport = kind === 'tennis' ? 'Tennis' : 'Squash';
    const vpName = pick(rand, ['iphone', 'iphone', 'iphoneMax', 'android', 'small', 'long', 'desktop', 'desktopHiDpi']);
    const vp = VIEWPORTS[vpName];
    const scroll = vpName === 'long' ? 'top' : pick(rand, ['top', 'cancel', 'cancel', 'details', 'payment']);
    const params = {
      status: kind === 'cancelled' ? 'cancelled' : kind === 'pending' ? 'pending' : 'confirmed',
      sport,
      when: `${s.weekday}, ${s.day} ${s.month}, ${s.time}${showEnd ? ` - ${e.time}` : ''}`,
      court: `${sport} Court ${String(court).padStart(2, '0')}`,
      item: `${sport} - ${s.day} ${s.month}, ${s.time} (${hour >= 18 ? 'Peak' : 'Off-peak'})`,
      price: hour >= 18 ? 'S$6.00' : 'S$4.00', net: hour >= 18 ? 'S$5.50' : 'S$3.67', gst: hour >= 18 ? 'S$0.50' : 'S$0.33',
      ref: `SAMPLE-${seed}${String(n).padStart(3, '0')}`,
      scroll, jitter: String(Math.floor(rand() * 40)),
      bar: vp.mobile && scroll !== 'top' && rand() < 0.7 ? '1' : '0',
      font: rand() < 0.25 ? 'Arial, sans-serif' : '',
      clock: `${10 + Math.floor(rand() * 12)}:${String(Math.floor(rand() * 60)).padStart(2, '0')}`,
    };
    if (kind === 'venue') {
      params.venue = 'Kallang Squash Centre';
      params.address = '52 STADIUM ROAD KALLANG|SQUASH CENTRE SINGAPORE 397724';
    }
    const noise = pick(rand, Object.keys(NOISE));
    const expect = kind === 'ok' ? { kind: 'booking', court: String(court), startsAt, endsAt }
      : kind === 'venue' ? { kind: 'not-auto' } : { kind: 'reject' };
    cases.push({ id: `${set}-${String(n).padStart(2, '0')}`, set, kind, viewport: vpName, scroll, bar: params.bar === '1',
      noise, font: params.font || 'default', now: NOW, expect, params });
  }
  return cases;
}

async function buildSynthetic() {
  const chrome = await startChrome();
  try {
    for (const [set, seed, count] of [['dev', 11, 28], ['holdout', 29, 28]]) {
      const dir = join(OUT, set);
      mkdirSync(dir, { recursive: true });
      const cases = syntheticCases(set, seed, count);
      for (const c of cases) {
        const url = `${PAGE}?${new URLSearchParams(Object.entries(c.params).filter(([, v]) => v !== ''))}`;
        const png = await chrome.shot(url, VIEWPORTS[c.viewport]);
        c.file = `${c.id}.jpg`;
        writeFileSync(join(dir, c.file), degrade(png, NOISE[c.noise]));
      }
      writeFileSync(join(dir, 'cases.json'), JSON.stringify(cases, null, 1));
      console.log(`${set}: ${cases.length} cases in ${dir}`);
    }
  } finally {
    await chrome.close();
  }
}

function buildReal(args) {
  const source = readFileSync(resolve(args.real));
  const now = Date.parse(args.now);
  const startsAt = Date.parse(args.start);
  const expect = { kind: 'booking', court: String(args.court), startsAt, endsAt: startsAt + HOUR };
  const dir = join(OUT, 'real');
  mkdirSync(dir, { recursive: true });
  const probe = PhotonImage.new_from_byteslice(new Uint8Array(source));
  const h = probe.get_height();
  probe.free();
  const variants = [
    ...Object.keys(NOISE).map(noise => ({ noise })),
    { noise: 'telegram', crop: [Math.round(h * 0.07), 0], note: 'top trimmed' },
    { noise: 'telegram', crop: [0, Math.round(h * 0.12)], note: 'bottom trimmed' },
    { noise: 'lowq', crop: [Math.round(h * 0.04), Math.round(h * 0.08)], note: 'both trimmed' },
    { noise: 'grain', crop: [0, Math.round(h * 0.05)], note: 'bottom trimmed' },
  ];
  const cases = variants.map((v, n) => {
    const id = `real-${String(n).padStart(2, '0')}`;
    writeFileSync(join(dir, `${id}.jpg`), degrade(source, NOISE[v.noise], v.crop));
    return { id, set: 'real', kind: 'ok', viewport: 'real', noise: v.noise, note: v.note || '', now, expect, file: `${id}.jpg` };
  });
  writeFileSync(join(dir, 'cases.json'), JSON.stringify(cases, null, 1));
  console.log(`real: ${cases.length} cases in ${dir}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = {};
  for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
  if (args.real) buildReal(args);
  else await buildSynthetic();
}
