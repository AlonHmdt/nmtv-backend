const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPartySummaryReporter } = require('./summary');

test('sends the summary once with the actual closing time after the active window', async t => {
  let now = 1_800_000_000_490;
  t.mock.method(Date, 'now', () => now);
  const send = t.mock.fn(async () => ({ok: true, json: async () => ({sessionId: 'test'})}));
  const reporter = createPartySummaryReporter({send});
  const summary = {uniqueGuests: 4, peakGuests: 2, reason: 'closed'};
  reporter.record(summary, now);
  now += 300_999;
  await reporter.flush();
  assert.equal(send.mock.callCount(), 0);

  now += 1;
  await Promise.all([reporter.flush(), reporter.flush()]);
  assert.equal(send.mock.callCount(), 1);
  const [url, options] = send.mock.calls[0].arguments;
  assert.equal(url, 'https://gateway.umami.is/api/send');
  const {payload} = JSON.parse(options.body);
  assert.equal(payload.name, 'Party Room Summary');
  assert.equal(payload.tag, 'party-server');
  assert.equal(payload.timestamp, 1_800_000_000);
  assert.deepEqual(payload.data, summary);
});

test('retries an explicit rate-limit rejection on the next sweep', async t => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const send = t.mock.fn(async () => ({ok: true, json: async () => ({sessionId: 'test'})}));
  send.mock.mockImplementationOnce(async () => ({status: 429}));
  const reporter = createPartySummaryReporter({send});
  reporter.record({uniqueGuests: 0, peakGuests: 0, reason: 'expired'}, now);
  now += 301_000;
  await reporter.flush();
  await reporter.flush();
  assert.equal(send.mock.callCount(), 1);
  now += 60_000;
  await reporter.flush();
  assert.equal(send.mock.callCount(), 2);
});
