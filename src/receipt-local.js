import labels from './receipt-words.js';
import { words } from './receipt-hints.js';

// Small vocabulary for a known ActiveSG card. Only numbered courts, calendar
// words, half-hour times and fixed labels are compared. Never read the Who,
// identity, phone or payment rows. No external service or native dependency.
function normalized(grid) {
  const mean = grid.reduce((a, b) => a + b, 0) / grid.length;
  const centered = grid.map(x => x - mean);
  const length = Math.sqrt(centered.reduce((sum, x) => sum + x * x, 0));
  return centered.map(x => x / (length || 1));
}

const library = {};
function templates(kind) {
  const { values } = labels[kind];
  return library[kind] ??= Object.entries(values).map(([text, masks]) => ({
    text, shapes: masks.map(mask => normalized([...mask].map(cell => parseInt(cell, 16)))),
  }));
}

// Area averaging preserves narrow strokes in compressed Telegram photos.
function signature({ left, right, top, bottom }, pixel, columns) {
  const w = right - left + 1, h = bottom - top + 1;
  const grid = new Array(columns * 10).fill(0);
  for (let y = 0; y < h; y++) {
    const y0 = y * 10 / h, y1 = (y + 1) * 10 / h;
    for (let x = 0; x < w; x++) {
      const ink = 255 - pixel(left + x, top + y);
      if (!ink) continue;
      const x0 = x * columns / w, x1 = (x + 1) * columns / w;
      for (let j = Math.floor(y0); j < y1; j++) for (let i = Math.floor(x0); i < x1; i++) {
        const area = (Math.min(i + 1, x1) - Math.max(i, x0)) * (Math.min(j + 1, y1) - Math.max(j, y0));
        grid[j * columns + i] += area * ink;
      }
    }
  }
  return normalized(grid);
}

function read(box, kind, pixel, minimum, margin) {
  if (!box || box.bottom - box.top < 4) return null;
  const data = signature(box, pixel, labels[kind].nx);
  let best = 0, runnerUp = 0, result = null;
  for (const { text, shapes } of templates(kind)) {
    let score = 0;
    for (const shape of shapes) {
      let dot = 0;
      for (let i = 0; i < shape.length; i++) dot += shape[i] * data[i];
      score = Math.max(score, dot);
    }
    if (score > best) {
      runnerUp = best;
      best = score;
      result = text;
    } else runnerUp = Math.max(runnerUp, score);
  }
  return best >= minimum && best - runnerUp >= margin ? result : null;
}

function span(parts) {
  if (!parts.length) return null;
  return {
    left: parts[0].left, right: parts.at(-1).right,
    top: Math.min(...parts.map(p => p.top)), bottom: Math.max(...parts.map(p => p.bottom)),
  };
}

// A thin 1 is sometimes separated from the next digit. Keep the roles of
// the original words and consume a fixed grammar, never a free-form number.
function printedSlot(pieces, unit, pixel) {
  const w = box => box ? (box.right - box.left + 1) / unit : 0;
  const parts = pieces.slice(1); // When label
  if (parts.length < 5 || parts.length > 14) return {};
  const weekday = read(parts.shift(), 'weekday', pixel, 0.51, 0.09);
  const dayBox = span(parts.splice(0, w(parts[0]) < 8 && w(parts[1]) < 13 ? 2 : 1));
  const day = read(dayBox, 'day', pixel, 0.62, 0.055);
  const month = read(parts.shift(), 'month', pixel, 0.60, 0.10);
  const date = weekday && day && month ? weekday + ' ' + day + ' ' + month.slice(0, -1) : null;
  function time() {
    const digits = [parts.shift()];
    if (!digits[0]) return null;
    while (parts.length && digits.length < 3 && w(span(digits)) < 21) digits.push(parts.shift());
    const number = read(span(digits), 'hour', pixel, 0.60, 0.035);
    const half = read(parts.shift(), 'half', pixel, 0.59, 0.14);
    return number && half ? number + ' ' + half : null;
  }
  const start = time();
  if (parts.length === 0) return { date, start };
  const separator = parts.shift();
  if (w(separator) > 11 || separator.bottom - separator.top > 5 * unit) return { date };
  const end = time();
  return start && end && !parts.length ? { date, start, end } : { date };
}

export function readLocalLayout(pixels, width, height, box, hints) {
  const { unit, what, when, where, court, above } = box;
  const pixel = (x, y) => x < 0 || x >= width || y < 0 || y >= height ? 255 : pixels[4 * (y * width + x) + 1];
  const groups = (row, contrast = 48) => words(row, unit, pixel, contrast);
  const value = row => span(groups(row).slice(1));
  const sport = read(value(what), 'sport', pixel, 0.55, 0.16);
  const venue = read(value(where), 'venue', pixel, 0.40, 0.20);
  let status = 'unknown';
  for (const row of above) {
    const w = (row.right - row.left) / unit, h = (row.end - row.start) / unit;
    if (w < 150 || w > 260 || h < 15 || h > 30) continue;
    const title = read({ ...row, top: row.start, bottom: row.end }, 'status', pixel, 0.63, 0.05);
    if (title && title !== 'Booking confirmed!') return { status: 'inactive' };
    if (title) status = 'active';
  }
  const courtParts = groups(court, 50);
  const number = courtParts.length >= 3 && read(courtParts.at(-1), 'court', pixel, 0.64, 0.055);
  const candidate = /^0[1-5]$/.test(number) ? number[1] : null;
  const slot = printedSlot(groups(when), unit, pixel);
  // A faint edge on the numerals can make the clock ambiguous. Retry
  // stronger contrast only on that line. Never combine different dates.
  if (slot.date && !slot.start) {
    const alternatives = [80, 130].map(level => printedSlot(groups(when, level), unit, pixel))
      .filter(other => other.start && other.date === slot.date);
    const [first] = alternatives;
    if (first && alternatives.every(r => r.start === first.start && r.end === first.end)) {
      Object.assign(slot, first);
    }
  }
  // The separate stroke reader can still resolve a single whole hour.
  // Never use it for a range, whose end may just be out of view.
  if (slot.date && !slot.start && Object.hasOwn(slot, 'start') && hints.hour != null) {
    slot.start = (hints.hour % 12 || 12) + ':00 ' + (hints.hour >= 12 ? 'pm' : 'am');
  }
  return {
    status, sport, venue, ...slot,
    court: candidate && hints.court && hints.court !== candidate ? null : candidate || hints.court,
  };
}
