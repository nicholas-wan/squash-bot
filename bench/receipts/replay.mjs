// Local-only parser and crop regression check. No API keys, Wrangler, AI
// requests, Telegram requests or new result files. Replays existing answers,
// so it cannot evaluate new prompts or changes in the upstream models.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bookingFromReceipt } from '../../src/activesg-receipt.js';
import { BookingParseError } from '../../src/parser.js';
import { grade, CRITICAL } from './grade.mjs';
import { degrade } from './generate.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), 'out');
const args = process.argv.slice(2);
const quota = args.includes('--quota');
const sets = args.filter(a => !['--stress', '--combined', '--quota'].includes(a));
if (!sets.length) sets.push('dev', 'holdout');
const variants = {
  original: null,
  ...(args.includes('--stress') && {
    jpeg: { max: 2200, quality: 60 },
    resize: { max: 1050, quality: 85 },
    grain: { max: 1600, quality: 80, noise: 18 },
    dim: { max: 1700, quality: 84, brightness: -18 },
    blur: { max: 1280, quality: 85, blur: 1 },
  }),
  // Simulate repeated compression and resizing, including a six-pixel
  // court number that can lose the crossbar of a four.
  ...(args.includes('--combined') && {
    forward: { max: 1152, quality: 48 },
    small: { max: 850, quality: 70, noise: 8 },
    night: { max: 1410, quality: 73, brightness: -32, noise: 12 },
    soft: { max: 1500, quality: 72, blur: 1, brightness: -8 },
    softsmall: { max: 1140, quality: 60, blur: 1, noise: 6 },
    compact: { max: 968, quality: 64, brightness: -8, noise: 4 },
    softened: { max: 1360, quality: 77, blur: 1, contrast: -10 },
  }),
};
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const log = console.log;
const now = Date.now;
const fetch = globalThis.fetch;
let image;
globalThis.fetch = async url => {
  if (url === 'https://api.telegram.org/botoffline/getFile') {
    return Response.json({ ok: true, result: { file_path: 'local.jpg', file_size: image.length } });
  }
  if (url === 'https://api.telegram.org/file/botoffline/local.jpg') return new Response(image);
  throw new Error('Network disabled during receipt replay');
};
console.log = () => {};

async function replay(c, record) {
  if (!quota && (!record || record.case.now !== c.now || record.case.file !== c.file
      || JSON.stringify(record.case.expect) !== JSON.stringify(c.expect))) {
    throw new Error('Dataset does not match saved run for ' + c.id);
  }
  let missing = false;
  const AI = {
    async run(id, input) {
      if (quota) throw new Error('4006: daily free allocation exhausted');
      const text = input.question ?? input.messages[0].content[0].text;
      const saved = record.answers.find(a => id.endsWith('/' + a.model) && a.prompt === text.slice(0, 30));
      if (!saved?.answer) {
        // An independent crop may not have been available in the old run.
        if (input.question) missing = true;
        throw new Error('No saved response');
      }
      if (input.question) return { answer: saved.answer };
      return { choices: [{ finish_reason: saved.finish ?? 'stop', message: { content: saved.answer } }] };
    },
  };
  let result;
  try {
    result = await bookingFromReceipt({ AI, BOT_TOKEN: 'offline' }, { file_id: 'local' });
  } catch (error) {
    if (!(error instanceof BookingParseError)) throw error;
    if (missing) throw new Error('Missing full-page response for ' + c.id);
  }
  const outcome = !result ? 'rejected' : result.review ? 'review' : 'auto';
  return grade(c.expect, outcome, result?.booking, result?.partial);
}

try {
  for (const set of sets) {
    if (!/^[a-z0-9_-]+$/i.test(set)) throw new Error('Invalid dataset name');
    const dir = join(root, set);
    const file = readdirSync(dir).filter(f => /^results-.*\.json$/.test(f)).sort().at(-1);
    if (!quota && !file) throw new Error('No saved responses for ' + set);
    const cases = read(join(dir, 'cases.json'));
    const records = quota ? [] : read(join(dir, file));
    log('Offline', set, quota ? 'simulated 4006, pixels only' : file);
    for (const [label, preset] of Object.entries(variants)) {
      const counts = {};
      for (const c of cases) {
        Date.now = () => c.now;
        const bytes = readFileSync(join(dir, c.file));
        image = preset ? degrade(bytes, preset) : bytes;
        const saved = quota ? [null] : records.filter(r => r.id === c.id);
        if (!saved.length) throw new Error('No saved case for ' + c.id);
        for (const record of saved) {
          const result = await replay(c, record);
          counts[result] = (counts[result] ?? 0) + 1;
          if (CRITICAL.has(result) || result === 'missed' || result === 'partial') log(label, c.id, result);
          if (CRITICAL.has(result) || (!preset && (result === 'missed' || (!quota && result === 'partial')))) process.exitCode = 1;
        }
      }
      log(label, counts);
    }
  }
} finally {
  Date.now = now;
  globalThis.fetch = fetch;
  console.log = log;
}
