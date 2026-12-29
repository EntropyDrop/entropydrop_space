import type { CDPSession } from 'playwright';

type TraceEvent = { name: string; pid: number; tid: number; ts: number; ph?: string; dur?: number };
type Sample = { gap: number; cpu?: number; gcMs?: number; gcActivityMs?: number; taskMs?: number };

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
  let first = 1, longGaps = 0, longGapsWithGC = 0, longGapsWithoutGCActivity = 0;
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
      if (samples[first].gcActivityMs === 0) longGapsWithoutGCActivity++;
    }
  }
  return { intervals, blockMedianMs, longGaps,
    ...(samples[1].gcMs !== undefined && { longGapsWithGC }),
    ...(samples[1].gcActivityMs !== undefined && { longGapsWithoutGCActivity }) };
}

// Blink can schedule native heap sweeping outside V8's MinorGC/MajorGC
// events. Conservatively exclude the entire named task in the detailed run.
export function motionTraceEvent(name: string, source?: string) {
  if (name === 'ThreadControllerImpl::RunTask' || name === 'RunTask') {
    return /cppgc::|(?:Major|Minor)GC|IncrementalMarking|GarbageCollect|::Sweeper|::GC[A-Z]|::Heap::.*(Mark|Scavenge|Collect)|ConcurrentMarking/i.test(source ?? '')
      ? 'gc-task' : 'task';
  }
  if (/^(?:V8\.GC|BlinkGC|CppGC|GC\.|Memory\.GC)/i.test(name)) return 'gc-scope';
}

export async function startGCTrace(session: CDPSession, tasks = false) {
  const events: TraceEvent[] = [];
  session.on('Tracing.dataCollected', ({ value }) => {
    for (const { name: event, pid, tid, ts, ph, dur, args } of value) {
      // Playwright declares each CDP field as a string, including this object.
      const details = args as unknown as { src_func?: string } | undefined;
      const name = event === FRAME || event === 'MinorGC' || event === 'MajorGC' ? event
        : tasks && ph === 'X' ? motionTraceEvent(event, details?.src_func) : undefined;
      if (!name) continue;
      // Retain the numeric coordinates without the large trace arguments.
      events.push({ name, pid: Number(pid), tid: Number(tid), ts: Number(ts), ph, dur: Number(dur) });
    }
  });
  await session.send('Tracing.start', {
    categories: '-*,devtools.timeline,blink.user_timing' + (tasks ? ',toplevel,blink_gc,v8,disabled-by-default-v8.gc' : ''),
    transferMode: 'ReportEvents',
  });
  return async (samples: Sample[]) => {
    const done = new Promise<{ dataLossOccurred?: boolean }>(resolve => session.once('Tracing.tracingComplete', resolve));
    await session.send('Tracing.end');
    if ((await done).dataLossOccurred) throw Error('Incomplete GC trace. Try a shorter route.');
    return summarizeGC(events, samples, tasks);
  };
}

/** Markers use the same clock as the GC events. Attribute pauses to the
 * following sample's start-to-start gap, including time between callbacks.
 * Ignore worker threads, warm-up and the unbounded tail after the last mark. */
export function summarizeGC(events: TraceEvent[], samples: Sample[], tasks = false) {
  events.sort((a, b) => a.ts - b.ts);
  const marks = events.filter(e => e.name === FRAME);
  const main = marks[0];
  if (marks.length < 2 || marks.length !== samples.length
    || marks.some(e => e.pid !== main.pid || e.tid !== main.tid)) {
    throw Error('GC trace markers do not match the measured route.');
  }
  const pauses = { MinorGC: [] as number[], MajorGC: [] as number[] };
  // Trace scopes may nest. Since events are sorted, each union only needs
  // its rightmost endpoint. Charge a span to both gaps if it crosses a mark.
  const end = marks.at(-1)!.ts;
  function coverage() {
    const ms = new Float64Array(marks.length);
    let until = main.ts, i = 1;
    function add(start: number, stop: number) {
      let from = Math.max(start, until);
      while (from < stop) {
        while (marks[i].ts <= from) i++;
        const to = Math.min(marks[i].ts, stop);
        ms[i] += (to - from) / 1000;
        from = to;
      }
      until = Math.max(until, stop);
    }
    return { ms, add };
  }
  const costs = coverage(), activity = coverage(), busy = coverage();
  for (const e of events) {
    if (e.pid !== main.pid || e.tid !== main.tid || e.ts >= end) continue;
    const collection = e.name === 'MinorGC' || e.name === 'MajorGC';
    const task = tasks && (e.name === 'task' || e.name === 'gc-task');
    if (!collection && !task && !(tasks && e.name === 'gc-scope')) continue;
    if (e.ph !== 'X' || e.dur === undefined || !Number.isFinite(e.dur) || e.dur < 0) throw Error('Unsupported Chrome GC trace format.');
    const from = Math.max(main.ts, e.ts), to = Math.min(end, e.ts + e.dur);
    if (to <= from) continue;
    if (e.name === 'MinorGC' || e.name === 'MajorGC') {
      pauses[e.name].push((to - from) / 1000);
      costs.add(from, to);
    }
    if (task) busy.add(from, to);
    if (tasks && e.name !== 'task') activity.add(from, to);
  }
  if (tasks && !busy.ms.some(Boolean)) throw Error('No main-thread tasks in the Chrome trace.');
  let gapsWithGC = 0, over25msWithGC = 0;
  for (let j = 1; j < samples.length; j++) {
    samples[j].gcMs = round(costs.ms[j]);
    if (tasks) {
      samples[j].gcActivityMs = round(activity.ms[j]);
      samples[j].taskMs = round(busy.ms[j]);
    }
    if (!costs.ms[j]) continue;
    gapsWithGC++;
    if (samples[j].gap > 25) over25msWithGC++;
  }
  function stats(ms: number[]) {
    ms.sort((a, b) => a - b);
    return { count: ms.length, totalMs: round(ms.reduce((a, b) => a + b, 0)),
      p95Ms: round(ms[Math.ceil(ms.length * .95) - 1] ?? 0), maxMs: round(ms.at(-1) ?? 0) };
  }
  return { intervals: marks.length - 1, gapsWithGC, over25msWithGC,
    minor: stats(pauses.MinorGC), major: stats(pauses.MajorGC),
    ...(tasks && { withoutGCActivity: summarizeWithoutGC(samples) }) };
}

/** Gap and task measurements end at sample i. Callback work starts at i-1.
 * Task spans include preemption. Uncovered time has no implied cause. */
function summarizeWithoutGC(samples: Sample[]) {
  const gap: number[] = [], cpu: number[] = [];
  let over25ms = 0, longest = 0;
  for (let i = 1; i < samples.length; i++) {
    if (samples[i].gcActivityMs !== 0) continue;
    gap.push(samples[i].gap);
    if (samples[i].gap > 25) over25ms++;
    if (!longest || samples[i].gap > samples[longest].gap) longest = i;
    const work = samples[i - 1].cpu;
    if (work !== undefined) cpu.push(work);
  }
  function tail(ms: number[]) {
    if (!ms.length) return null;
    ms.sort((a, b) => a - b);
    return { p99: round(ms[Math.ceil(ms.length * .99) - 1]), p999: round(ms[Math.ceil(ms.length * .999) - 1]),
      max: round(ms.at(-1)!) };
  }
  return { intervals: gap.length, over25ms, gapMs: tail(gap), callbackMs: tail(cpu),
    longest: longest ? { startIndex: longest - 1, taskMs: samples[longest].taskMs, callbackMs: samples[longest - 1].cpu } : null };
}
