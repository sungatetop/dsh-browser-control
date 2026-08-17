/**
 * Standalone smoke test for the AvaBrowserBridge daemon.
 *
 * Simulates the ava-chrome-extension background service worker over WebSocket
 * (hello handshake + result replies) and exercises the command round-trip,
 * error paths, timeout, and the HTTP endpoints — without needing the harness
 * or a real browser.
 *
 * Run:  node test/smoke.mjs
 * (resolves `ws` from the profile node_modules via NODE_PATH, or from a local
 *  install if you ran `pnpm install` in this bundle directory.)
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { AvaBridge } from '../lib/daemon.js';

const require = createRequire(import.meta.url);
const { WebSocket } = require('ws');

const HOST = '127.0.0.1';
const PORT = 19999;

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ✓ ${name}`);
}

async function waitFor(predicate, timeoutMs = 3000, label = 'condition') {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

let extSeq = 0;

/**
 * Connect a fake extension client and wait until it becomes the ACTIVE
 * extClient (matched by its unique contextId) so commands route to it.
 */
function connectFakeExtension(bridge, { autoReply = true, reply } = {}) {
  const contextId = `smoke-${++extSeq}`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${HOST}:${PORT}/ext`);
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'hello', version: '1.0.0', contextId }));
    });
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.action && autoReply) {
        const r = reply
          ? reply(msg)
          : { type: 'result', id: msg.id, ok: true, data: { echoed: msg.action, params: msg.params } };
        ws.send(JSON.stringify(r));
      }
    });
    ws.on('error', reject);
    waitFor(() => bridge.extClient && bridge.extClient.contextId === contextId, 3000, `ext ${contextId} active`)
      .then(() => resolve(ws))
      .catch(reject);
  });
}

async function httpGet(path) {
  const res = await fetch(`http://${HOST}:${PORT}${path}`);
  return { status: res.status, body: await res.json() };
}

async function httpPost(path, body) {
  const res = await fetch(`http://${HOST}:${PORT}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function main() {
  const bridge = new AvaBridge({ host: HOST, port: PORT, commandTimeout: 5000 });
  try {
    await bridge.start();
    ok('daemon started');

    // HTTP endpoints before any extension connects
    const ping = await httpGet('/ping');
    assert.equal(ping.status, 200);
    assert.equal(ping.body.ok, true);
    ok('GET /ping returns ok');

    const statusBefore = await httpGet('/status');
    assert.equal(statusBefore.body.extensionConnected, false);
    ok('GET /status reports extension disconnected before connect');

    const cmdBefore = await httpPost('/command', { action: 'exec', params: { expression: '1' } });
    assert.equal(cmdBefore.status, 503);
    assert.equal(cmdBefore.body.errorCode, 'EXTENSION_DISCONNECTED');
    ok('POST /command without extension returns 503 EXTENSION_DISCONNECTED');

    // Connect the fake extension
    await connectFakeExtension(bridge);
    ok('fake extension connected (hello handshake)');

    const statusAfter = await httpGet('/status');
    assert.equal(statusAfter.body.extensionConnected, true);
    assert.equal(statusAfter.body.extensionVersion, '1.0.0');
    ok('GET /status reports extension connected with version');

    // Direct sendCommand success
    const result = await bridge.sendCommand('exec', { expression: '1+1' });
    assert.deepEqual(result, { echoed: 'exec', params: { expression: '1+1' } });
    ok('sendCommand success round-trip');

    // HTTP /command success
    const httpCmd = await httpPost('/command', { action: 'navigate', params: { url: 'https://example.com' } });
    assert.equal(httpCmd.status, 200);
    assert.equal(httpCmd.body.ok, true);
    assert.deepEqual(httpCmd.body.data, { echoed: 'navigate', params: { url: 'https://example.com' } });
    ok('POST /command success round-trip');

    // Error path: extension replies ok:false
    await connectFakeExtension(bridge, {
      reply: (msg) => ({ type: 'result', id: msg.id, ok: false, error: 'boom', errorCode: 'TEST' }),
    });
    await assert.rejects(
      () => bridge.sendCommand('cdp', { method: 'Nope' }),
      (err) => err.message === 'boom' && err.code === 'TEST',
    );
    ok('error result rejects with message + code');

    // Timeout path: extension that never replies
    await connectFakeExtension(bridge, { autoReply: false });
    await assert.rejects(
      () => bridge.sendCommand('exec', { expression: 'x' }, { timeout: 300 }),
      (err) => err.code === 'COMMAND_TIMEOUT',
    );
    ok('timeout rejects with COMMAND_TIMEOUT');

    // Abort signal path
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => bridge.sendCommand('exec', { expression: 'x' }, { signal: ac.signal }),
      (err) => err.code === 'ABORTED',
    );
    ok('pre-aborted signal rejects with ABORTED');

    // Disconnect/stop path: pending command should reject on stop
    await connectFakeExtension(bridge, { autoReply: false });
    const pendingRejected = bridge.sendCommand('exec', { expression: 'x' }).catch((e) => e);
    await bridge.stop();
    const err = await pendingRejected;
    assert.ok(err instanceof Error);
    ok(`stop() rejects in-flight command (${err.code})`);

    console.log(`\nAll ${passed} smoke checks passed.`);
  } finally {
    await bridge.stop().catch(() => {});
  }
  process.exit(0);
}

main().catch((e) => {
  console.error('\nSmoke test FAILED:', e);
  process.exit(1);
});
