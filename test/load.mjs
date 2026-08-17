/**
 * Plugin-contract smoke test: import `index.js`, verify the Cordis plugin
 * shape (name/inject/Config/apply), and drive `apply` with a mock context to
 * confirm every browser tool registers and the daemon start is effect-scoped.
 *
 * Run:  node test/load.mjs
 */
import assert from 'node:assert/strict';
import * as plugin from '../index.js';

let passed = 0;
const ok = (n) => { passed++; console.log(`  ✓ ${n}`); };

// --- plugin contract -------------------------------------------------------
assert.equal(typeof plugin.name, 'string');
assert.ok(plugin.name.length > 0);
ok(`name = "${plugin.name}"`);

assert.ok(Array.isArray(plugin.inject) && plugin.inject.includes('tools'));
ok(`inject = [${plugin.inject.join(', ')}]`);

assert.equal(typeof plugin.apply, 'function');
ok('apply is a function');

assert.equal(typeof plugin.Config, 'function');
ok('Config is a callable Schemastery schema');

// Validate config resolution through the schema (defaults applied).
const defaults = plugin.Config({});
assert.equal(defaults.port, 19826);
assert.equal(defaults.host, '127.0.0.1');
assert.equal(defaults.commandTimeout, 120000);
assert.equal(defaults.autoStart, true);
ok('Config({}) fills defaults');

// --- drive apply with a mock context ---------------------------------------
const registered = [];
let effectCleanup = null;
const mockCtx = {
  tools: {
    register: (def) => { registered.push(def); return () => {}; },
  },
  systemPrompt: {
    section: () => {},
  },
  logger: { info: () => {}, error: () => {} },
  effect: (fn) => { effectCleanup = fn(); },
};

// autoStart:false so we don't bind the real port during this check.
plugin.apply(mockCtx, { ...defaults, autoStart: false });

assert.equal(registered.length, 12, 'expected 12 browser tools');
const names = registered.map((d) => d.name);
const expected = [
  'browser_status', 'browser_list_tabs', 'browser_navigate', 'browser_new_tab',
  'browser_activate_tab', 'browser_close_tab', 'browser_exec', 'browser_get_text',
  'browser_click', 'browser_type', 'browser_screenshot', 'browser_cdp',
];
for (const n of expected) assert.ok(names.includes(n), `missing tool ${n}`);
ok(`registered ${registered.length} browser tools: ${names.join(', ')}`);

// Every definition has the required fields.
for (const d of registered) {
  assert.equal(typeof d.execute, 'function', `${d.name}.execute`);
  assert.ok(d.output && d.output.schema, `${d.name}.output.schema`);
  assert.equal(typeof d.output.render, 'function', `${d.name}.output.render`);
}
ok('every tool has execute + output.schema + output.render');

// The effect returned a cleanup function (teardown on unload).
assert.equal(typeof effectCleanup, 'function');
ok('apply registered an effect cleanup (daemon teardown on unload)');

console.log(`\nAll ${passed} plugin-contract checks passed.`);
