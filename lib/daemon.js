/**
 * AvaBrowserBridge — the local daemon that the Ava Chrome extension connects to.
 *
 * This is the in-harness replacement for the standalone `daemon/src/server.ts`
 * that ships with ava-chrome-extension. It exposes exactly the same surface so the
 * already-installed extension works unchanged:
 *
 *   HTTP GET  /ping      health check (the extension probes this before WS)
 *   HTTP GET  /status    daemon + extension connection status
 *   HTTP POST /command   submit a command (backward-compatible with the standalone daemon)
 *   WebSocket /ext       bidirectional channel with the Chrome extension
 *
 * The extension speaks the protocol defined in `lib/shared/protocol.ts`:
 *   ext → daemon: {type:'hello'}, {type:'result', id, ok, data|error}, {type:'log'}
 *   daemon → ext: {id, action, params}
 *
 * This module is intentionally free of any `@deepseek-ai/*` import so it can be
 * unit-tested standalone with a fake WebSocket client.
 */

import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

// `ws` is a runtime dependency of this bundle; createRequire keeps resolution
// working both inside the harness (profile node_modules) and under a plain
// `node` smoke test (NODE_PATH).
const require = createRequire(import.meta.url);
const { WebSocketServer, WebSocket } = require('ws');

export class AvaBridge {
  /**
   * @param {object} [options]
   * @param {string} [options.host]        bind host, default '127.0.0.1'
   * @param {number} [options.port]        listen port, default 19826
   * @param {number} [options.commandTimeout] default per-command timeout ms, default 120000
   * @param {(level:'log'|'warn'|'error', ...args:any[])=>void} [options.log] logger
   */
  constructor(options = {}) {
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? 19826;
    this.commandTimeout = options.commandTimeout ?? 120_000;
    this.log = options.log ?? ((level, ...args) => {
      const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
      fn('[ava-bridge]', ...args);
    });

    /** @type {{ws:any, version:string, contextId:string, connectedAt:number}|null} */
    this.extClient = null;
    /** @type {Map<string, {resolve:Function, reject:Function, timer:any, signal:AbortSignal|null, onAbort:Function|null}>} */
    this.pending = new Map();
    this.startTime = Date.now();
    this.server = null;
    this.wss = null;
    this.listening = false;
  }

  /** Whether an extension is currently attached with an open WebSocket. */
  get connected() {
    return !!this.extClient && this.extClient.ws.readyState === WebSocket.OPEN;
  }

  /** Snapshot of daemon + extension state (mirrors the standalone /status). */
  status() {
    return {
      uptime: Date.now() - this.startTime,
      host: this.host,
      port: this.port,
      listening: this.listening,
      extensionConnected: this.connected,
      extensionVersion: this.extClient?.version ?? null,
      pendingCommands: this.pending.size,
    };
  }

  /** Start the HTTP + WebSocket server. Resolves once listening. */
  start() {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => this.#handleHttp(req, res));
      this.server = server;

      const wss = new WebSocketServer({ server, path: '/ext' });
      this.wss = wss;
      wss.on('connection', (ws) => this.#handleConnection(ws));

      server.once('error', (err) => {
        this.log('error', `server error: ${err.message}`);
        reject(err);
      });
      server.listen(this.port, this.host, () => {
        this.listening = true;
        this.log('log', `daemon listening on http://${this.host}:${this.port} (ws://${this.host}:${this.port}/ext)`);
        resolve();
      });
    });
  }

  /** Stop the server, reject every pending command, and drop the extension. */
  async stop() {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      if (pending.onAbort && pending.signal) pending.signal.removeEventListener('abort', pending.onAbort);
      pending.reject(Object.assign(new Error('Ava bridge daemon stopped'), { code: 'DAEMON_STOPPED' }));
    }
    this.pending.clear();
    this.extClient = null;

    if (this.wss) {
      // Terminate open extension sockets so server.close() does not hang.
      for (const client of this.wss.clients) client.terminate();
      this.wss.close();
      this.wss = null;
    }
    if (this.server) {
      await new Promise((resolve) => this.server.close(() => resolve()));
      this.server = null;
    }
    this.listening = false;
    this.log('log', 'daemon stopped');
  }

  // ---------------------------------------------------------------------------
  // HTTP
  // ---------------------------------------------------------------------------

  #handleHttp(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${this.host}:${this.port}`);

    if (req.method === 'GET' && url.pathname === '/ping') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, uptime: Date.now() - this.startTime }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(this.status()));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/command') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        let cmd;
        try {
          cmd = JSON.parse(body);
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `Invalid JSON: ${e instanceof Error ? e.message : String(e)}` }));
          return;
        }
        this.sendCommand(cmd.action, cmd.params || {}, { timeout: cmd.timeout })
          .then((data) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, data }));
          })
          .catch((err) => {
            const code = err.code;
            const status = code === 'EXTENSION_DISCONNECTED' ? 503
              : code === 'COMMAND_TIMEOUT' ? 504
              : 500;
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
              errorCode: code || 'COMMAND_FAILED',
            }));
          });
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  }

  // ---------------------------------------------------------------------------
  // WebSocket (extension side)
  // ---------------------------------------------------------------------------

  #handleConnection(ws) {
    this.log('log', 'extension websocket connected');

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      this.#handleExtMessage(msg, ws);
    });

    ws.on('close', () => {
      this.log('warn', 'extension websocket disconnected');
      if (this.extClient && this.extClient.ws === ws) {
        this.extClient = null;
        for (const [id, pending] of this.pending) {
          clearTimeout(pending.timer);
          if (pending.onAbort && pending.signal) pending.signal.removeEventListener('abort', pending.onAbort);
          pending.reject(Object.assign(new Error('Extension disconnected'), { code: 'EXTENSION_DISCONNECTED' }));
          this.pending.delete(id);
        }
      }
    });

    ws.on('error', (err) => this.log('error', `extension websocket error: ${err.message}`));
  }

  #handleExtMessage(msg, ws) {
    switch (msg.type) {
      case 'hello': {
        this.extClient = {
          ws,
          version: String(msg.version ?? ''),
          contextId: String(msg.contextId ?? ''),
          connectedAt: Date.now(),
        };
        this.log('log', `extension hello: v${this.extClient.version} context=${this.extClient.contextId}`);
        break;
      }

      case 'result': {
        const pending = this.pending.get(msg.id);
        if (pending) {
          clearTimeout(pending.timer);
          if (pending.onAbort && pending.signal) pending.signal.removeEventListener('abort', pending.onAbort);
          this.pending.delete(msg.id);
          if (msg.ok) {
            pending.resolve(msg.data);
          } else {
            pending.reject(Object.assign(
              new Error(msg.error || 'Unknown extension error'),
              { code: msg.errorCode || 'EXECUTION_ERROR' },
            ));
          }
        } else {
          this.log('warn', `received result for unknown command: ${msg.id}`);
        }
        break;
      }

      case 'log': {
        const level = msg.level === 'error' ? 'error' : msg.level === 'warn' ? 'warn' : 'log';
        this.log(level, `[ext] ${msg.text}`);
        break;
      }

      default:
        this.log('warn', `unknown extension message type: ${msg.type}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Command dispatch (used by the tools and /command)
  // ---------------------------------------------------------------------------

  /**
   * Send one command to the connected extension and await its result.
   *
   * @param {string} action one of the extension's ActionType values
   * @param {Record<string, unknown>} [params]
   * @param {{timeout?: number, signal?: AbortSignal}} [opts]
   * @returns {Promise<unknown>} the extension's `data` on success
   */
  sendCommand(action, params = {}, { timeout, signal } = {}) {
    if (!this.connected) {
      const err = new Error(
        'Browser extension is not connected. Install and enable the Ava Chrome extension, ' +
        'then make sure this plugin is running on the configured host/port.',
      );
      err.code = 'EXTENSION_DISCONNECTED';
      return Promise.reject(err);
    }

    const id = randomUUID();
    const ms = timeout ?? this.commandTimeout;

    return new Promise((resolve, reject) => {
      let entry = null;

      const fail = (err) => {
        clearTimeout(entry.timer);
        if (entry.onAbort && entry.signal) entry.signal.removeEventListener('abort', entry.onAbort);
        this.pending.delete(id);
        reject(err);
      };

      const timer = setTimeout(() => {
        fail(Object.assign(new Error(`Command '${action}' timed out after ${ms}ms`), { code: 'COMMAND_TIMEOUT' }));
      }, ms);

      entry = { resolve, reject, timer, signal: signal ?? null, onAbort: null };

      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          reject(Object.assign(new Error(`Command '${action}' aborted`), { code: 'ABORTED' }));
          return;
        }
        const onAbort = () => fail(Object.assign(new Error(`Command '${action}' aborted`), { code: 'ABORTED' }));
        entry.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(id, entry);
      this.extClient.ws.send(JSON.stringify({ id, action, params }));
    });
  }
}
