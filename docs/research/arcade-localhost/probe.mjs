// Usage: node probe.mjs chrome firefox edge safari safari-opened
// Exits 0 when every browser was measured, also when a browser fails a check.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import dns from 'node:dns/promises';
import { appendFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { ProbeServer } from './server.mjs';
import { OpenedSafari, WebDriverBrowser, sleep } from './browsers.mjs';

const CHECKS = ['resolves', 'secureContext', 'hostCookie', 'indexedDb', 'isolation', 'refusal'];
const newLabel = () => `g${randomBytes(12).toString('hex')}`;
const system = process.env.PROBE_SYSTEM ?? `${os.platform()} ${os.release()}`;

// One raw HTTP request, so the Host value is exactly what we say.
const raw = (address, port, hostLines) => new Promise((resolve) => {
  const s = net.connect({ host: address, port });
  let data = '';
  s.setTimeout(5000, () => { s.destroy(); resolve('timeout'); });
  s.on('connect', () => s.write(`GET / HTTP/1.1\r\n${hostLines.map((h) => `Host: ${h}\r\n`).join('')}Connection: close\r\n\r\n`));
  s.on('data', (d) => { data += d; });
  s.on('error', (e) => resolve(e.code));
  s.on('close', () => resolve(data.split(' ')[1] ?? 'closed'));
});

async function checkServer(server, port, label) {
  const good = `${label}.localhost:${port}`;
  const cases = {
    'right name': [[good], '200'],
    'unknown name': [[`${newLabel()}.localhost:${port}`], '421'],
    'wrong port': [[`${label}.localhost:${port + 1}`], '421'],
    'no port': [[`${label}.localhost`], '421'],
    'bare localhost': [[`localhost:${port}`], '421'],
    '127.0.0.1': [[`127.0.0.1:${port}`], '421'],
    '[::1]': [[`[::1]:${port}`], '421'],
    'suffix trick': [[`${label}.localhost.example.com:${port}`], '421'],
    'two Host lines': [[good, good], '4xx'],
    'no Host line': [[], '4xx'],
  };
  const out = {};
  for (const [name, [hosts, want]] of Object.entries(cases)) {
    for (const address of ['127.0.0.1', '::1']) {
      const got = await raw(address, port, hosts);
      out[`${name} via ${address}`] = { got, ok: want === '4xx' ? /^4\d\d$/.test(got) : got === want };
    }
  }
  // Control: a listener on all interfaces must answer on the same address,
  // otherwise "refused" would prove nothing.
  const control = net.createServer((c) => c.end()).listen(0, '0.0.0.0');
  await new Promise((r) => control.once('listening', r));
  const lan = Object.values(os.networkInterfaces()).flat().filter((i) => !i.internal && i.family === 'IPv4');
  if (!lan.length) out['LAN address'] = { got: 'no LAN interface', ok: false };
  for (const [n, i] of lan.entries()) {
    const got = await raw(i.address, port, [good]);
    const reach = await raw(i.address, control.address().port, [good]);
    out[`LAN address ${n + 1}`] = { got: `${got}; control: ${reach}`, ok: got === 'ECONNREFUSED' && reach === 'closed' };
  }
  control.close();
  return out;
}

async function measure(browser, server, ports, hostsEntry = false) {
  const run = randomBytes(4).toString('hex');
  const [a, b] = [newLabel(), newLabel()];
  if (hostsEntry) {
    const lines = [a, b].flatMap((l) => [`127.0.0.1 ${l}.localhost`, `::1 ${l}.localhost`]);
    execFileSync('sudo', ['tee', '-a', '/etc/hosts'], { input: `${lines.join('\n')}\n`, stdio: ['pipe', 'ignore', 'inherit'] });
    browser.name += ' + hosts entry (diagnostic)';
  }
  const auth = (label, port = ports.dual) => `${label}.localhost:${port}`;
  for (const p of [ports.dual, ports.v4, ports.v6]) server.allowed.add(auth(a, p)).add(auth(b, p));
  const verdict = Object.fromEntries(CHECKS.map((c) => [c, 'not tested']));
  const detail = {};
  const result = { system, browser: browser.name, verdict, detail };

  // Opens a page and waits for its own report; otherwise returns the exact failure.
  const visit = async (authority, phase, stage = 'first', extra = '') => {
    const mark = server.reports.length;
    let failure;
    try { await browser.open(`http://${authority}/?run=${run}&phase=${phase}${extra}`); } catch (e) { failure = e.message; }
    for (let i = 0; i < (failure ? 8 : phase === 'write' ? 80 : 40); i++) {
      const hit = server.reports.slice(mark).find((r) => r.run === run && r.phase === phase && r.stage === stage && r.host === authority);
      if (hit) return hit;
      await sleep(250);
    }
    const seen = await browser.describe().catch((e) => `describe failed: ${e.message}`);
    return { failure: failure ?? 'the page never reported', seen };
  };
  // Opens an address the server must refuse; the server's log is the evidence.
  const refused = async (authority) => {
    const path = `/refuse-${randomBytes(4).toString('hex')}`;
    let failure;
    try { await browser.open(`http://${authority}${path}`); } catch (e) { failure = e.message; }
    let hits = [];
    for (let i = 0; i < 20 && !hits.length; i++) {
      hits = server.requests.filter((r) => r.url === path);
      if (!hits.length) await sleep(250);
    }
    return hits.length ? { statuses: hits.map((h) => h.status) } : { statuses: [], failure: failure ?? 'no request arrived' };
  };

  try {
    await browser.start();
    result.version = browser.version;

    // 5 needs both names; 4 needs the reload; one page visit covers 1 to 3.
    const reload = await visit(auth(a), 'write', 'reload');
    const first = server.reports.find((r) => r.run === run && r.phase === 'write' && r.stage === 'first') ?? reload;
    detail.first = first;
    detail.reload = reload;
    const v4 = await visit(auth(a, ports.v4), 'read');
    const v6 = await visit(auth(a, ports.v6), 'read');
    detail.resolves = {
      bothListening: first.failure ?? `connected from ${first.from}`,
      onlyIPv4Listening: v4.failure ? v4 : `ok, connect ${v4.connectMs} ms`,
      onlyIPv6Listening: v6.failure ? v6 : `ok, connect ${v6.connectMs} ms`,
    };
    verdict.resolves = !first.failure && !v4.failure ? 'pass' : 'FAIL';

    if (!first.failure) {
      verdict.secureContext = first.isSecureContext && first.hasSubtleCrypto ? 'pass' : 'FAIL';
      const mineA = `__Host-game=${a}-${run}`;
      const hidden = !first.documentCookie.includes('__Host-');
      verdict.hostCookie = first.cookieHeader.includes(mineA) && hidden ? 'pass' : 'FAIL';

      const other = await visit(auth(b), 'peer', 'first', `&peer=${auth(a)}`);
      detail.peer = other;
      detail.peerRequestCookieAtA = server.requests.filter((r) => r.url === `/cookies?run=${run}&from=peer`).map((r) => r.cookie);
      if (!other.failure) {
        const leaks = [];
        if (other.idbBefore !== null) leaks.push('IndexedDB');
        if (other.localStorageBefore !== null) leaks.push('localStorage');
        if (`${other.cookieHeader} ${other.documentCookie}`.includes(a)) {
          leaks.push(/(__Host-game|secure|plain)=/.test(`${other.cookieHeader} ${other.documentCookie}`) ? 'cookies' : 'Domain=localhost cookie only');
        }
        if (detail.peerRequestCookieAtA.some((c) => c.includes(a))) detail.note = 'a request from the second name carried the first name\'s cookie';
        if (!other.peerFetch.startsWith('error:')) leaks.push('cross-origin response');
        detail.leaks = leaks;
        verdict.isolation = leaks.length ? `FAIL (${leaks.join(', ')})` : 'pass';
      }
    }

    const wrong = {
      unknownName: await refused(auth(newLabel())),
      wrongPort: await refused(auth(a, ports.other)),
      ipv4: await refused(`127.0.0.1:${ports.dual}`),
      ipv6: await refused(`[::1]:${ports.dual}`),
      bareLocalhost: await refused(`localhost:${ports.dual}`),
    };
    detail.refusal = wrong;
    // A browser that cannot even connect to a wrong name got nothing either,
    // but that is not the server refusing it.
    const answers = Object.values(wrong);
    if (answers.some((w) => w.statuses.some((s) => s !== 421))) verdict.refusal = 'FAIL';
    else verdict.refusal = answers.every((w) => w.statuses.length) ? 'pass' : 'some never reached the server';

    if (!first.failure) {
      const want = `${auth(a)}|${run}`;
      const afterReload = reload.idbBefore === want;
      if (browser.keepsProfile) {
        await browser.quit();
        await browser.start();
        let restart = await visit(auth(a), 'read');
        if (restart.failure) {
          // Seen once: Edge hung on its own new-tab page before opening ours.
          detail.restartFirstTry = restart;
          restart = await visit(auth(a), 'read');
        }
        detail.restart = restart;
        if (!afterReload) verdict.indexedDb = 'FAIL';
        else if (restart.failure) verdict.indexedDb = 'reload only, restart not measured';
        else verdict.indexedDb = restart.idbBefore === want ? 'pass' : 'FAIL';
      } else {
        verdict.indexedDb = afterReload ? 'reload only' : 'FAIL';
        detail.restart = 'safaridriver sessions are private and thrown away, so a restart says nothing';
      }
    }
  } catch (e) {
    result.error = e.message;
  }
  await browser.quit().catch((e) => { detail.quit = e.message; });
  return result;
}

const server = new ProbeServer();
const ports = { dual: await server.listenDual(), v4: await server.listen('127.0.0.1', 0), v6: await server.listen('::1', 0), other: await server.listenDual() };
const label = newLabel();
server.allowed.add(`${label}.localhost:${ports.dual}`);
const osLookup = await dns.lookup(`${label}.localhost`, { all: true, verbatim: true }).then(JSON.stringify, (e) => e.code);
const serverChecks = await checkServer(server, ports.dual, label);
const serverOk = Object.values(serverChecks).every((c) => c.ok);

const create = (name) => (name === 'safari-opened' ? new OpenedSafari() : new WebDriverBrowser(name));
const runOne = async (name) => {
  const found = [await measure(create(name), server, ports)];
  // Diagnostic only, never a verdict: on a throwaway CI machine, would the
  // other checks pass if the name resolved?
  if (process.env.PROBE_HOSTS_DIAGNOSTIC === '1' && found[0].verdict.resolves === 'FAIL') {
    found.push(await measure(create(name), server, ports, true));
  }
  return found;
};
// Browsers run side by side, except that the two Safari modes share one app.
const names = process.argv.slice(2);
const safaris = (async () => {
  const found = [];
  for (const name of names.filter((n) => n.startsWith('safari'))) found.push(...await runOne(name));
  return found;
})();
const results = (await Promise.all([...names.filter((n) => !n.startsWith('safari')).map(runOne), safaris])).flat();
server.close();

for (const r of results) {
  if (!serverOk) r.verdict.refusal = 'FAIL';
}
console.log(JSON.stringify({ system, osLookup, serverChecks, results }, null, 1));
const table = [
  `Operating system lookup of a random name: \`${osLookup}\`. Raw server checks: ${serverOk ? 'pass' : 'FAIL'}.`, '',
  `| System | Browser | Version | ${CHECKS.join(' | ')} |`,
  `|${'---|'.repeat(CHECKS.length + 3)}`,
  ...results.map((r) => `| ${system} | ${r.browser} | ${r.version ?? '-'} | ${CHECKS.map((c) => r.verdict[c]).join(' | ')} |${r.error ? ` error: ${r.error}` : ''}`),
].join('\n');
console.log(table);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`);
process.exit(results.every((r) => !r.error) ? 0 : 1);
