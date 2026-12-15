// Measure exactly what someone can approve. A wrong prefilled form is an
// error even if nothing was added automatically. Only grade populated fields.
export function grade(expect, outcome, booking, partial) {
  if (expect.kind !== 'booking') {
    if (outcome === 'auto') return 'NEG-AUTO';
    if (outcome === 'review') return expect.kind === 'reject' ? 'NEG-REVIEW' : 'venue-review';
    return 'refused';
  }
  if (outcome === 'rejected') return 'missed';
  const sameTime = t => t.startsAt === expect.startsAt && t.endsAt === expect.endsAt;
  if (partial && outcome === 'review') {
    const { date, court, timing } = partial;
    const local = new Date(expect.startsAt + 8 * 3600000);
    if (date && (date.y !== local.getUTCFullYear() || date.mo !== local.getUTCMonth() + 1
        || date.d !== local.getUTCDate())) return 'WRONG-REVIEW';
    if ((court && court !== expect.court) || (timing && !sameTime(timing))) return 'WRONG-REVIEW';
    return 'partial';
  }
  if (booking && booking.court === expect.court && sameTime(booking)) return outcome;
  return outcome === 'auto' ? 'WRONG-AUTO' : 'WRONG-REVIEW';
}

export const CRITICAL = new Set(['WRONG-REVIEW', 'WRONG-AUTO', 'NEG-REVIEW', 'NEG-AUTO']);
