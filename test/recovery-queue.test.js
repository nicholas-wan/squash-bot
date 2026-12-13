import { beforeEach, expect, it, vi } from 'vitest';

const consumers = vi.hoisted(() => ({ reminder: vi.fn(), notice: vi.fn() }));
vi.mock('../src/bookings.js', async (original) => ({
  ...await original(), consumeReminderRecovery: consumers.reminder,
}));
vi.mock('../src/private-notices.js', async (original) => ({
  ...await original(), consumePrivateNoticeRecovery: consumers.notice,
}));
import worker from '../src/index.js';

beforeEach(() => { consumers.reminder.mockReset(); consumers.notice.mockReset(); });
const message = (id, body) => ({ id, body, ack: vi.fn(), retry: vi.fn() });

it('dispatches reminder and private-notice recovery jobs and acknowledges each completed job', async () => {
  const jobs = [message('1', { type: 'release' }),
    message('2', { type: 'private-notice-create' }), message('3', { type: 'private-notice-release' })];
  const env = {};
  await worker.queue({ messages: jobs }, env);
  expect(consumers.reminder).toHaveBeenCalledExactlyOnceWith(env, jobs[0].body);
  expect(consumers.notice).toHaveBeenCalledTimes(2);
  expect(consumers.notice).toHaveBeenCalledWith(env, jobs[1].body, expect.any(Function));
  for (const job of jobs) {
    expect(job.ack).toHaveBeenCalledOnce();
    expect(job.retry).not.toHaveBeenCalled();
  }
});

it('retains an unsuccessful job for redelivery while allowing other jobs to complete', async () => {
  consumers.reminder.mockRejectedValueOnce(new Error('D1 temporarily unavailable'));
  const jobs = [message('failed', { type: 'release' }), message('ready', { type: 'private-notice-create' })];
  await worker.queue({ messages: jobs }, {});
  expect(jobs[0].ack).not.toHaveBeenCalled();
  expect(jobs[0].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
  expect(jobs[1].ack).toHaveBeenCalledOnce();
  expect(jobs[1].retry).not.toHaveBeenCalled();
});

it('dispatches tracking work to the reminder consumer', async () => {
  const job = message('track', { type: 'track', messageId: 50 });
  await worker.queue({ messages: [job] }, {});
  expect(consumers.reminder).toHaveBeenCalledExactlyOnceWith({}, job.body);
  expect(job.ack).toHaveBeenCalledOnce();
});
