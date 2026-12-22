// Loopback-only test server. It answers only registered `<label>.localhost:<port>`
// authorities; every other Host value gets 421 and no content.
import http from 'node:http';
import { readFileSync } from 'node:fs';

const page = readFileSync(new URL('./page.html', import.meta.url));

export class ProbeServer {
  allowed = new Set();
  reports = [];
  requests = [];
  #servers = [];

  async listen(address, port) {
    const server = http.createServer((req, res) => this.#handle(req, res));
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: address, port, ipv6Only: address.includes(':') }, resolve);
    });
    this.#servers.push(server);
    return server.address().port;
  }

  // The same port on both loopback addresses.
  async listenDual() {
    for (let i = 0; ; i++) {
      const port = await this.listen('127.0.0.1', 0);
      try {
        await this.listen('::1', port);
        return port;
      } catch (e) {
        this.#servers.pop().close();
        if (e.code !== 'EADDRINUSE' || i > 9) throw e;
      }
    }
  }

  close() {
    for (const s of this.#servers) { s.closeAllConnections(); s.close(); }
  }

  #handle(req, res) {
    const hosts = req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i].toLowerCase() === 'host');
    const host = req.headers.host;
    const ok = hosts.length === 1 && this.allowed.has(host);
    const entry = {
      host, url: req.url, status: ok ? 200 : 421, from: req.socket.remoteAddress,
      origin: req.headers.origin, cookie: req.headers.cookie ?? '',
    };
    this.requests.push(entry);
    res.setHeader('Cache-Control', 'no-store');
    if (!ok) {
      res.writeHead(421, { 'Content-Type': 'text/plain' }).end('refused: unknown host\n');
      return;
    }
    const url = new URL(req.url, `http://${host}`);
    if (req.method === 'GET' && url.pathname === '/') {
      const value = `${host.split('.')[0]}-${url.searchParams.get('run')}`;
      // Only the first name sets cookies. If the second name set the same ones,
      // it would overwrite a shared cookie and hide the leak.
      if (url.searchParams.get('phase') === 'write') {
        res.setHeader('Set-Cookie', [
          `__Host-game=${value}; Path=/; Max-Age=86400; Secure; HttpOnly; SameSite=Lax`,
          // Diagnostics only: does the browser keep any cookie here, and can
          // one name plant a cookie that all names receive?
          `secure=${value}; Path=/; Max-Age=86400; Secure; SameSite=Lax`,
          `plain=${value}; Path=/; Max-Age=86400; SameSite=Lax`,
          `shared=${value}; Domain=localhost; Path=/; Max-Age=86400; SameSite=Lax`,
        ]);
      }
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(page);
    } else if (req.method === 'GET' && url.pathname === '/cookies') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ cookie: entry.cookie }));
    } else if (req.method === 'POST' && url.pathname === '/report') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        this.reports.push({ ...JSON.parse(body), from: entry.from });
        res.writeHead(204).end();
      });
    } else {
      entry.status = 404;
      res.writeHead(404).end();
    }
  }
}
