import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createApp, createServer, VERSION } from './server.js';

export { createApp, createServer, VERSION };

export function main({ env = process.env, cwd = process.cwd() } = {}) {
  const app = createApp({ env, cwd });
  // The console URL problem gets one full fix-it line below (P371-02), so its short form is not logged twice.
  for (const p of app.config.problems) if (!p.startsWith('ORDAINER_CONSOLE_URL ')) app.log('warn', p);
  if (app.config.baseUrlBlank) app.log('info', 'ORDAINER_BASE_URL is blank, using default (https://api.ordainer.dev).');
  if (app.config.baseUrlState !== 'ok') app.log('error', 'ORDAINER_BASE_URL is not usable; every tool will answer config_invalid and no request will be made until it is fixed.');
  if (app.config.consoleUrlState !== 'ok') app.log('error', `ORDAINER_CONSOLE_URL is set, but it isn't a valid console address: it ${app.config.consoleUrlProblem}. Every tool will answer config_invalid and make no request until you fix it. Set it to a full https:// address (such as https://console.ordainer.dev/console), or unset it to use the default console link, then restart the MCP server.`);
  if (app.config.adminKeyState !== 'ok') app.log('warn', 'ORDAINER_ADMIN_KEY is not usable; every tool will answer auth_failed until it is set.');
  if (app.config.readOnly) app.log('info', 'read-only: write tools are not registered.');
  return serveStdio(() => createServer(app), { onerror: (e) => app.log('error', e && e.message ? e.message : 'transport error') });
}
