const ACTIVE_WINDOW_MS = 5 * 60_000;
const WEBSITE_ID = 'ed318632-ec0e-4916-b152-afc3f894bfd0';
const COLLECTOR = 'https://gateway.umami.is/api/send';
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function createPartySummaryReporter({ send = fetch } = {}) {
  const queued = new Set();

  function record(summary, endedAt) {
    // Use the real close time, but let it age out of Active visitors before sending.
    queued.add({ summary, endedAt, sendAt: endedAt + ACTIVE_WINDOW_MS + 1_000, retries: 0 });
  }

  async function deliver(report) {
    try {
      const response = await send(COLLECTOR, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(8_000),
        body: JSON.stringify({
          type: 'event',
          payload: {
            website: WEBSITE_ID,
            hostname: 'nmtv.online',
            url: '/party/host',
            name: 'Party Room Summary',
            tag: 'party-server',
            timestamp: Math.floor(report.endedAt / 1_000),
            data: report.summary,
          },
        }),
      });
      if (response.status === 429 && report.retries < 2) {
        report.retries++;
        report.sendAt = Date.now() + 60_000;
        queued.add(report);
        return;
      }
      if (!response.ok || !(await response.json()).sessionId) {
        console.warn('Party summary rejected by Umami', response.status);
      }
    } catch (error) {
      // An ambiguous network failure may have occurred after ingestion.
      console.warn('Party summary delivery failed', error.name);
    }
  }

  async function flush() {
    const now = Date.now();
    const deliveries = [];
    for (const report of queued) {
      if (now < report.sendAt) continue;
      queued.delete(report);
      deliveries.push(deliver(report));
    }
    await Promise.all(deliveries);
  }

  return { record, flush };
}

module.exports = { createPartySummaryReporter };
