// Minimal W3C WebDriver client, plus Safari opened the way a person opens it.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const win = process.platform === 'win32';
const mac = process.platform === 'darwin';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const freePort = () => new Promise((resolve, reject) => {
  const s = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

// GitHub's runner images name the folders of the preinstalled drivers.
const driverPath = (env, name) => {
  const file = win ? `${name}.exe` : name;
  const dir = process.env[env];
  return dir && existsSync(join(dir, file)) ? join(dir, file) : file;
};

const edgeBinary = win ? undefined : mac ? undefined : '/usr/bin/microsoft-edge';
const headless = process.env.PROBE_HEADLESS === '1';

const chromium = (browserName, optionsKey, binary) => (profile) => ({
  browserName,
  [optionsKey]: {
    ...(binary && { binary }),
    args: [`--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
      ...(headless ? ['--headless=new'] : []),
      ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
  },
});

const kinds = {
  chrome: {
    driver: () => driverPath('CHROMEWEBDRIVER', 'chromedriver'),
    caps: chromium('chrome', 'goog:chromeOptions', process.env.PROBE_CHROME),
  },
  edge: {
    driver: () => driverPath('EDGEWEBDRIVER', 'msedgedriver'),
    caps: chromium('MicrosoftEdge', 'ms:edgeOptions', edgeBinary),
  },
  firefox: {
    driver: () => driverPath('GECKOWEBDRIVER', 'geckodriver'),
    caps: (profile) => ({
      browserName: 'firefox',
      'moz:firefoxOptions': { args: ['-profile', profile, ...(headless ? ['-headless'] : [])] },
    }),
  },
  safari: { driver: () => '/usr/bin/safaridriver', caps: () => ({ browserName: 'safari' }) },
};

export class WebDriverBrowser {
  constructor(name) {
    this.name = name;
    this.kind = kinds[name];
    this.profile = mkdtempSync(join(tmpdir(), `probe-${name}-`));
    // safaridriver always uses a throwaway private session.
    this.keepsProfile = name !== 'safari';
  }

  async #call(method, path, body, timeout = 60_000) {
    const res = await fetch(`http://127.0.0.1:${this.port}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeout),
    });
    const { value } = await res.json();
    if (!res.ok) throw new Error(`${value.error}: ${value.message}`.split('\n')[0]);
    return value;
  }

  async start() {
    this.port = await freePort();
    const flag = this.name === 'safari' || this.name === 'firefox' ? ['--port', String(this.port)] : [`--port=${this.port}`];
    this.proc = spawn(this.kind.driver(), flag, { stdio: 'ignore' });
    let spawnError;
    this.proc.on('error', (e) => { spawnError = e; });
    for (let i = 0; ; i++) {
      await sleep(250);
      if (spawnError) throw spawnError;
      try { await this.#call('GET', '/status'); break; } catch (e) { if (i > 80) throw e; }
    }
    const { sessionId, capabilities } = await this.#call('POST', '/session', {
      capabilities: { alwaysMatch: this.kind.caps(this.profile) },
    }, 180_000); // the first start on a fresh macOS runner can take minutes
    this.session = `/session/${sessionId}`;
    this.version = capabilities.browserVersion;
    await this.#call('POST', `${this.session}/timeouts`, { pageLoad: 30_000 });
  }

  open(url) { return this.#call('POST', `${this.session}/url`, { url }); }

  async describe() {
    const script = 'return [location.href, document.title, document.body && document.body.innerText.slice(0, 300)]';
    return JSON.stringify(await this.#call('POST', `${this.session}/execute/sync`, { script, args: [] }));
  }

  async quit() {
    try { if (this.session) await this.#call('DELETE', this.session); } finally {
      this.session = undefined;
      await sleep(1500);
      this.proc?.kill();
    }
  }
}

// Safari with its normal, persistent storage: `open -a Safari <url>`.
export class OpenedSafari {
  name = 'safari (opened normally)';
  keepsProfile = true;

  async start() {
    this.version = execFileSync('defaults', ['read', '/Applications/Safari.app/Contents/Info', 'CFBundleShortVersionString'], { encoding: 'utf8' }).trim();
  }

  async open(url) { execFileSync('open', ['-a', 'Safari', url]); }

  async describe() {
    return execFileSync('osascript', ['-e', 'tell application "Safari" to get {URL, name} of front document'],
      { encoding: 'utf8', timeout: 10_000 }).trim();
  }

  async quit() {
    try { execFileSync('osascript', ['-e', 'tell application "Safari" to quit'], { timeout: 15_000, stdio: 'pipe' }); } catch {
      execFileSync('pkill', ['-x', 'Safari']);
    }
    for (let i = 0; i < 40; i++) {
      try { execFileSync('pgrep', ['-x', 'Safari']); } catch { return; }
      await sleep(250);
    }
    throw new Error('Safari did not quit');
  }
}
