/**
 * Model-facing browser-control tools over the AvaBrowserBridge.
 *
 * Each tool maps to one `action` in the ava-chrome-extension protocol
 * (`lib/shared/protocol.ts`) and blocks on the extension's `result` message.
 * This module owns schemas, argument shaping, and model rendering only — the
 * network/WebSocket mechanics live in `lib/daemon.js`.
 */

import { defineTool } from '@deepseek-ai/dsh-tools';

const text = (t) => [{ type: 'text', text: t }];

const json = (value) => text(typeof value === 'string' ? value : JSON.stringify(value, null, 2));

/** Build the CDP Runtime.evaluate expression that clicks an element by CSS selector. */
function clickExpression(selector) {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { ok: false, error: 'Element not found: ' + ${JSON.stringify(selector)} };
    el.scrollIntoView({ block: 'center', inline: 'center' });
    el.focus();
    el.click();
    return { ok: true };
  })()`;
}

/** Build a Runtime.evaluate expression that sets a field value and fires input/change. */
function typeExpression(selector, value) {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { ok: false, error: 'Element not found: ' + ${JSON.stringify(selector)} };
    el.focus();
    const set = (node) => {
      if (node.isContentEditable) { node.textContent = ${JSON.stringify(value)}; }
      else { node.value = ${JSON.stringify(value)}; }
      node.dispatchEvent(new Event('input', { bubbles: true }));
      node.dispatchEvent(new Event('change', { bubbles: true }));
    };
    set(el);
    return { ok: true };
  })()`;
}

/**
 * Register every browser tool on the context's tool registry.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {import('./daemon.js').AvaBridge} bridge
 */
export function registerBrowserTools(ctx, bridge) {
  ctx.systemPrompt.section({
    name: 'tool:ava-browser',
    order: 120,
    text:
      'The browser_* tools control the user\'s Chrome browser through the installed Ava ' +
      'Chrome extension (CDP). Use browser_list_tabs to discover tabs, browser_navigate to ' +
      'load a URL, browser_get_text / browser_exec to read page state, and browser_click / ' +
      'browser_type to interact. Screenshots come back as base64 data.',
  });

  ctx.tools.register(defineTool({
    name: 'browser_status',
    description: 'Report whether the Ava Chrome extension is connected and the daemon is listening.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          listening: { type: 'boolean', required: true },
          connected: { type: 'boolean', required: true },
          version: { type: 'string' },
          pendingCommands: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => text(
        `Ava bridge ${value.listening ? 'listening' : 'NOT listening'}; ` +
        `extension ${value.connected ? 'connected' : 'NOT connected'}${value.version ? ` (v${value.version})` : ''}.`,
      ),
    },
    isConcurrencySafe: () => true,
    async execute() {
      const s = bridge.status();
      return {
        listening: s.listening,
        connected: s.extensionConnected,
        version: s.extensionVersion ?? undefined,
        pendingCommands: s.pendingCommands,
      };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'browser_list_tabs',
    description: 'List all open Chrome tabs (id, url, title, active, index, windowId, status).',
    parameters: {},
    output: {
      schema: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'integer', required: true },
            url: { type: 'string', required: true },
            title: { type: 'string', required: true },
            active: { type: 'boolean', required: true },
            index: { type: 'integer', required: true },
            windowId: { type: 'integer', required: true },
            status: { type: 'string' },
          },
        },
      },
      render: (_args, value) => {
        if (value.length === 0) return text('No tabs found.');
        const lines = value.map((t) =>
          `- [${t.id}] ${t.title || t.url} — ${t.url}${t.active ? ' (active)' : ''} (${t.status ?? 'unknown'})`);
        return text(`Tabs:\n${lines.join('\n')}`);
      },
    },
    isConcurrencySafe: () => true,
    async execute() {
      return bridge.sendCommand('tabs', { sub: 'list' });
    },
  }));

  ctx.tools.register(defineTool({
    name: 'browser_navigate',
    description: 'Navigate the active tab (or a given tabId) to a URL.',
    parameters: {
      url: { type: 'string', required: true, description: 'The URL to navigate to.' },
      tabId: { type: 'integer', description: 'Optional tab id; defaults to the active tab.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', required: true },
          title: { type: 'string', required: true },
        },
      },
      render: (_args, value) => text(`Navigated to ${value.url} (${value.title || 'no title'}).`),
    },
    async execute(args) {
      return bridge.sendCommand('navigate', { url: args.url, tabId: args.tabId });
    },
  }));

  ctx.tools.register(defineTool({
    name: 'browser_new_tab',
    description: 'Open a new tab, optionally at a URL, and activate it.',
    parameters: {
      url: { type: 'string', description: 'Optional URL to open in the new tab.' },
      active: { type: 'boolean', description: 'Whether to activate the new tab (default true).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'integer', required: true },
          url: { type: 'string' },
        },
      },
      render: (_args, value) => text(`Opened new tab #${value.id}${value.url ? ` at ${value.url}` : ''}.`),
    },
    async execute(args) {
      return bridge.sendCommand('tabs', { sub: 'create', url: args.url, active: args.active ?? true });
    },
  }));

  ctx.tools.register(defineTool({
    name: 'browser_activate_tab',
    description: 'Bring an existing tab to the foreground by id.',
    parameters: {
      tabId: { type: 'integer', required: true, description: 'The tab id to activate.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { success: { type: 'boolean', required: true } },
      },
      render: (_args, value) => text(value.success ? 'Tab activated.' : 'Failed to activate tab.'),
    },
    async execute(args) {
      return bridge.sendCommand('tabs', { sub: 'activate', tabId: args.tabId });
    },
  }));

  ctx.tools.register(defineTool({
    name: 'browser_close_tab',
    description: 'Close a tab by id.',
    parameters: {
      tabId: { type: 'integer', required: true, description: 'The tab id to close.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { success: { type: 'boolean', required: true } },
      },
      render: (_args, value) => text(value.success ? 'Tab closed.' : 'Failed to close tab.'),
    },
    async execute(args) {
      return bridge.sendCommand('tabs', { sub: 'close', tabId: args.tabId });
    },
  }));

  ctx.tools.register(defineTool({
    name: 'browser_exec',
    description: 'Execute a JavaScript expression in the page context and return its value.',
    parameters: {
      expression: { type: 'string', required: true, description: 'The JavaScript expression to evaluate.' },
      tabId: { type: 'integer', description: 'Optional tab id; defaults to the active tab.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => json(value),
    },
    async execute(args) {
      return bridge.sendCommand('exec', {
        expression: args.expression,
        tabId: args.tabId,
        awaitPromise: true,
        returnByValue: true,
      });
    },
  }));

  ctx.tools.register(defineTool({
    name: 'browser_get_text',
    description: 'Return the visible text of the page (document.body.innerText).',
    parameters: {
      tabId: { type: 'integer', description: 'Optional tab id; defaults to the active tab.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string', required: true } },
      },
      render: (_args, value) => text(value.text || '(page has no visible text)'),
    },
    async execute(args) {
      const value = await bridge.sendCommand('exec', {
        expression: `document.body ? document.body.innerText : ''`,
        tabId: args.tabId,
        awaitPromise: true,
        returnByValue: true,
      });
      return { text: typeof value === 'string' ? value : String(value ?? '') };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'browser_click',
    description: 'Click an element matched by a CSS selector in the active tab.',
    parameters: {
      selector: { type: 'string', required: true, description: 'CSS selector of the element to click.' },
      tabId: { type: 'integer', description: 'Optional tab id; defaults to the active tab.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { success: { type: 'boolean', required: true } },
      },
      render: (_args, value) => text(value.success ? 'Clicked.' : 'Click reported failure.'),
    },
    async execute(args) {
      const value = await bridge.sendCommand('exec', {
        expression: clickExpression(args.selector),
        tabId: args.tabId,
        awaitPromise: true,
        returnByValue: true,
      });
      if (value && value.ok === false) throw new Error(value.error || 'Click failed');
      return { success: true };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'browser_type',
    description: 'Set the value of an input/textarea (or contenteditable) matched by CSS selector and fire input/change events.',
    parameters: {
      selector: { type: 'string', required: true, description: 'CSS selector of the field.' },
      value: { type: 'string', required: true, description: 'The text to type.' },
      tabId: { type: 'integer', description: 'Optional tab id; defaults to the active tab.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { success: { type: 'boolean', required: true } },
      },
      render: (_args, value) => text(value.success ? 'Typed.' : 'Typing reported failure.'),
    },
    async execute(args) {
      const value = await bridge.sendCommand('exec', {
        expression: typeExpression(args.selector, args.value),
        tabId: args.tabId,
        awaitPromise: true,
        returnByValue: true,
      });
      if (value && value.ok === false) throw new Error(value.error || 'Typing failed');
      return { success: true };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'browser_screenshot',
    description: 'Capture a screenshot of the active tab (or a given tabId). Returns base64 image data.',
    parameters: {
      tabId: { type: 'integer', description: 'Optional tab id; defaults to the active tab.' },
      fullPage: { type: 'boolean', description: 'Capture the full page instead of the viewport (default false).' },
      format: { type: 'string', enum: ['png', 'jpeg'], description: 'Image format (default png).' },
      quality: { type: 'integer', description: 'JPEG quality 0-100 (default 80).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          data: { type: 'string', required: true },
          format: { type: 'string', required: true },
        },
      },
      render: (_args, value) => text(
        `Captured ${value.format.toUpperCase()} screenshot (${value.data.length} base64 chars). ` +
        `Prefix with 'data:image/${value.format};base64,' to display it.`,
      ),
    },
    async execute(args) {
      return bridge.sendCommand('screenshot', {
        tabId: args.tabId,
        fullPage: args.fullPage,
        format: args.format,
        quality: args.quality,
      });
    },
  }));

  ctx.tools.register(defineTool({
    name: 'browser_cdp',
    description: 'Send a raw Chrome DevTools Protocol command to the active tab (advanced).',
    parameters: {
      method: { type: 'string', required: true, description: 'CDP method, e.g. "Page.getLayoutMetrics".' },
      params: { type: 'json', description: 'Optional CDP command parameters object.' },
      tabId: { type: 'integer', description: 'Optional tab id; defaults to the active tab.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => json(value),
    },
    async execute(args) {
      return bridge.sendCommand('cdp', { method: args.method, params: args.params, tabId: args.tabId });
    },
  }));
}
