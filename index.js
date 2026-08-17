/**
 * dsh-ava-bridge — DeepSeek Harness plugin entry point.
 *
 * Starts an in-harness copy of the Ava browser-bridge daemon (the same
 * HTTP + WebSocket surface the ava-chrome-extension connects to) and registers
 * model-facing `browser_*` tools that drive the browser through the extension.
 *
 * Plugin shape: function form, `inject: ['tools', 'systemPrompt']`.
 */

import Schema from '@deepseek-ai/schemastery';
import { AvaBridge } from './lib/daemon.js';
import { registerBrowserTools } from './lib/tools.js';

export const name = 'ava-browser-bridge';

export const inject = ['tools', 'systemPrompt'];

export const Config = Schema.object({
  /** Host the daemon binds to. The extension probes http://<host>:<port>/ping. */
  host: Schema.string().default('127.0.0.1'),
  /** Port the daemon listens on. Must match the extension's DAEMON_CONFIG.PORT (19826). */
  port: Schema.number().default(19826),
  /** Default per-command timeout in milliseconds. */
  commandTimeout: Schema.number().default(120_000),
  /** Whether to start the daemon server on plugin load. */
  autoStart: Schema.boolean().default(true),
});

export function apply(ctx, config) {
  const bridge = new AvaBridge({
    host: config.host,
    port: config.port,
    commandTimeout: config.commandTimeout,
  });

  // Start the daemon as an effect-scoped resource: it is torn down (and every
  // pending command rejected) when the plugin is unloaded/HMR-replaced.
  ctx.effect(() => {
    let stopped = false;
    let startPromise = null;

    if (config.autoStart) {
      startPromise = bridge.start().catch((err) => {
        if (!stopped) {
          bridge.log('error', `failed to start daemon: ${err.message}`);
          bridge.log('error', 'Is another ava-bridge daemon already running on this port?');
        }
      });
    }

    return async () => {
      stopped = true;
      if (startPromise) await startPromise.catch(() => {});
      await bridge.stop();
    };
  });

  registerBrowserTools(ctx, bridge);

  ctx.logger?.info?.(`[ava-browser-bridge] loaded (daemon ${config.autoStart ? `on ${config.host}:${config.port}` : 'disabled'})`);
}
