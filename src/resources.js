// Resources (read-only, no secrets). Droppable first if the build runs short.
//   ordainer://docs/concepts : static, what the objects mean and the honest limits
//   ordainer://org/summary   : counts plus this admin key's own label, scopes and expiry (GET /v1/admin/me)
import { ApiError } from './errors.js';
import { scanAll, DATA_NOTE } from './tools/helpers.js';

export const CONCEPTS = `# Ordainer concepts

- **Customer**: one of your customers (a company or person you sell to). Plans and keys hang off a customer.
- **Plan**: an allowance for a customer: a cap of allowed calls per period (minute, day or month) for a tool (default: every tool).
  Every allowed call counts as 1.
- **Key**: an agent key your integration sends with each decide call. This server only works with TEST keys (ord_test_).
  A secret is shown once, so create_key and rotate_key write it to a local env file and never show it in chat.
- **Shadow vs enforce**: in shadow mode nothing is blocked; a call over the cap is recorded as a *would-deny*.
  In enforce mode a call over the cap is denied. The safe order is shadow first, read the would-denies, then switch to enforce.
- **Would-deny**: a decision that was a deny while the plan was in shadow mode (the call still ran).
  An enforced deny is a real deny. list_decisions shows would-denies by default.
- **Changes**: every write is recorded with the admin key that made it.

## Honest limits
- Test keys and test data only. Live keys are never listed, created, rotated or changed, and a plan that has a live key cannot be changed here.
- Every write shows the person a preview and needs their accept. A client that cannot ask the person gets confirm_unsupported and nothing changes.
- Usage counts are for the current period and can lag a moment behind the latest call.
- There is no delete tool. Revoking an admin key is done in the console by the account owner.

${DATA_NOTE}
`;

export function registerResources(server, app) {
  server.registerResource(
    'concepts',
    'ordainer://docs/concepts',
    { title: 'Ordainer concepts', description: 'What customers, plans, keys, shadow vs enforce and would-denies mean, and the limits of this server. Static; no account data.', mimeType: 'text/markdown' },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: CONCEPTS }] }),
  );

  server.registerResource(
    'org-summary',
    'ordainer://org/summary',
    { title: 'Organization summary', description: 'Counts of customers, plans and active test keys, plus this admin key\'s own label, scopes and expiry. Read-only; no secrets.', mimeType: 'text/markdown' },
    async (uri) => {
      const reply = (text) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: app.redact.redactString(text) }] });
      if (app.config.baseUrlState !== 'ok') {
        return reply(`# Organization summary\n\nORDAINER_BASE_URL ${app.config.baseUrlProblem}, so nothing can be read. Fix it and restart. No request was made.\n`);
      }
      if (app.config.consoleUrlState !== 'ok') {
        return reply(`# Organization summary\n\nORDAINER_CONSOLE_URL is set, but it isn't a valid console address: it ${app.config.consoleUrlProblem}. Nothing can be read until it's fixed. No request was made.\n\nTo fix it, set ORDAINER_CONSOLE_URL to a full https:// address (such as https://console.ordainer.dev/console), or unset it to use the default console link, then restart the MCP server.\n`);
      }
      if (app.config.adminKeyState !== 'ok') {
        return reply('# Organization summary\n\nNo usable admin key is set (ORDAINER_ADMIN_KEY), so nothing can be read. Set it and restart. No request was made.\n');
      }
      try {
        const me = (await app.client.get('/v1/admin/me')).json;
        const [customers, plans, keys] = await Promise.all([
          scanAll(app.client, '/v1/admin/customers', 'customers'),
          scanAll(app.client, '/v1/admin/plans', 'plans'),
          scanAll(app.client, '/v1/admin/keys', 'keys'),
        ]);
        const n = (r, items = r.items) => `${items.length}${r.complete ? '' : ' or more'}`;
        const active = keys.items.filter((k) => !k.revoked_at && (!k.environment || k.environment === 'test'));
        const shadow = plans.items.filter((p) => p.mode === 'shadow').length;
        const lines = [
          '# Organization summary',
          '',
          `- Customers: ${n(customers)}`,
          `- Plans: ${n(plans)} (${shadow} in shadow, ${plans.items.length - shadow} in enforce${plans.complete ? '' : ', first pages only'})`,
          `- Active test keys: ${n(keys, active)}`,
          '',
          '## This admin key',
          `- Label: ${JSON.stringify(me.label ?? null)}`,
          `- Scopes: ${Array.isArray(me.scopes) ? me.scopes.join(', ') : 'unknown'}`,
          `- Expires: ${me.expires_at ?? 'unknown'}`,
          '',
          DATA_NOTE,
          '',
        ];
        return reply(lines.join('\n'));
      } catch (e) {
        const why = e instanceof ApiError ? (e.apiCode || e.kind) : 'error';
        return reply(`# Organization summary\n\nCould not read the account (${why}). This is not an empty account. Try again shortly.\n`);
      }
    },
  );
}
