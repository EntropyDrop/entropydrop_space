import type { CDPSession } from 'playwright';

type TraceEvent = { name: string; pid: number; tid: number; ts: number; ph?: string; dur?: number };
type Sample = { gap: number; gcMs?: number };

// Record only on explicit request. Tracing has overhead, so normal runs
// should remain the source of frame-time comparisons.
const FRAME = 'space-benchmark-frame';
const round = (n: number) => Math.round(n * 1000) / 1000;

/** Compare callback intervals locally. A switch from 60 to 30 Hz shifts
 * the medians even when there are no isolated spikes. */
export function summarizeCadence(samples: Sample[]) {
  const intervals = samples.length - 1;
  if (intervals < 1) throw Error('Need two samples to measure a callback interval.');
  const blocks = Math.max(1, Math.round(intervals / 80));
  const blockMedianMs: number[] = [];
  let first = 1, longGaps = 0, longGapsWithGC = 0;
  for (let block = 1; block <= blocks; block++) {
    // Split evenly so a short tail cannot set its own baseline.
    const end = 1 + Math.round(intervals * block / blocks);
    const gaps = samples.slice(first, end).map(s => s.gap).sort((a, b) => a - b);
    const median = (gaps[Math.floor(gaps.length / 2)] + gaps[Math.floor((gaps.length - 1) / 2)]) / 2;
    blockMedianMs.push(round(median));
    for (; first < end; first++) {
      if (samples[first].gap <= median * 1.5) continue;
      longGaps++;
      if (samples[first].gcMs) longGapsWithGC++;
    }
  }
  return { intervals, blockMedianMs, longGaps, ...(samples[1].gcMs !== undefined && { longGapsWithGC }) };
}

export async function startGCTrace(session: CDPSession) {
  const events: TraceEvent[] = [];
  session.on('Tracing.dataCollected', ({ value }) => {
    for (const { name, pid, tid, ts, ph, dur } of value) {
      if (name !== FRAME && name !== 'MinorGC' && name !== 'MajorGC') continue;
      // Playwright types these CDP fields as strings. Retain only the
      // numeric coordinates needed here, without the large trace arguments.
      events.push({ name, pid: Number(pid), tid: Number(tid), ts: Number(ts), ph, dur: Number(dur) });
    }
  });
  await session.send('Tracing.start', {
    categories: '-*,devtools.timeline,blink.user_timing',
    transferMode: 'ReportEvents',
  });
  return async (samples: Sample[]) => {
    const done = new Promise<{ dataLossOccurred?: boolean }>(resolve => session.once('Tracing.tracingComplete', resolve));
    await session.send('Tracing.end');
    if ((await done).dataLossOccurred) throw Error('Incomplete GC trace. Try a shorter route.');
    return summarizeGC(events, samples);
  };
}

/** Markers use the same clock as the GC events. Attribute pauses to the
 * following sample's start-to-start gap, including time between callbacks.
 * Ignore worker threads, warm-up and the unbounded tail after the last mark. */
export function summarizeGC(events: TraceEvent[], samples: Sample[]) {
  events.sort((a, b) => a.ts - b.ts);
  const marks = events.filter(e => e.name === FRAME);
  const main = marks[0];
  if (marks.length < 2 || marks.length !== samples.length
    || marks.some(e => e.pid !== main.pid || e.tid !== main.tid)) {
    throw Error('GC trace markers do not match the measured route.');
  }
  const pauses = { MinorGC: [] as number[], MajorGC: [] as number[] };
  const costs = new Float64Array(marks.length);
  let i = 1;
  for (const e of events) {
    if (e.pid !== main.pid || e.tid !== main.tid || e.ts < main.ts || e.ts >= marks.at(-1)!.ts
      || (e.name !== 'MinorGC' && e.name !== 'MajorGC')) continue;
    if (e.ph !== 'X' || e.dur === undefined || !Number.isFinite(e.dur)) throw Error('Unsupported Chrome GC trace format.');
    while (marks[i].ts <= e.ts) i++;
    pauses[e.name].push(e.dur / 1000);
    costs[i] += e.dur / 1000;
  }
  let gapsWithGC = 0, over25msWithGC = 0;
  for (let j = 1; j < samples.length; j++) {
    samples[j].gcMs = round(costs[j]);
    if (!costs[j]) continue;
    gapsWithGC++;
    if (samples[j].gap > 25) over25msWithGC++;
  }
  function stats(ms: number[]) {
    ms.sort((a, b) => a - b);
    return { count: ms.length, totalMs: round(ms.reduce((a, b) => a + b, 0)),
      p95Ms: round(ms[Math.ceil(ms.length * .95) - 1] ?? 0), maxMs: round(ms.at(-1) ?? 0) };
  }
  return { intervals: marks.length - 1, gapsWithGC, over25msWithGC,
    minor: stats(pauses.MinorGC), major: stats(pauses.MajorGC) };
}
