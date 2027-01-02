// SPDX-License-Identifier: Apache-2.0
/**
 * The desktop app's window for agents' `sudo` requests: the list, Review, and
 * the note about them in the main window. The app's side of it is a stand-in.
 *
 * Set `SCREENSHOT_DIR` to also save the window in both themes.
 */
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness, installHostMock } from './harness';

const NOW = Date.UTC(2026, 11, 25, 9, 0, 0);
const EVENT = 'workfort://sudo-approvals';

interface Fake {
  id: string;
  argv: string[];
  command: string;
  [field: string]: unknown;
}

const request = (id: string, over: Partial<Fake> = {}): Fake => ({
  id,
  requester: 'agent-dev',
  host: 'workstation',
  command: 'systemctl restart nginx',
  argv: ['/usr/bin/systemctl', 'restart', 'nginx'],
  is_script: false,
  warnings: 0,
  created_at: NOW - 185_000,
  expires_at: null,
  answering: false,
  cwd: '/',
  executable: '/usr/bin/systemctl',
  script: null,
  details: null,
  warning_texts: [],
  ...over,
});

/** What the app does, as far as the page can tell. */
function installFakeApp({ requests, view, runs }: { requests: any[]; view: any; runs: any[] }): void {
  const w = window as any;
  const s = (w.__sudo = { connected: true, view, requests, runs, notices: [] as any[] });
  // What each run has printed so far, by its ID.
  w.__sudoOutput = Object.fromEntries(runs.map((r) => [r.id, r.output ?? {}]));
  const changed = () => w.__host.emit('workfort://sudo-approvals', { open: s.requests.length, notices: s.notices.length });
  w.__sudoAnswers = [];
  w.__sudoChanged = changed;
  Object.assign(w.__host.commands, {
    sudo_approval_state: () => structuredClone(s),
    sudo_approval_request: ({ id }: any) => structuredClone(s.requests.find((r) => r.id === id) ?? null),
    sudo_approval_show: ({ id }: any) => {
      s.view = id ? { kind: 'review', id, from_list: true } : { kind: 'list' };
      changed();
    },
    sudo_approval_answer: ({ id, approve }: any) => {
      w.__sudoAnswers.push([id, approve]);
      s.requests = s.requests.map((r) => (r.id === id ? { ...r, answering: true } : r));
      changed();
    },
    sudo_approval_output: ({ id, stream, offset }: any) => {
      const bytes = new TextEncoder().encode(w.__sudoOutput[id]?.[stream] ?? '');
      return { size: bytes.length, data: btoa(String.fromCharCode(...bytes.slice(offset, offset + 65_536))) };
    },
    sudo_approval_close: () => void (w.__sudoClosed = true),
    sudo_approval_dismiss_notice: ({ id }: any) => {
      s.notices = s.notices.filter((n) => n.id !== id);
      changed();
    },
  });
}

async function open(page: Page, requests: Fake[], view: unknown, scheme = 'dark', origin = '', runs: Fake[] = []): Promise<void> {
  await page.clock.install({ time: NOW });
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), scheme);
  await page.addInitScript(installHostMock);
  await page.addInitScript(installFakeApp, { requests, view, runs });
  await page.setViewportSize({ width: 680, height: 620 });
  await page.goto(`${origin}/sudo-approval.html`);
}

const review = (id: string, from_list = false) => ({ kind: 'review', id, from_list });
const approve = (page: Page) => page.locator('[data-approve]');
const answers = (page: Page) => page.evaluate(() => (window as any).__sudoAnswers);

test('Review shows all of a request, and typing never approves it', async ({ page }) => {
  await open(page, [request('a')], review('a'));
  await expect(page.locator('h1')).toHaveText('agent-dev wants to run a command as root');
  await expect(page.getByRole('region', { name: 'Command' })).toHaveText('/usr/bin/systemctl restart nginx');
  await expect(page.locator('[data-folder]')).toHaveText('/');
  await expect(page.locator('.sudo-meta').first()).toContainText('3 minutes ago');
  // No countdown for a request that waits as long as it takes.
  await expect(page.locator('[data-countdown]')).toHaveCount(0);

  // Not in the first moment, and nothing has the focus.
  await expect(approve(page)).toHaveJSProperty('disabled', true);
  await page.keyboard.type(' y\n');
  await page.clock.runFor(1_100);
  await expect(approve(page)).toHaveJSProperty('disabled', false);
  await page.keyboard.type(' y\n');
  expect(await answers(page)).toEqual([]);

  await approve(page).click();
  expect(await answers(page)).toEqual([['a', true]]);
  await expect(approve(page)).toHaveJSProperty('disabled', true);
  await expect(page.locator('[data-deny]')).toHaveJSProperty('disabled', true);
});

test('the list opens a request and comes back', async ({ page }) => {
  await open(page, [request('a'), request('b', { command: 'pacman -Syu', warnings: 2, is_script: true })], { kind: 'list' });
  await expect(page.locator('[data-request]')).toHaveCount(2);
  await expect(page.locator('[data-request=b]')).toContainText('2 warnings');
  await page.locator('[data-request=b]').click();
  await expect(page.locator('h1')).toContainText('as root');
  await page.getByRole('button', { name: 'All Requests' }).click();
  // Answered elsewhere.
  await page.evaluate(() => {
    const w = window as any;
    w.__sudo.requests = [w.__sudo.requests[0]];
    w.__sudoChanged();
  });
  await expect(page.locator('[data-request]')).toHaveCount(1);
});

test('a countdown runs only for a request that expires, and ends Approve', async ({ page }) => {
  await open(page, [request('a', { expires_at: NOW + 90_000 })], review('a'));
  await expect(page.locator('[data-countdown]')).toHaveText(/^Expires in 1:(30|29|28)$/);
  await page.clock.runFor(2_000);
  await expect(approve(page)).toHaveJSProperty('disabled', false);
  await page.clock.runFor(90_000);
  await expect(page.locator('[data-countdown]')).toHaveText('Expired');
  await expect(approve(page)).toHaveJSProperty('disabled', true);
});

test('what an agent wrote is plain text with its hidden characters shown', async ({ page }) => {
  const evil = '<img src=x onerror="window.__pwned=1"> **bold** \u202egnp.exe\u202c \u200b\u0007 שלום';
  await open(
    page,
    [
      request('a', {
        argv: ['/usr/bin/echo', `${evil}\nnext`],
        cwd: '/srv/\u200bx',
        script: `#!/bin/sh\n\techo ${evil}\r\n`,
        details: `| a | b |\n${evil}`,
        warning_texts: [`file ${evil}`],
      }),
    ],
    review('a'),
  );
  const command = page.getByRole('region', { name: 'Command' });
  await expect(command).toContainText('<img src=x');
  await expect(command).toContainText('⟨U+202E⟩gnp.exe⟨U+202C⟩ ⟨U+200B⟩⟨U+0007⟩ שלום⟨U+000A⟩');
  await expect(page.locator('[data-folder]')).toHaveText('/srv/⟨U+200B⟩x');
  const script = page.getByRole('region', { name: 'Script' });
  expect(await script.evaluate((el) => el.textContent)).toContain('#!/bin/sh\n\techo <img');
  await expect(script).toContainText('⟨U+000D⟩');
  await expect(page.locator('[data-details]')).toContainText('Produced on this computer');
  await expect(page.locator('.sudo-warnings li')).toContainText('⟨U+202E⟩');
  await expect(page.locator('.sudo-window img, .sudo-window b, .sudo-window strong, .sudo-window table')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__pwned)).toBeUndefined();
});

/** The clipboard as a stand-in: what was written to it, and whether it refuses. */
async function fakeClipboard(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as any;
    w.__copied = [];
    w.__refuseCopy = false;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          if (w.__refuseCopy) throw new DOMException('refused', 'NotAllowedError');
          // Held back until the test lets it go.
          if (w.__holdCopy) await new Promise((done) => (w.__releaseCopy = done));
          w.__copied.push(text);
        },
      },
    });
  });
}
const copyButton = (page: Page, what: string) => page.locator(`[data-copy=${what}]`);
const copied = (page: Page) => page.evaluate(() => (window as any).__copied);
const HIDDEN_SCRIPT = '#!/bin/bash\n\techo "\u202egnp\u200b\u200b שלום"\u0007 # <b>x</b>\r\n\n';

test('Copy takes the exact command and the script as it is stored, hidden characters included', async ({ page }) => {
  await fakeClipboard(page);
  await open(page, [request('a', { argv: ['/usr/bin/bash', '-c', "echo 'two  words'\n\u200b"], script: HIDDEN_SCRIPT, details: 'plan' })], review('a'));
  const command = "/usr/bin/bash -c 'echo '\\''two  words'\\''\n\u200b'";
  // The window shows them written out; the clipboard must not get that.
  await expect(page.getByRole('region', { name: 'Script' })).toContainText('⟨U+202E⟩gnp⟨U+200B⟩⟨U+200B⟩');
  await expect(page.locator('[data-copy]')).toHaveCount(2);
  const expected: string[] = [];
  for (const [what, text] of [['command', command], ['script', HIDDEN_SCRIPT]]) {
    const button = copyButton(page, what);
    await expect(button).toHaveText('Copy');
    await expect(page.getByRole('button', { name: `Copy ${what}`, exact: true })).toHaveCount(1);
    await button.click();
    await expect(button).toHaveText('Copied');
    await expect(page.getByRole('button', { name: 'Copied', exact: true })).toHaveCount(1);
    expected.push(text);
    expect(await copied(page)).toEqual(expected);
    await page.clock.runFor(2_100);
    await expect(button).toHaveText('Copy');
    await expect(button).toHaveAttribute('aria-label', `Copy ${what}`);
  }
  expect(await answers(page)).toEqual([]);
});

test('Copy says when it failed, and can be tried again', async ({ page }) => {
  await fakeClipboard(page);
  await open(page, [request('a', { script: HIDDEN_SCRIPT })], review('a'));
  for (const what of ['command', 'script']) {
    await page.evaluate(() => void ((window as any).__refuseCopy = true));
    await copyButton(page, what).click();
    await expect(copyButton(page, what)).toHaveText('Copy failed');
    await page.clock.runFor(2_100);
    await expect(copyButton(page, what)).toHaveText('Copy');
    await page.evaluate(() => void ((window as any).__refuseCopy = false));
    await copyButton(page, what).click();
    await expect(copyButton(page, what)).toHaveText('Copied');
  }
  expect(await copied(page)).toEqual(['/usr/bin/systemctl restart nginx', HIDDEN_SCRIPT]);
});

test('what Copy said does not carry over to another request', async ({ page }) => {
  const show = (id: string) =>
    page.evaluate((id) => {
      const w = window as any;
      w.__sudo.view = { kind: 'review', id, from_list: false };
      w.__sudoChanged();
    }, id);
  await fakeClipboard(page);
  // The same command and script: only the request differs.
  await open(page, ['a', 'b'].map((id) => request(id, { requester: `agent-${id}`, script: HIDDEN_SCRIPT })), review('a'));
  await copyButton(page, 'command').click();
  await expect(copyButton(page, 'command')).toHaveText('Copied');
  await page.evaluate(() => void ((window as any).__holdCopy = true));
  await copyButton(page, 'script').click();
  await show('b');
  await expect(page.locator('h1')).toContainText('agent-b');
  await expect(copyButton(page, 'command')).toHaveText('Copy');
  // The first request's copy ends only now.
  await page.evaluate(() => (window as any).__releaseCopy());
  await expect.poll(() => copied(page)).toHaveLength(2);
  await expect(copyButton(page, 'script')).toHaveText('Copy');
});

test('an empty text has no Copy button', async ({ page }) => {
  await open(page, [request('a', { argv: [], script: '' })], review('a'));
  await expect(page.locator('[data-script]')).toContainText('(empty)');
  await expect(page.locator('[data-copy]')).toHaveCount(0);
});

const SCRIPTS: Record<string, { script: string; executable: string }> = {
  bash: { executable: '/usr/bin/bash', script: '#!/bin/bash\nset -euo pipefail\n# Move the logs\nif [ -d /srv/logs ]; then\n  rsync -a "/var/log/nginx/" /srv/logs/\nfi\n' },
  fish: { executable: '/usr/bin/fish', script: '#!/usr/bin/fish\n# Move the logs\nif test -d /srv/logs\n  rsync -a "/var/log/nginx/" /srv/logs/\nend\n' },
  python: { executable: '/usr/bin/env', script: '#!/usr/bin/env python3\n# Move the logs\nimport shutil\nif True:\n    shutil.move("/var/log/nginx", "/srv/logs")\n' },
  heredocs: {
    executable: '/usr/bin/bash',
    script: `#!/bin/bash
set -euo pipefail

cat > /usr/local/bin/move-logs <<'PYEOF'
#!/usr/bin/env python3
# Move the logs
import shutil

def main() -> int:
    shutil.move("/var/log/nginx", "/srv/logs")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
PYEOF

cat > /etc/udev/rules.d/70-disk.rules <<'UDEVEOF'
# The new disk
SUBSYSTEM=="block", ENV{ID_FS_LABEL}=="logs", MODE="0660"
UDEVEOF

if udevadm control --reload; then echo "reloaded"; fi # done
`,
  },
};
const token = (page: Page, kind: string) => page.locator(`[data-script] .void-tok-${kind}`);
const commandToken = (page: Page, kind: string) => page.getByRole('region', { name: 'Command' }).locator(`.void-tok-${kind}`);

for (const [language, { script, executable }] of Object.entries(SCRIPTS)) {
  for (const scheme of ['dark', 'light']) {
    test(`a ${language} script has colours that can be read, from our own files (${scheme})`, async ({ page, baseURL }) => {
      const elsewhere: string[] = [];
      page.on('request', (r) => {
        if (!r.url().startsWith(baseURL!) && !/^(data|blob):/.test(r.url())) elsewhere.push(r.url());
      });
      await open(page, [request('a', { script, executable })], review('a'), scheme);
      await expect(token(page, 'comment').filter({ hasText: 'Move the logs' })).toHaveCount(1);
      await expect(token(page, 'keyword').filter({ hasText: 'if' }).first()).toBeVisible();
      await expect(token(page, 'string').filter({ hasText: '/var/log/nginx' }).first()).toBeVisible();
      const region = page.getByRole('region', { name: 'Script' });
      expect(await region.evaluate((el) => el.textContent)).toBe(script);
      const contrasts = await region.evaluate((el) => {
        const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
        const rgb = (color: string, under?: string) => {
          canvas.clearRect(0, 0, 1, 1);
          for (const c of under ? [under, color] : [color]) {
            canvas.fillStyle = c;
            canvas.fillRect(0, 0, 1, 1);
          }
          return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
        };
        const light = (c: number[]) => {
          const [r, g, b] = c.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const back = light(rgb(getComputedStyle(el).backgroundColor, getComputedStyle(document.body).backgroundColor));
        return [...el.querySelectorAll('[class^=void-tok-]')].map((t) => {
          const front = light(rgb(getComputedStyle(t).color));
          return { kind: t.className, ratio: (Math.max(front, back) + 0.05) / (Math.min(front, back) + 0.05) };
        });
      });
      expect(contrasts.length).toBeGreaterThan(3);
      expect(contrasts.filter((c) => c.ratio < 4.5)).toEqual([]);
      expect(elsewhere).toEqual([]);
    });
  }
}

test('a heredoc has the colours of its language, or of a string, between those of the shell', async ({ page }) => {
  const { script, executable } = SCRIPTS.heredocs;
  await open(page, [request('a', { script, executable })], review('a'));
  for (const [kind, text] of [
    ['comment', '# Move the logs'], ['keyword', 'import'], ['keyword', 'def'], ['type', 'int'], ['number', '0'], ['string', '"/var/log/nginx"'],
    ['string', '# The new disk'], ['string', 'SUBSYSTEM=="block", ENV{ID_FS_LABEL}=="logs", MODE="0660"'],
    ['function', 'cat'], ['keyword', 'then'], ['string', '"reloaded"'], ['comment', '# done'],
  ]) await expect(token(page, kind).filter({ hasText: text }).first(), text).toBeVisible();
  expect(await page.getByRole('region', { name: 'Script' }).evaluate((el) => el.textContent)).toBe(script);
});

test('a command has colours, which change nothing about what it shows', async ({ page }) => {
  const code = 'if true; then\n\techo "<img src=x onerror=window.__pwned=1> \u202egnp\u200b שלום" # note\r\nfi';
  await open(page, [request('a', { argv: ['/usr/bin/bash', '-c', code], executable: '/usr/bin/bash' })], review('a'));
  await expect(commandToken(page, 'string').first()).toBeVisible();
  const region = page.getByRole('region', { name: 'Command' });
  expect(await region.evaluate((el) => el.textContent)).toBe(
    "/usr/bin/bash -c 'if true; then⟨U+000A⟩\n⟨U+0009⟩echo \"<img src=x onerror=window.__pwned=1> ⟨U+202E⟩gnp⟨U+200B⟩ שלום\" # note⟨U+000D⟩⟨U+000A⟩\nfi'",
  );
  await expect(region.locator('mark')).toHaveText(['⟨U+000A⟩\n⟨U+0009⟩', '⟨U+202E⟩', '⟨U+200B⟩', '⟨U+000D⟩⟨U+000A⟩\n'], { useInnerText: false });
  await expect(page.locator('.sudo-window img, .sudo-window b')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__pwned)).toBeUndefined();
});

/** A policy as its host's source has it: a string literal, or several joined with `+`. */
function policyIn(file: string, name: string): string {
  const source = readFileSync(join(import.meta.dirname, '../../..', file), 'utf8');
  const literals = new RegExp(`const (?:val )?${name} = ((?:"[^"\\n]*"(?:\\s*\\+\\s*)?)+)`).exec(source)![1];
  return [...literals.matchAll(/"([^"]*)"/g)].map((m) => m[1]).join('');
}
const POLICIES = {
  desktop: policyIn('go/scope/internal/loopback/loopback.go', 'approvalCSP'),
  Android: policyIn('android/app/src/main/java/com/workfort/app/SudoApprovalActivity.kt', 'POLICY'),
};
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

/** The window as it ships, under a host's policy and with the desktop's rule for what a request is for (`loopback.go`). */
async function serveApproval(policy: string): Promise<{ origin: string; refused: string[]; workers: string[]; scripts: string[]; server: Server }> {
  const refused: string[] = [];
  const workers: string[] = [];
  const scripts: string[] = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url!, 'http://localhost').pathname;
    const dest = String(req.headers['sec-fetch-dest']);
    res.setHeader('Content-Security-Policy', policy);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const asset = /^\/assets\/[\w.-]+$/.test(path);
    if (!['document', 'script', 'style', 'image', 'font'].includes(dest) && !(dest === 'worker' && asset)) {
      refused.push(`${dest} ${path}`);
      return void res.writeHead(403).end();
    }
    if (!asset && path !== '/sudo-approval.html' && path !== '/remoteEntry.js') return void res.writeHead(404).end();
    if (dest === 'worker') workers.push(path);
    if (dest === 'script') scripts.push(path);
    res.setHeader('Content-Type', TYPES[extname(path)] ?? 'application/octet-stream');
    res.end(readFileSync(join(process.env.PRODUCTION_SHELL_DIR!, path)));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { origin: `http://localhost:${(server.address() as AddressInfo).port}`, refused, workers, scripts, server };
}

for (const [host, policy] of Object.entries(POLICIES)) {
  test(`scripts and commands have colours under the ${host} policy`, async ({ page }) => {
    for (const rule of ["default-src 'none'", "script-src 'self'", "worker-src 'self'"]) expect(policy.split('; ')).toContain(rule);
    const { origin, refused, workers, server } = await serveApproval(policy);
    try {
      const problems: string[] = [];
      page.on('console', (m) => {
        if (/Content.Security.Policy|sudo colours/i.test(m.text())) problems.push(m.text());
      });
      const body = 'if true; then\n  echo "text" # note\nfi\n';
      const requests = [
        request('shebang', { script: `#!/bin/bash\n${body}`, executable: '/opt/run', argv: ['/opt/run', 'two words'] }),
        request('executable', { script: body, executable: '/usr/bin/bash', argv: ['/usr/bin/bash', 'two words'] }),
        request('extension', { script: body, executable: '/srv/move-logs.sh', argv: ['/srv/move-logs.sh', 'two words'] }),
        request('wrapper', { script: body, executable: '/usr/bin/env', argv: ['/usr/bin/env', 'bash', 'two words'] }),
      ];
      await open(page, requests, review('shebang'), 'dark', origin);
      for (const { id, script } of requests) {
        await page.evaluate((id) => {
          const w = window as any;
          w.__sudo.view = { kind: 'review', id, from_list: false };
          w.__sudoChanged();
        }, id);
        await expect(page.getByRole('region', { name: 'Script' })).toHaveText(String(script), { useInnerText: false });
        await expect(token(page, 'keyword').filter({ hasText: 'if' }).first(), id).toBeVisible();
        await expect(token(page, 'comment').filter({ hasText: 'note' }), id).toHaveCount(1);
        await expect(commandToken(page, 'string').filter({ hasText: 'two words' }).first(), id).toBeVisible();
      }
      expect(workers.length).toBeGreaterThan(0);
      expect(refused).toEqual([]);
      expect(problems).toEqual([]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
}

test('a heredoc whose grammar the app is built without looks like a string', async ({ page }) => {
  const { origin, refused, scripts, server } = await serveApproval(POLICIES.desktop);
  try {
    const problems: string[] = [];
    page.on('console', (m) => {
      if (/sudo colours/i.test(m.text())) problems.push(m.text());
    });
    page.on('pageerror', (e) => problems.push(e.message));
    const files = { yaml: 'port: 80', toml: 'port = 80', html: '<b>80</b>', patch: '+port 80', php: '<?php echo 80;', md: '# Port 80', rules: 'ATTR{port}=="80"' };
    const python = `cat > /srv/a.py <<'EOF'\nimport sys # python\nEOF\n`;
    const script = `#!/bin/bash\n${Object.entries(files).map(([ending, body]) => `cat > /srv/a.${ending} <<'EOF'\n${body}\nEOF\n`).join('')}${python}if true; then echo "text"; fi # note\n`;
    await open(page, [request('a', { script, executable: '/usr/bin/bash' })], review('a'), 'dark', origin);
    for (const body of Object.values(files)) await expect(token(page, 'string').filter({ hasText: body }), body).toHaveText(body);
    await expect(token(page, 'keyword').filter({ hasText: 'import' })).toHaveCount(1);
    await expect(token(page, 'comment').filter({ hasText: '# python' })).toHaveCount(1);
    await expect(token(page, 'keyword').filter({ hasText: 'then' })).toHaveCount(1);
    await expect(token(page, 'comment').filter({ hasText: '# note' })).toHaveCount(1);
    expect(await page.getByRole('region', { name: 'Script' }).evaluate((el) => el.textContent)).toBe(script);
    // From the app's own files.
    for (const grammar of ['python', 'yaml', 'toml']) expect(scripts.some((path) => path.startsWith(`/assets/${grammar}.grammar-`)), grammar).toBe(true);
    expect(refused).toEqual([]);
    expect(problems).toEqual([]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('colours change nothing about what a hostile script shows', async ({ page }) => {
  const script = '#!/bin/bash\necho "<img src=x onerror=window.__pwned=1> \u202egnp\u200b\u200b שלום" # <b>שלום</b>\r\n';
  await open(page, [request('a', { script, executable: '/usr/bin/bash' })], review('a'));
  const region = page.getByRole('region', { name: 'Script' });
  await expect(token(page, 'string').first()).toBeVisible();
  expect(await region.evaluate((el) => el.textContent)).toBe(
    '#!/bin/bash\necho "<img src=x onerror=window.__pwned=1> ⟨U+202E⟩gnp⟨U+200B⟩⟨U+200B⟩ שלום" # <b>שלום</b>⟨U+000D⟩\n',
  );
  await expect(page.locator('.sudo-window img, .sudo-window b')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__pwned)).toBeUndefined();
});

test('right-to-left letters stay in the order in which they were written', async ({ page }) => {
  const line = 'echo "שלום" # שלום\n';
  const scripts = [request('a', { script: `#!/bin/bash\n${line}`, executable: '/usr/bin/bash' }), request('b', { script: `#!/usr/bin/awk\n${line}`, executable: '/usr/bin/awk' })];
  for (const [r, pieces] of [[scripts[0], 2], [scripts[1], 0]] as const) {
    await open(page, [r], review(r.id));
    await expect(page.locator('[data-script] [class^=void-tok-]').filter({ hasText: 'שלום' })).toHaveCount(pieces);
    const lefts = await page.getByRole('region', { name: 'Script' }).evaluate((el) => {
      const out: number[] = [];
      const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) {
        const text = walk.currentNode as Text;
        for (const { index } of text.data.matchAll(/[א-ת]/g)) {
          const range = document.createRange();
          range.setStart(text, index);
          range.setEnd(text, index + 1);
          out.push(range.getBoundingClientRect().left);
        }
      }
      return out;
    });
    expect(lefts).toHaveLength(8);
    expect(lefts).toEqual([...lefts].sort((a, b) => a - b));
  }
});

test('a script stays plain and can be answered when its language is unknown or the highlighter fails', async ({ page }) => {
  let refused = 0;
  let refuse = true;
  await page.route(/highlight-worker/, (r) => {
    if (!refuse) return r.continue();
    refused += 1;
    return r.abort();
  });
  const unknown = '#!/usr/bin/awk -f\nBEGIN { print "x" } # note\n';
  await open(page, [request('a', { script: SCRIPTS.bash.script }), request('b', { script: unknown, executable: '/usr/bin/awk', argv: ['/usr/bin/awk', 'two words'] })], review('a'));
  const region = page.getByRole('region', { name: 'Script' });
  for (const [id, script] of [['a', SCRIPTS.bash.script], ['b', unknown]]) {
    await page.evaluate((id) => {
      const w = window as any;
      w.__sudo.view = { kind: 'review', id, from_list: false };
      w.__sudoChanged();
    }, id);
    await expect.poll(() => region.evaluate((el) => el.textContent)).toBe(script);
    await page.clock.runFor(1_100);
    if (id === 'a') {
      // The script's worker and the command's.
      await expect.poll(() => refused).toBe(2);
      refuse = false;
    } else {
      await expect(commandToken(page, 'string').first()).toBeVisible();
    }
    await expect(page.locator(id === 'a' ? '[class^=void-tok-]' : '[data-script] [class^=void-tok-]')).toHaveCount(0);
    await approve(page).click();
  }
  expect(await answers(page)).toEqual([['a', true], ['b', true]]);
});

const MIB = 1024 * 1024;
const LARGEST: Record<string, string> = {
  'many lines': '#!/bin/sh\n' + 'echo "a line of a script"\n'.repeat(40_000),
  'one line': '#!/bin/sh\n' + 'x '.repeat(MIB / 2 - 10),
  'only hidden characters': '#!/bin/sh\n' + '\u0001'.repeat(MIB - 20),
  'hidden characters between others': '#!/bin/sh\n' + 'a\u0001'.repeat(MIB / 2 - 10),
  // About the most that gets colours.
  'coloured code': '#!/bin/bash\n' + 'echo "a line" # of a script\n'.repeat(3_500),
};
for (const [name, script] of Object.entries(LARGEST)) {
  test(`Review stays usable with a large script: ${name}`, async ({ page }) => {
    await open(page, [request('a', { script, details: script })], review('a'));
    await expect(page.getByRole('region', { name: 'Script' })).toContainText(script.split('\n')[0], { timeout: 20_000 });
    if (name === 'coloured code') await expect(token(page, 'comment')).toHaveCount(3_501, { timeout: 20_000 });
    const started = Date.now();
    await page.getByRole('region', { name: 'Script' }).evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      return new Promise((done) => requestAnimationFrame(() => done(el.scrollTop)));
    });
    await page.clock.runFor(1_100);
    await page.locator('[data-deny]').click();
    expect(await answers(page)).toEqual([['a', false]]);
    const took = Date.now() - started;
    test.info().annotations.push({ type: 'scroll to the end and answer', description: `${took} ms` });
    expect(took).toBeLessThan(10_000);
  });
}

test('an agent that could not be told is listed until dismissed', async ({ page }) => {
  await open(page, [], { kind: 'list' });
  await expect(page.locator('.sudo-empty')).toHaveText('No requests are waiting.');
  await page.evaluate(() => {
    const w = window as any;
    w.__sudo.notices = [{ id: 'abc', result: 'completed', why: 'Workflows refused it (error 422)' }];
    w.__sudoChanged();
  });
  await expect(page.locator('[data-notice=abc]')).toContainText('Its request has ended');
  await page.getByRole('button', { name: 'Dismiss' }).click();
  await expect(page.locator('[data-notice]')).toHaveCount(0);
});

test('the main window says how many are waiting and opens the list', async ({ page }) => {
  const h = new ShellHarness(page, 'desktop');
  await h.install();
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  const banner = page.locator('.shell-banners void-toast');
  await expect.poll(() => page.evaluate((e) => (window as any).__host.listening(e), EVENT)).toBe(true);
  await page.evaluate((e) => (window as any).__host.emit(e, { open: 2, notices: 0 }), EVENT);
  await expect(banner).toContainText('2 sudo requests are waiting');
  await banner.getByRole('button', { name: 'Show' }).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__host.calls.some((c: any) => c.cmd === 'sudo_approval_open')))
    .toBe(true);

  // Closed: fewer requests don't bring it back, one more does.
  await banner.getByRole('button', { name: 'Dismiss' }).click();
  await page.evaluate((e) => (window as any).__host.emit(e, { open: 1, notices: 0 }), EVENT);
  await expect(banner).toHaveCount(0);
  await page.evaluate((e) => (window as any).__host.emit(e, { open: 2, notices: 0 }), EVENT);
  await expect(banner).toHaveCount(1);
  await page.evaluate((e) => (window as any).__host.emit(e, { open: 0, notices: 0 }), EVENT);
  await expect(banner).toHaveCount(0);
});

const remote = (over: Partial<Fake> = {}): Fake =>
  request('flow:wi_1:abc', { host: 'server', remote: { machine_id: 'srv-1', flow_refusal: null }, ...over });
const DEVICE = {
  key_id: '0123456789abcdef'.repeat(4),
  algorithm: 'ecdsa-p256-sha256',
  public_key: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE'.padEnd(124, 'x'),
};

test('a request of another machine names it, and what Flow says is marked as such', async ({ page }) => {
  const why = '<b>unknown</b> key\u202e';
  await open(page, [remote({ details: 'plan', remote: { machine_id: 'srv-1', flow_refusal: why } })], review('flow:wi_1:abc'));
  await expect(page.locator('.sudo-meta').first()).toContainText('On server');
  await expect(page.locator('[data-machine]')).toContainText('srv-1');
  await expect(page.locator('[data-details]')).toContainText('Produced on server');
  const flow = page.locator('[data-flow-refusal]');
  await expect(flow).toContainText('<b>unknown</b> key⟨U+202E⟩');
  await expect(flow).toContainText('comes from Workflows. It is not part of the signed request');
  await expect(flow.locator('b')).toHaveCount(0);

  // The answer didn't get through.
  await page.evaluate(() => {
    const w = window as any;
    w.__sudo.requests[0].failed = 'Workflows can’t be reached.';
    w.__sudoChanged();
  });
  await expect(page.getByRole('alert')).toHaveText('Workflows can’t be reached.');
});

test('the list shows this device’s key and requests that can’t be shown', async ({ page }) => {
  await open(page, [remote()], { kind: 'list' });
  await page.evaluate((device) => {
    const w = window as any;
    w.__sudo.device = device;
    w.__sudo.broken = [{ id: 'wi_9', why: 'the attached request isn’t the one to be approved' }];
    w.__host.commands.sudo_approval_show_device = () => {
      w.__sudo.view = { kind: 'device' };
      w.__sudoChanged();
    };
    w.__sudoChanged();
  }, DEVICE);
  await expect(page.locator('[data-request]')).toContainText('on server');
  await expect(page.locator('[data-broken=wi_9]')).toContainText('isn’t the one');
  await page.locator('[data-show-device]').click();
  await expect(page.locator('[data-fingerprint] span')).toHaveCount(16);
  await expect(page.locator('[data-fingerprint]')).toHaveText(DEVICE.key_id);
  await expect(page.locator('[data-public-key]')).toHaveText(DEVICE.public_key);
  await expect(page.locator('.sudo-warnings')).toContainText('it could approve its own requests');
});

/** `SudoApprovalActivity.kt`, as far as the page can tell, with the policy it sends. */
async function openAndroid(page: Page, requests: Fake[], view: any, device: unknown = null, scheme = 'dark', width = 360): Promise<void> {
  await page.clock.install({ time: NOW });
  await page.setViewportSize({ width, height: 740 });
  await page.addInitScript(
    ({ requests, view, device }) => {
      const w = window as any;
      const s = (w.__sudo = { connected: true, view, requests, notices: [], broken: [], device });
      const changed = () => w.dispatchEvent(new Event('workfort:sudo-approvals'));
      w.__sudoAnswers = [];
      const commands: Record<string, (args: any) => unknown> = {
        sudo_approval_state: () => s,
        sudo_approval_request: ({ id }) => s.requests.find((r: any) => r.id === id) ?? null,
        sudo_approval_show: ({ id }) => {
          s.view = id ? { kind: 'review', id, from_list: true } : { kind: 'list' };
          setTimeout(changed);
        },
        sudo_approval_answer: ({ id, approve }) => void w.__sudoAnswers.push([id, approve]),
      };
      w.WorkFortSudo = {
        call: (command: string, args: string) =>
          JSON.stringify(commands[command] ? { ok: commands[command](JSON.parse(args)) ?? null } : { error: 'unknown command' }),
      };
    },
    { requests, view, device },
  );
  await page.goto(`/sudo-approval.html?theme=${scheme}`);
}

test('on Android the page works through its bridge, on a narrow screen', async ({ page }) => {
  const big = 'x'.repeat(300) + '\n' + 'resource "a" will be created\n'.repeat(36_000);
  await openAndroid(page, [remote({ details: big })], { kind: 'list' });
  await page.locator('[data-request]').click();
  await expect(page.locator('[data-details]')).toContainText('will be created');
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(wide).toBeLessThanOrEqual(0);
  const block = page.getByRole('region', { name: 'Preview produced on the machine' });
  expect(await block.evaluate((el) => { el.scrollTop = 1e9; return el.scrollTop; })).toBeGreaterThan(0);
  await page.clock.runFor(1_100);
  await expect(approve(page)).toBeInViewport();
  await approve(page).click();
  expect(await answers(page)).toEqual([['flow:wi_1:abc', true]]);
});

const approved = (id: string, over: Partial<Fake> = {}): Fake => ({
  id,
  requester: 'scope-lead',
  host: 'workstation',
  command: 'pacman -S --needed go',
  argv: [],
  is_script: false,
  state: 'running',
  approved_at: NOW - 73_000,
  started_at: NOW - 72_000,
  ended_at: null,
  exit_code: null,
  timed_out: false,
  reason: null,
  result_read: false,
  ...over,
});
const ended = (id: string, exit_code: number | null, ms: number, over: Partial<Fake> = {}) =>
  approved(id, { state: 'completed', exit_code, approved_at: NOW - ms, started_at: NOW - ms, ended_at: NOW, ...over });
/** Changes a run, or what it printed, as the app would. */
const go = (page: Page, id: string, over: object, output?: object) =>
  page.evaluate(({ id, over, output }) => {
    const w = window as any;
    if (output) w.__sudoOutput[id] = output;
    w.__sudo.runs = w.__sudo.runs.map((r: any) => (r.id === id ? { ...r, ...over } : r));
    w.__sudoChanged();
  }, { id, over, output });
const state = (page: Page) => page.locator('[data-run-state]');
const note = (page: Page) => page.locator('[data-note]');
const log = (page: Page) => page.locator('void-log-view-body');

test('after Approve the window shows how the command goes on', async ({ page }) => {
  await fakeClipboard(page);
  await open(page, [request('a')], review('a'));
  await expect(approve(page)).toBeVisible();
  await page.clock.runFor(1_100);
  // Each word that a screen reader gets.
  await page.evaluate(() => {
    const w = window as any;
    const region = document.querySelector('.sudo-announce')!;
    w.__said = [];
    new MutationObserver(() => w.__said.push(region.textContent)).observe(region, { childList: true, characterData: true, subtree: true });
  });
  await approve(page).click();
  await page.evaluate((run) => {
    const w = window as any;
    w.__sudo.runs = [run];
    w.__sudo.requests = [];
    w.__sudoChanged();
  }, approved('a', { approved_at: NOW, started_at: NOW + 1_000 }));
  await expect(page.locator('h1')).toHaveText('scope-lead runs a command as root');
  await expect(page.locator('.sudo-meta')).toContainText('You approved it at');
  await expect(state(page)).toContainText('Running');
  await expect(page.locator('[data-no-output]')).toHaveText('No output yet.');
  await expect(copyButton(page, 'output')).toHaveCount(0);
  await expect(note(page)).toHaveText('It keeps running when you close this window.');
  await expect(page.locator('[data-approve], [data-deny]')).toHaveCount(0);

  await go(page, 'a', {}, { stdout: 'resolving…\n\u202e<b>x</b>\n' });
  await page.clock.runFor(1_000);
  await expect(log(page)).toContainText('resolving…');
  await expect(log(page)).toContainText('⟨U+202E⟩<b>x</b>');
  await expect(page.locator('[data-no-output]')).toHaveCount(0);
  await page.clock.runFor(60_000);
  await expect(page.locator('.sudo-run-time')).toHaveText(/^1:0\d$/);

  await go(page, 'a', { state: 'completed', exit_code: 0, ended_at: NOW + 213_000 }, { stdout: 'resolving…\n\u202e<b>x</b>\nlast\n' });
  await page.clock.runFor(1_000);
  await expect(page.locator('h1')).toHaveText('scope-lead ran a command as root');
  await expect(state(page)).toHaveText(/Done\s*Took 3:32/);
  await expect(log(page)).toContainText('last');
  // Nothing is said of the agent until it has the result.
  await expect(note(page)).toHaveText('');
  await go(page, 'a', { result_read: true });
  await expect(note(page)).toHaveText('scope-lead got the result.');
  await copyButton(page, 'output').click();
  expect(await copied(page)).toEqual(['resolving…\n\u202e<b>x</b>\nlast\n']);
  expect(await page.evaluate(() => (window as any).__said)).toEqual(['Running', 'Done']);
  await page.locator('[data-close]').click();
  expect(await page.evaluate(() => (window as any).__sudoClosed)).toBe(true);
});

test('a command that failed says how, and never looks done', async ({ page }) => {
  const runs = [
    ended('failed', 1, 48_000),
    ended('late', null, 60_000, { timed_out: true, reason: 'it ran longer than its timeout_seconds and was stopped' }),
    approved('refused', { state: 'not_run', started_at: null, ended_at: NOW, reason: 'the program changed after the request was made' }),
    ended('unknown', null, 5_000, { reason: 'the service stopped while the command ran' }),
  ];
  await open(page, [], review('failed'), 'dark', '', runs);
  const show = async (id: string, text: RegExp, reason: string | null) => {
    await page.evaluate((id) => {
      const w = window as any;
      w.__sudo.view = { kind: 'review', id, from_list: true };
      w.__sudoChanged();
    }, id);
    await expect(state(page)).toHaveText(text);
    await expect(page.locator('[data-reason]')).toHaveCount(reason ? 1 : 0);
    if (reason) await expect(page.locator('[data-reason]')).toHaveText(reason);
    await expect(page.locator('[data-no-output]')).toHaveText('No output.');
  };
  await show('failed', /^Failed, the command ended with error 1\s*After 0:48$/, null);
  // One sign, the window's: Voidable's own would be a second one.
  await expect(state(page).locator('svg')).toHaveCount(1);
  expect(await state(page).evaluate((el) => getComputedStyle(el, '::before').content)).toBe('none');
  await show('late', /^Failed, stopped at the time limit\s*After 1:00$/, null);
  await show('refused', /^Failed, the command did not start$/, 'the program changed after the request was made');
  await show('unknown', /^Ended, result unknown\s*After 0:05$/, 'the service stopped while the command ran');
  // Grey: neither good nor bad.
  await expect(state(page)).toHaveAttribute('color', 'default');
  await expect(page.locator('.sudo-run-state')).toHaveAttribute('data-tone', 'neutral');
});

test('the list has new requests first, then what was approved today', async ({ page }) => {
  const day = 86_400_000;
  const runs = [
    approved('slow', { approved_at: NOW - 2 * day, started_at: NOW - 72_000 }),
    approved('a'),
    ...Array.from({ length: 12 }, (_, i) => ended(`done${i}`, i % 2, 60_000)),
    ended('yesterday', 0, 2 * day),
  ];
  await open(page, [request('new', { created_at: NOW - 2_000 })], { kind: 'list' }, 'dark', '', runs);
  await expect(page.locator('.sudo-header')).toContainText('New requests first, then what you approved today.');
  const rows = page.locator('.sudo-list button');
  await expect(rows).toHaveCount(15);
  await expect(rows.first()).toContainText('agent-dev, asked just now');
  await expect(page.locator('[data-run=a]')).toContainText(/scope-lead, approved at .*Running 1:1\d/);
  await expect(page.locator('[data-run=done0]')).toContainText('Done');
  await expect(page.locator('[data-run=done1]')).toContainText('Failed');
  await expect(page.locator('[data-run=yesterday]')).toHaveCount(0);
  expect(await page.locator('.sudo-body').evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  // The focus stays while the state changes.
  await page.locator('[data-run=a]').focus();
  await go(page, 'a', { state: 'completed', exit_code: 0, ended_at: NOW });
  await expect(page.locator('[data-run=a]')).toContainText('Done');
  await expect(page.locator('[data-run=a]')).toBeFocused();
  await page.locator('[data-run=a]').click();
  await expect(state(page)).toContainText('Done');
  await page.getByRole('button', { name: 'All Requests' }).click();
  await expect(rows).toHaveCount(15);
});

test('the output follows its end until the user scrolls up', async ({ page }) => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}\n`).join('');
  await open(page, [], review('a'), 'dark', '', [approved('a')]);
  await go(page, 'a', {}, { stdout: lines(200) });
  await page.clock.runFor(1_000);
  await expect(log(page)).toContainText('line 199');
  await go(page, 'a', {}, { stdout: lines(300) });
  await page.clock.runFor(1_000);
  await expect(log(page)).toContainText('line 299');
  await log(page).hover();
  await page.mouse.wheel(0, -2_000);
  await expect(page.locator('void-log-view')).not.toHaveAttribute('follow');
  await go(page, 'a', {}, { stdout: lines(400) });
  await page.clock.runFor(1_000);
  await expect(log(page)).not.toContainText('line 399');
});

test('a long output fills the window before it scrolls, a short one is as high as its lines', async ({ page }) => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}\n`).join('');
  await open(page, [], review('a'), 'dark', '', [approved('a')]);
  const measure = () => page.evaluate(() => {
    const body = document.querySelector('.sudo-body')!;
    const view = document.querySelector('void-log-view')!.getBoundingClientRect();
    const inner = document.querySelector('void-log-view-body')!;
    return {
      height: view.height,
      free: body.getBoundingClientRect().bottom - parseFloat(getComputedStyle(body).paddingBottom) - view.bottom,
      logScrolls: inner.scrollHeight > inner.clientHeight,
      windowScrolls: body.scrollHeight > body.clientHeight,
    };
  });
  const print = async (n: number) => {
    await go(page, 'a', {}, { stdout: lines(n) });
    await page.clock.runFor(1_000);
    await expect(log(page)).toContainText(`line ${n - 1}`);
  };
  await print(3);
  const short = await measure();
  expect(short.free).toBeGreaterThan(50);
  expect(short).toMatchObject({ logScrolls: false, windowScrolls: false });
  await print(300);
  const long = await measure();
  expect(Math.abs(long.free)).toBeLessThan(1);
  expect(long).toMatchObject({ logScrolls: true, windowScrolls: false });
  // A higher window shows more of it, a very low one scrolls as a whole.
  await page.setViewportSize({ width: 680, height: 900 });
  const high = await measure();
  expect(high.height - long.height).toBeCloseTo(280, 0);
  expect(Math.abs(high.free)).toBeLessThan(1);
  await page.setViewportSize({ width: 680, height: 300 });
  const low = await measure();
  expect(low.height).toBeGreaterThan(80);
  expect(low.windowScrolls).toBe(true);
});

test('the spinner stands still for those who want no motion', async ({ page }) => {
  await open(page, [], review('a'), 'dark', '', [approved('a')]);
  await expect(page.locator('.sudo-window void-spinner')).toHaveCount(1);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(page.locator('.sudo-window void-spinner')).toHaveCount(0);
  await expect(page.locator('.sudo-window [data-still]')).toBeVisible();
});

const dir = process.env.SCREENSHOT_DIR;
if (dir) {
  const progress: Record<string, { view: unknown; runs: Fake[]; requests?: Fake[]; output?: object }> = {
    running: { view: review('a'), runs: [approved('a')],
      output: { stdout: 'resolving dependencies...\nPackages (1)  go-2:1.27.5-1\nTotal Download Size:  41.20 MiB\ngo-2:1.27.5-1-x86_64   18.6 MiB   34%' } },
    'running-long': { view: review('a'), runs: [approved('a')],
      output: { stdout: `resolving dependencies...\n${Array.from({ length: 40 }, (_, i) => `(${i + 1}/60) installing package-${i + 1}...\n`).join('')}` } },
    unknown: { view: review('a'), runs: [ended('a', null, 5_000, { reason: 'the service stopped while the command ran' })],
      output: { stdout: 'resolving dependencies...\n' } },
    done: { view: review('a'), runs: [ended('a', 0, 212_000, { result_read: true })],
      output: { stdout: 'checking package integrity...\nloading package files...\nupgrading go...\nRunning post-transaction hooks...\n' } },
    failed: { view: review('a'), runs: [ended('a', 1, 48_000, { result_read: true })],
      output: { stdout: 'resolving dependencies...\n', stderr: 'error: failed retrieving file\n  go-2:1.27.5-1-x86_64.pkg.tar.zst\nerror: failed to commit transaction\n' } },
    list: { view: { kind: 'list' }, requests: [request('n', { requester: 'hive-lead', created_at: NOW - 2_000 })], runs: [
      approved('a'),
      ended('b', 0, 1_260_000, { requester: 'flow-lead', command: 'pacman -S --needed postgresql' }),
      ended('c', 1, 2_580_000, { requester: 'infrastructure', command: 'systemctl start backup' }),
    ] },
  };
  for (const [name, { view, runs, requests, output }] of Object.entries(progress)) {
    for (const scheme of ['dark', 'light']) {
      test(`screenshot progress ${name} ${scheme}`, async ({ page }) => {
        await open(page, requests ?? [], view, scheme, '', runs.map((r) => (r.id === 'a' ? { ...r, output } : r)));
        await expect(page.locator('h1')).toBeVisible();
        if (output) {
          await page.clock.runFor(600);
          await expect(log(page)).toContainText('...');
        }
        await page.screenshot({ path: `${dir}/progress-${name}-${scheme}.png` });
      });
    }
  }
  const script = `#!/bin/bash\nset -euo pipefail\n\n# Move the logs to the new disk\nsystemctl stop nginx\nrsync -a /var/log/nginx/ /srv/logs/nginx/\nrm -rf /var/log/nginx\nln -s /srv/logs/nginx /var/log/nginx\nsystemctl start nginx\n`;
  const long = `for f in /etc/nginx/sites-enabled/*; do\n  echo "$f"; grep -Hn "listen" "$f" | sed -e "s/:80/:8080/" >> /srv/reports/listening-ports-before-the-change.txt\ndone`;
  const shots: Record<string, [Fake[], unknown]> = {
    command: [[request('a')], review('a')],
    long: [[request('a', {
      argv: ['/usr/bin/bash', '-c', long], executable: '/usr/bin/bash', warnings: 1,
      warning_texts: ['bash is a shell or interpreter: it can run anything'],
    })], review('a')],
    script: [[request('a', {
      argv: ['/usr/bin/bash', '/var/lib/workfort-sudo-approver/requests/5c1d/script', '--verbose'],
      executable: '/usr/bin/bash', cwd: '/home/agent-dev/site', script, is_script: true, expires_at: NOW + 245_000, warnings: 2,
      warning_texts: [
        'The folder "/home/agent-dev/site" can be changed by others until the command runs, and programs may read settings from it',
        'The script contains control or invisible characters',
      ],
    })], review('a')],
    ...Object.fromEntries(Object.entries(SCRIPTS).map(([language, { script, executable }]) => [
      `script-${language}`,
      [[request('a', { argv: [executable, '/var/lib/workfort-sudo-approver/requests/5c1d/script'], executable, script, is_script: true })], review('a')],
    ])),
    list: [[
      request('a', { created_at: NOW - 7_400_000 }),
      request('b', { command: '/usr/bin/bash /var/lib/workfort-sudo-approver/requests/5c1d/script --verbose', is_script: true, warnings: 2, expires_at: NOW + 245_000 }),
      request('c', { command: 'pacman -S --needed postgresql', created_at: NOW - 4_000 }),
    ], { kind: 'list' }],
  };
  for (const [name, [requests, view]] of Object.entries(shots)) {
    for (const scheme of ['dark', 'light']) {
      test(`screenshot ${name} ${scheme}`, async ({ page }) => {
        if (name === 'script') requests[0].script = script.replace('ln -s /srv/logs/', 'ln -s /srv/logs/\u200b');
        await open(page, requests, view, scheme);
        // All of both heredocs.
        if (name === 'script-heredocs') await page.setViewportSize({ width: 680, height: 780 });
        await expect(page.locator('h1')).toBeVisible();
        await page.clock.runFor(1_100);
        if (name.startsWith('script')) await expect(token(page, 'comment').first()).toBeVisible();
        if ((view as any).kind === 'review') await expect(page.getByRole('region', { name: 'Command' }).locator('[class^=void-tok-]').first()).toBeVisible();
        if ((view as any).kind === 'review') await expect(approve(page)).toHaveJSProperty('disabled', false);
        await page.screenshot({ path: `${dir}/sudo-${name}-${scheme}.png` });
      });
    }
  }
  const plan = 'Terraform will perform the following actions:\n\n  # aws_instance.web will be updated in-place\n  ~ instance_type = "t3.small" -> "t3.large"\n\n' +
    'Plan: 0 to add, 1 to change, 0 to destroy.\n'.repeat(60);
  const asked = remote({ details: plan, warnings: 1, warning_texts: ['bash is a shell or interpreter: it can run anything'],
    remote: { machine_id: 'srv-1', flow_refusal: 'The key isn’t on the list of devices.' } });
  // One that came back, a new one, and one that can't be shown.
  const listed = [asked, remote({ id: 'flow:wi_2:d', command: 'pacman -Syu', created_at: NOW - 4_000 })];
  const broken = [{ id: 'wi_9', why: 'the attached request isn’t the one to be approved' }];
  const software = { ...DEVICE, hardware: false };
  const views: Record<string, { requests: Fake[]; view: unknown; device: object; broken: object[] }> = {
    review: { requests: [asked], view: review(asked.id, true), device: DEVICE, broken: [] },
    script: { requests: [remote({ argv: ['/usr/bin/bash', '/var/lib/workfort-sudo-approver/requests/5c1d/script'], executable: '/usr/bin/bash', script, is_script: true })], view: review(asked.id, true), device: DEVICE, broken: [] },
    list: { requests: listed, view: { kind: 'list' }, device: DEVICE, broken },
    device: { requests: [], view: { kind: 'device' }, device: DEVICE, broken: [] },
    'device-software-key': { requests: [], view: { kind: 'device' }, device: software, broken: [] },
  };
  for (const [name, { requests, view, device, broken }] of Object.entries(views)) {
    for (const scheme of ['dark', 'light']) {
      const save = async (page: Page, where: string) => {
        await page.evaluate(({ device, broken }) => {
          const w = window as any;
          Object.assign(w.__sudo, { device, broken });
          if (w.__sudoChanged) w.__sudoChanged();
          else w.dispatchEvent(new Event('workfort:sudo-approvals'));
        }, { device, broken });
        await expect(page.locator('h1')).toBeVisible();
        await expect(page.locator('[data-broken]')).toHaveCount(broken.length);
        await expect(page.locator('[data-fingerprint]')).toHaveCount(name.startsWith('device') ? 1 : 0);
        if (name === 'script') await expect(token(page, 'comment').first()).toBeVisible();
        await page.clock.runFor(1_100);
        await page.screenshot({ path: `${dir}/sudo-${where}-${name}-${scheme}.png` });
      };
      test(`screenshot phone ${name} ${scheme}`, async ({ page }) => {
        await openAndroid(page, requests, view, device, scheme, 390);
        await save(page, 'phone');
      });
      // Only a phone can have its key in software.
      if (name === 'device-software-key') continue;
      test(`screenshot remote ${name} ${scheme}`, async ({ page }) => {
        await open(page, requests, view, scheme);
        await save(page, 'remote');
      });
    }
  }
  for (const scheme of ['dark', 'light']) {
    test(`screenshot settings ${scheme}`, async ({ page }) => {
      await page.addInitScript((t) => localStorage.setItem('wf-theme', t), scheme);
      const h = new ShellHarness(page, 'desktop');
      await h.install();
      await page.addInitScript(() => {
        const w = window as any;
        w.__host.commands.sudo_approval_can_sign = () => true;
      });
      await page.goto(CHAT_PATH);
      await h.waitForShell();
      await page.getByRole('button', { name: 'Menu' }).click();
      await page.getByText('Settings…').click();
      const entry = page.locator('[data-sudo-device-settings]');
      await expect(entry).toBeVisible();
      await entry.scrollIntoViewIfNeeded();
      // Let the dialog's opening animation finish.
      await page.waitForTimeout(800);
      await page.screenshot({ path: `${dir}/sudo-settings-${scheme}.png` });
    });
  }
}
