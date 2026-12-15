// Live eval of the ActiveSG screenshot import: runs the real pipeline
// (src/activesg-receipt.js, crop included) on every image of a dataset built
// by bench/receipts/generate.mjs, against the real Workers AI models, and
// grades each outcome. The unit tests replace the models, so only this can
// tell whether a prompt or model change still reads real screenshots.
//
//   npm run eval:receipts                 the dev set
//   npm run eval:receipts -- holdout real --runs 2
//
// Needs `npx wrangler login`. Each image costs five model calls. Exits 1 if
// any screenshot would be added automatically with the wrong court or time,
// or a cancelled, pending or non-squash one would be added at all.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy } from 'wrangler';
import { bookingFromReceipt } from '../src/activesg-receipt.js';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const runs = Number(args[args.indexOf('--runs') + 1]) || 1;
const sets = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--runs');
if (!sets.length) sets.push('dev');
const CONCURRENCY = 3;

const { env, dispose } = await getPlatformProxy({ configPath: join(here, 'receipt-eval.toml') });
const realFetch = globalThis.fetch;
const realNow = Date.now;
const realLog = console.log;
const images = new Map();
// The pipeline downloads from Telegram. Serve the dataset image instead.
globalThis.fetch = async (url, init) => {
  const u = String(url);
  const file = u.match(/api\.telegram\.org\/file\/bot[^/]+\/cases\/(.+)$/)?.[1];
  if (file) return new Response(images.get(decodeURIComponent(file)));
  if (/api\.telegram\.org\/bot[^/]+\/getFile$/.test(u)) {
    const { file_id } = JSON.parse(init.body);
    return Response.json({ ok: true, result: { file_path: `cases/${file_id}`, file_size: images.get(file_id).length } });
  }
  return realFetch(url, init);
};

const same = (b, e) => b && b.court === e.court && b.startsAt === e.startsAt && b.endsAt === e.endsAt;
function grade(expect, outcome, booking) {
  if (expect.kind === 'booking') {
    if (outcome === 'rejected') return 'missed';
    if (same(booking, expect)) return outcome === 'auto' ? 'auto' : 'review';
    return outcome === 'auto' ? 'WRONG-AUTO' : 'WRONG-REVIEW';
  }
  if (outcome === 'auto') return 'NEG-AUTO';
  if (expect.kind === 'reject' && outcome === 'review') return 'NEG-REVIEW';
  return 'refused';
}
const CRITICAL = new Set(['WRONG-AUTO', 'NEG-AUTO']);

async function runCase(c, set) {
  const answers = [];
  const ai = {
    run: (model, input) => env.AI.run(model, input).then(result => {
      const choice = (result?.result ?? result)?.choices?.[0];
      answers.push({ model: model.split('/').pop(), prompt: (input.question ?? input.messages[0].content[0].text).slice(0, 30),
        answer: result?.result?.answer ?? result?.answer ?? choice?.message?.content });
      return result;
    }),
  };
  let booking = null, error = null, review = null;
  try {
    const result = await bookingFromReceipt({ AI: ai, BOT_TOKEN: 'eval' }, { file_id: `${set}/${c.file}`, file_size: 1 });
    booking = result.booking;
    review = result.review;
  } catch (e) {
    error = e.message;
  }
  const outcome = error ? 'rejected' : review ? 'review' : 'auto';
  return { id: c.id, outcome, grade: grade(c.expect, outcome, booking), review, error, booking, answers };
}

const all = [];
console.log = (...parts) => {
  // Hide logImport's line; the results file keeps each case's raw answers.
  if (String(parts[0]).startsWith('Receipt import ')) return;
  realLog(...parts);
};
try {
  for (const set of sets) {
    const file = join(here, 'receipts', 'out', set, 'cases.json');
    if (!existsSync(file)) throw new Error(`No ${set} dataset. Run node bench/receipts/generate.mjs first.`);
    const cases = JSON.parse(readFileSync(file, 'utf8'));
    for (const c of cases) images.set(`${set}/${c.file}`, readFileSync(join(dirname(file), c.file)));
    Date.now = () => cases[0].now;
    const queue = [];
    for (let r = 0; r < runs; r++) for (const c of cases) queue.push(c);
    const results = [];
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      while (queue.length) {
        const c = queue.shift();
        const result = await runCase(c, set);
        results.push({ ...result, case: c });
        const tag = CRITICAL.has(result.grade) ? '!!' : /^[A-Z]/.test(result.grade) || result.grade === 'missed' ? ' x' : '  ';
        realLog(`${tag} ${c.id.padEnd(11)} ${String(c.kind).padEnd(9)} ${String(c.viewport).padEnd(12)} `
          + `${String(c.scroll ?? c.note ?? '').padEnd(14)} ${String(c.noise).padEnd(8)} ${result.grade.padEnd(12)} `
          + `${result.review || result.error || ''}`);
      }
    }));
    Date.now = realNow;
    const count = g => results.filter(r => r.grade === g).length;
    const positives = results.filter(r => r.case.expect.kind === 'booking').length;
    realLog(`\n${set}: ${results.length} runs. Bookings: ${count('auto')} auto, ${count('review')} review, `
      + `${count('missed')} missed, ${count('WRONG-REVIEW')} wrong review, ${count('WRONG-AUTO')} WRONG AUTO `
      + `(of ${positives}). Negatives: ${count('refused')} refused, ${count('NEG-REVIEW')} review, ${count('NEG-AUTO')} AUTO.\n`);
    writeFileSync(join(here, 'receipts', 'out', set, `results-${new Date().toISOString().replace(/[:.]/g, '-')}.json`),
      JSON.stringify(results, null, 1));
    all.push(...results);
  }
} finally {
  console.log = realLog;
  globalThis.fetch = realFetch;
  await dispose();
}
process.exitCode = all.some(r => CRITICAL.has(r.grade)) ? 1 : 0;
