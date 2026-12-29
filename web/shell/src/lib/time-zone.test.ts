import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enterNative, leaveNative } from './native.fixture';

vi.mock('./host', async (original) => (await import('./native.fixture')).hostWithNative(original));


const invoke = vi.fn();

const EVENT = 'workfort:time-zone';

const listeners: Array<[string, EventListenerOrEventListenerObject]> = [];
let seen: unknown[] = [];

async function load() {
  vi.resetModules();
  return import('./time-zone');
}

type Offsets = Array<[iso: string, offsetMinutes: number]>;

const list = (offsets: Offsets) =>
  offsets.map(([iso, offsetMinutes]) => ({ fromUtcMs: Date.parse(iso), offsetMinutes }));

/** The command's reply for a system with these offsets. */
function host(fixedZone: string, offsets: Offsets, untilUtcMs = Date.parse('2028-12-16T00:00:00Z')) {
  return { systemOffsetMinutes: 0, systemZone: null, fixedZone, offsets: list(offsets), untilUtcMs };
}

/** Makes `getTimezoneOffset()` follow these offsets, as the WebView's own rules. */
function webview(offsets: Offsets) {
  const entries = list(offsets);
  vi.spyOn(Date.prototype, 'getTimezoneOffset').mockImplementation(function (this: Date) {
    const entry = entries.filter((e) => e.fromUtcMs <= this.getTime()).at(-1) ?? entries[0];
    return -entry.offsetMinutes;
  });
}

const START = '2020-01-01T00:00:00Z';
/** Edmonton-style: the last clock change is in March 2026. */
const SYSTEM: Offsets = [
  [START, -420],
  ['2025-03-09T09:00:00Z', -360],
  ['2025-11-02T08:00:00Z', -420],
  ['2026-03-08T09:00:00Z', -360],
];
/** The same zone with old rules: back to UTC-7 each winter. */
const OLD_RULES: Offsets = [
  ...SYSTEM,
  ['2026-11-01T08:00:00Z', -420],
  ['2027-03-14T09:00:00Z', -360],
  ['2027-11-07T08:00:00Z', -420],
  ['2028-03-12T09:00:00Z', -360],
  ['2028-11-05T08:00:00Z', -420],
];

const CLEARED = [undefined, undefined, undefined];

function published() {
  return [
    window.__WORKFORT_TIME_ZONE__,
    document.documentElement.dataset.timeZone,
    window.__WORKFORT_TIME_ZONE_OFFSETS__,
  ];
}

/** Starts detection and waits for the first check. */
async function start() {
  const tz = await load();
  tz.installTimeZone();
  await tz.timeZoneReady();
  return tz;
}

async function refocus() {
  const calls = invoke.mock.calls.length;
  window.dispatchEvent(new Event('focus'));
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(calls + 1));
  // Let the check that awaited the command finish.
  await new Promise((r) => setTimeout(r));
}

beforeEach(() => {
  seen = [];
  invoke.mockReset();
  enterNative(invoke);
  // Fake only the hourly re-check, so no interval outlives its test.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const add = window.addEventListener.bind(window);
  vi.spyOn(window, 'addEventListener').mockImplementation(
    (type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
      listeners.push([type, fn]);
      add(type, fn, opts);
    },
  );
  window.addEventListener(EVENT, (e) => seen.push((e as CustomEvent).detail));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const [type, fn] of listeners.splice(0)) window.removeEventListener(type, fn);
  leaveNative();
  delete window.WorkFortAndroid;
  delete window.__WORKFORT_TIME_ZONE__;
  delete window.__WORKFORT_TIME_ZONE_OFFSETS__;
  delete document.documentElement.dataset.timeZone;
});

describe('installTimeZone', () => {
  it('publishes the zone and the offsets when the WebView has old rules', async () => {
    webview(OLD_RULES);
    invoke.mockResolvedValue(host('Etc/GMT+6', SYSTEM));
    await start();

    expect(published()).toEqual(['Etc/GMT+6', 'Etc/GMT+6', list(SYSTEM)]);
    expect(seen).toEqual([{ timeZone: 'Etc/GMT+6', offsets: list(SYSTEM) }]);
  });

  it('publishes when they agree today but not in winter', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: Date.parse('2026-07-01T00:00:00Z') });
    webview(OLD_RULES);
    expect(new Date().getTimezoneOffset()).toBe(360);
    invoke.mockResolvedValue(host('Etc/GMT+6', SYSTEM));
    await start();

    expect(published()).toEqual(['Etc/GMT+6', 'Etc/GMT+6', list(SYSTEM)]);
  });

  it.each<[string, Offsets, Offsets]>([
    ['a half-hour zone without changes', [[START, 330]], [[START, 300]]],
    ['changes that only the WebView has', [[START, 60]], [[START, 60], ['2024-03-11T01:00:00Z', 0], ['2024-04-14T01:00:00Z', 60]]],
    ['changes that only the system has', [[START, 0], ['2024-03-31T01:00:00Z', 60], ['2024-10-27T01:00:00Z', 0]], [[START, 0]]],
    ['a change one hour apart', [[START, 630], ['2024-10-05T15:30:00Z', 660]], [[START, 630], ['2024-10-05T16:30:00Z', 660]]],
    ['a difference only at the end of the range', [[START, 0]], [[START, 0], ['2028-12-16T00:00:00Z', 60]]],
  ])('finds %s', async (_name, system, view) => {
    webview(view);
    invoke.mockResolvedValue(host('Etc/GMT', system));
    await start();

    expect(published()).toEqual(['Etc/GMT', 'Etc/GMT', list(system)]);
  });

  it.each([
    ['the WebView agrees throughout', SYSTEM, host('Etc/GMT+6', SYSTEM)],
    ['neither side has changes', [[START, 0]] as Offsets, host('Etc/GMT', [[START, 0]])],
    ['the system offset is unknown', OLD_RULES, null],
    ['Intl cannot use the zone', OLD_RULES, host('Not/AZone', SYSTEM)],
  ])('publishes nothing when %s', async (_name, view, result) => {
    webview(view);
    invoke.mockResolvedValue(result);
    await start();

    expect(invoke).toHaveBeenCalledWith('get_host_time_zone', undefined);
    expect(published()).toEqual(CLEARED);
    expect(seen).toEqual([]);
  });

  it('sends the event when only the list changes', async () => {
    webview(OLD_RULES);
    invoke.mockResolvedValue(host('Etc/GMT+6', SYSTEM));
    await start();

    const changed: Offsets = [...SYSTEM, ['2027-11-07T08:00:00Z', -420]];
    invoke.mockResolvedValue(host('Etc/GMT+6', changed));
    await refocus();

    expect(published()).toEqual(['Etc/GMT+6', 'Etc/GMT+6', list(changed)]);
    expect(seen).toEqual([
      { timeZone: 'Etc/GMT+6', offsets: list(SYSTEM) },
      { timeZone: 'Etc/GMT+6', offsets: list(changed) },
    ]);
  });

  it('sends no event when only the end of the range moves', async () => {
    webview(OLD_RULES);
    const first = host('Etc/GMT+6', SYSTEM);
    invoke.mockResolvedValue(first);
    await start();

    invoke.mockResolvedValue(host('Etc/GMT+6', SYSTEM, first.untilUtcMs + 60 * 60 * 1000));
    await refocus();
    expect(seen).toHaveLength(1);
  });

  it('re-checks hourly, and clears everything once the WebView agrees', async () => {
    webview(OLD_RULES);
    invoke.mockResolvedValue(host('Etc/GMT+6', SYSTEM));
    await start();

    webview(SYSTEM);
    vi.advanceTimersByTime(60 * 60 * 1000);
    await vi.waitFor(() => expect(published()).toEqual(CLEARED));
    expect(seen).toEqual([{ timeZone: 'Etc/GMT+6', offsets: list(SYSTEM) }, {}]);
  });

  it('keeps the last zone and still resolves when the command fails', async () => {
    invoke.mockRejectedValue(new Error('no such command'));
    const tz = await load();
    tz.publishTimeZone({ timeZone: 'Etc/GMT+6', offsets: list(SYSTEM) });
    tz.installTimeZone();
    await tz.timeZoneReady();
    expect(published()).toEqual(['Etc/GMT+6', 'Etc/GMT+6', list(SYSTEM)]);
  });

  it('does nothing in a browser or on Android', async () => {
    leaveNative();
    const browser = await load();
    browser.installTimeZone();
    await browser.timeZoneReady();

    enterNative(invoke);
    window.WorkFortAndroid = {} as typeof window.WorkFortAndroid;
    const android = await load();
    android.installTimeZone();
    await android.timeZoneReady();

    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('host dates', () => {
  const HM = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const;

  it('use the offset at each moment, the first one before the list', async () => {
    const tz = await load();
    tz.publishTimeZone({ timeZone: 'Etc/GMT+6', offsets: list(SYSTEM) });
    const at = (iso: string) => tz.formatHostDate(new Date(iso), HM);
    expect(at('2019-07-01T12:00:00Z')).toBe('05:00');
    expect(at('2026-03-08T08:59:00Z')).toBe('01:59');
    expect(at('2026-03-08T09:00:00Z')).toBe('03:00');
    expect(at('2026-12-27T01:12:26Z')).toBe('19:12');
  });

  it('know offsets that are not whole hours, the day and the minutes', async () => {
    const tz = await load();
    tz.publishTimeZone({ timeZone: '+05:30', offsets: list([[START, 330]]) });
    const [before, midnight] = [new Date('2026-12-26T18:29:00Z'), new Date('2026-12-26T18:30:00Z')];
    expect(tz.formatHostDate(before, HM)).toBe('23:59');
    expect(tz.isSameHostDay(before, midnight)).toBe(false);
    expect([before, midnight].map(tz.hostMinutesOfDay)).toEqual([23 * 60 + 59, 0]);
  });

  it('are the WebView’s own when nothing is published', async () => {
    const tz = await load();
    const date = new Date(2026, 11, 26, 23, 59);
    expect(tz.formatHostDate(date)).toBe(date.toLocaleString());
    expect(tz.hostMinutesOfDay(date)).toBe(23 * 60 + 59);
    expect(tz.isSameHostDay(date, new Date(2026, 11, 26))).toBe(true);
    expect(tz.isSameHostDay(date, new Date(2026, 11, 27))).toBe(false);
  });

  it('asks a loopback host that has the command, and no other', async () => {
    vi.doUnmock('./host'); // the real one, with its HTTP
    leaveNative();
    const answer = host('Etc/GMT+6', SYSTEM);
    const fetch = vi.fn(async () => new Response(JSON.stringify(answer)));
    vi.stubGlobal('fetch', fetch);
    webview(OLD_RULES);
    const launch = async (capabilities: string[]) => {
      vi.resetModules();
      Object.defineProperty(window, '__WORKFORT_HOST__', {
        value: { version: 1, transport: 'loopback', platform: 'desktop', token: 'tok', capabilities },
        configurable: true,
        writable: true,
      });
      (await import('./host')).startHost();
      const tz = await import('./time-zone');
      tz.installTimeZone();
      await tz.timeZoneReady();
    };
    try {
      await launch([]);
      expect(fetch).not.toHaveBeenCalled();
      expect(published()).toEqual(CLEARED);
      await launch(['get_host_time_zone']);
      expect(fetch).toHaveBeenCalledOnce();
      expect(published()).toEqual(['Etc/GMT+6', 'Etc/GMT+6', list(SYSTEM)]);
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      delete window.__WORKFORT_HOST__;
      vi.unstubAllGlobals();
    }
  });
});
