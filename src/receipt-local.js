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

// A separable binomial blur approximates the softened edges of resampled
// type. Cache this second set of masks lazily, only for uncertain fields.
function soften(grid, columns) {
  for (const step of [1, columns]) {
    grid = grid.map((value, i) => {
      function neighbour(offset) {
        const j = i + step * offset;
        if (step === 1 && Math.floor(j / columns) !== Math.floor(i / columns)) return 0;
        return grid[j] || 0;
      }
      return 6 * value + 4 * (neighbour(-1) + neighbour(1)) + neighbour(-2) + neighbour(2);
    });
  }
  return grid;
}

const library = {};
function templates(kind, soft) {
  const { values, nx } = labels[kind];
  const key = soft ? kind + 'Soft' : kind;
  return library[key] ??= Object.entries(values).map(([text, masks]) => ({
    text,
    shapes: masks.map(mask => {
      const grid = [...mask].map(cell => parseInt(cell, 16));
      return normalized(soft ? soften(grid, nx) : grid);
    }),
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

function read(box, kind, pixel, minimum, margin, soft = false) {
  if (!box || box.bottom - box.top < 4) return null;
  const data = signature(box, pixel, labels[kind].nx);
  let best = 0, runnerUp = 0, result = null;
  for (const { text, shapes } of templates(kind, soft)) {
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

// A washed-out 03 or 04 can resemble 01 when its outer stroke vanishes.
// A narrow one needs both strong separation and a credible aspect ratio.
// For faint digits try a one-pixel adjustment at each side. Require all
// confident matches to agree and never infer a one by trimming a stroke.
function courtFromRow(row, groups, unit, pixel) {
  const boxes = [];
  for (const contrast of [50, 36, 26, 44, 62, 20, 30, 33]) {
    const parts = groups(row, contrast);
    if (parts.length < 3) continue;
    const digits = parts.at(-1);
    const w = digits.right - digits.left + 1;
    const h = digits.bottom - digits.top + 1;
    if (w < 11 * unit || w > 21 * unit || h < 6) continue;
    const number = read(digits, 'court', pixel, h < 7 ? 0.76 : 0.64, 0.055);
    if (number === '01') {
      if (w <= 1.3 * h && read(digits, 'court', pixel, 0.76, 0.15, true) === number) return '1';
    } else if (number) return /^0[2-5]$/.test(number) ? number[1] : null;
    if (h >= 7 && w >= 14 * unit) boxes.push(digits);
  }
  const found = new Set();
  for (const box of boxes) {
    for (const [left, right] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      const shifted = { ...box, left: box.left + left, right: box.right + right };
      const number = read(shifted, 'court', pixel, 0.8, 0.12, true);
      if (number) found.add(number);
    }
  }
  const [one] = found;
  return found.size === 1 && /^0[2-5]$/.test(one) ? one[1] : null;
}

function readSlot(row, groups, unit, pixel) {
  const slot = printedSlot(groups(row), unit, pixel);
  if (slot.date && slot.start) return slot;
  // Recover only a consistent reading of the entire line. A range
  // cannot become a single hour by combining two different readings.
  for (const soft of [false, true]) {
    const levels = soft ? [36, 42, 48, 54, 60] : [36, 56, 64, 72, 80, 90, 100, 115, 130];
    const valid = levels.map(level => printedSlot(groups(row, level), unit, pixel, soft))
      .filter(r => r.date);
    if (!valid.length) continue;
    slot.date ??= valid[0].date;
    if (valid.some(r => r.date !== slot.date)) return { date: null };
    const complete = valid.filter(r => r.start);
    if (!complete.length) continue;
    const [first] = complete;
    if (!complete.every(r => r.start === first.start && r.end === first.end)) return { date: slot.date };
    return first;
  }
  return slot;
}

// Retry the same clock using only its darkest ink to define the edges.
function narrow(box, pixel) {
  let left = Infinity, top = Infinity, bottom = -1, right = -1;
  for (let y = box.top; y <= box.bottom; y++) {
    for (let x = box.left; x <= box.right; x++) {
      if (pixel(x, y) > 125) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  return left <= right ? { left, right, top, bottom } : null;
}

// A thin 1 is sometimes separated from the next digit. Keep the roles of
// the original words and consume a fixed grammar, never a free-form number.
function printedSlot(pieces, unit, pixel, soft = false) {
  const w = box => box ? (box.right - box.left + 1) / unit : 0;
  const parts = pieces.slice(1); // When label
  if (parts.length < 5 || parts.length > 14) return {};
  const weekday = read(parts.shift(), 'weekday', pixel, 0.51, 0.09, soft);
  const dayBox = span(parts.splice(0, w(parts[0]) < 8 && w(parts[1]) < 13 ? 2 : 1));
  const day = read(dayBox, 'day', pixel, 0.62, 0.055, soft);
  const month = read(parts.shift(), 'month', pixel, 0.60, 0.10, soft);
  const date = weekday && day && month ? weekday + ' ' + day + ' ' + month.slice(0, -1) : null;
  function time() {
    const digits = [parts.shift()];
    if (!digits[0]) return null;
    while (parts.length && digits.length < 3 && w(span(digits)) < 21) digits.push(parts.shift());
    const clock = span(digits);
    const number = soft ? read(clock, 'hour', pixel, 0.86, 0.05, true)
      : read(clock, 'hour', pixel, 0.60, 0.035) || read(narrow(clock, pixel), 'hour', pixel, 0.84, 0.10);
    const half = read(parts.shift(), 'half', pixel, 0.59, 0.14, soft);
    // After smoothing, a faded 3 can look like a single vertical stroke.
    // A one must be legible in the original masks or the stroke reader.
    if (soft && number?.startsWith('1:')) return null;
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
  const candidate = courtFromRow(court, groups, unit, pixel);
  const slot = readSlot(when, groups, unit, pixel);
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
