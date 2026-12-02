// The six write tools. Each write is: validate -> scope check (before any preview) -> preview built from current state
// -> human confirm (src/confirm.js) -> exactly one admin call with an Idempotency-Key from the confirm token, no retry.
// There is no `confirm` argument: a value the model can set is not a confirm. `dry_run: true` returns the preview and
// needs no confirm.
import * as z from 'zod/v4';
import { inputRequired, inputResponse } from '@modelcontextprotocol/server';
import { ApiError, ToolFailure, mapApiError, FIX } from '../errors.js';
import { digest, idempotencyKeyFor, supportsFormElicitation, CONFIRM_SCHEMA } from '../confirm.js';
import { planEnvTarget, writeSecret, checkGitignore, gitignoreWarning, sdkHintFor } from '../envfile.js';
import { scanAll, result, plural } from './helpers.js';
import { maskSecret } from '../redact.js';
import { q, oneLine } from '../text.js';

const id = z.uuid();
const dryRun = z.boolean().default(false).describe('true = show the preview only: nothing changes and no confirmation is asked.');
const annotationsWrite = (title, destructive) => ({ title, readOnlyHint: false, destructiveHint: destructive, idempotentHint: false, openWorldHint: false });

const previewOut = z.looseObject({ summary: z.string(), next_steps: z.array(z.string()) });

function notFound(e, thing) {
  if (e instanceof ApiError && e.kind === 'http' && e.status === 404) return ToolFailure.fromMapped(mapApiError(e, { thing }));
  return e;
}

async function getCustomer(client, customerId) {
  try {
    return (await client.get(`/v1/admin/customers/${customerId}`)).json;
  } catch (e) {
    throw notFound(e, 'customer');
  }
}

async function getPlan(client, planId) {
  const all = await scanAll(client, '/v1/admin/plans', 'plans');
  const plan = all.items.find((p) => p.id === planId);
  if (!plan) throw ToolFailure.fromMapped(mapApiError(new ApiError({ kind: 'http', status: 404, code: 'not_found' }), { thing: 'plan' }));
  return plan;
}

async function keysOnPlan(client, planId) {
  const all = await scanAll(client, '/v1/admin/keys', 'keys');
  return all.items.filter((k) => k.plan_id === planId && k.environment === 'test' && !k.revoked_at);
}

const planView = (p) => ({ id: p.id, name: p.name, tool: p.tool, period: p.period, max_allows: p.max_allows, mode: p.mode, customer_id: p.customer_id ?? null });
const capWords = (p) => `${p.max_allows} allowed calls per ${p.period}`;

export function writeTools(app, { getCaps }) {
  const { client, config, confirm } = app;

  // ---- the generic runner -------------------------------------------------------------------------------------------
  async function requireScopes(needed) {
    let me;
    try {
      me = (await client.get('/v1/admin/me')).json;
    } catch (e) {
      // An older API without /me: the API still enforces scopes on the write itself.
      if (e instanceof ApiError && e.kind === 'http' && e.status === 404 && !e.apiCode) return null;
      throw e;
    }
    const have = Array.isArray(me.scopes) ? me.scopes : [];
    const missing = needed.filter((s) => !have.includes(s));
    if (missing.length) {
      throw new ToolFailure('missing_scope', {
        message: `This admin key lacks ${missing.join(' and ')}.`,
        fix: `Ask the account owner for an admin key that includes ${missing.join(' and ')}${missing.includes('plans:mode') ? ' (plans:write is not enough)' : ''}, or keep this agent read-only. Nothing was changed, and reads still work.`,
      });
    }
    return me;
  }

  function previewText(def, prep) {
    const body = [`${def.title}:`, ...prep.lines.map((l) => `- ${oneLine(l)}`), ...prep.warnings.map((w) => `Warning: ${oneLine(w)}`), 'Nothing is changed unless you accept.'];
    return body.join('\n').slice(0, 3500);
  }

  function previewResult(def, prep, extra = {}) {
    return result({
      dry_run: extra.dry_run ?? false,
      preview: { title: def.title, lines: prep.lines, warnings: prep.warnings },
      would_call: prep.wouldCall,
      needs_confirm: true,
      next_steps: extra.next_steps || [],
      ...(extra.fields || {}),
    }, extra.summary);
  }

  function makeHandler(def) {
    return async (args, ctx) => {
      if (config.readOnly) throw new ToolFailure('read_only_mode', { message: 'This server was started read-only.', fix: FIX.read_only_mode });
      if (def.precheck) def.precheck(args); // purely local checks (the env file) come before any API call
      await requireScopes(def.scopes);
      const prep = await def.prepare(args);
      const { dry_run: _ignored, ...rest } = args;
      const argsDigest = digest(rest);
      const previewHash = digest(prep.facts);

      if (args.dry_run) {
        return previewResult(def, prep, {
          dry_run: true,
          summary: `Preview only (dry_run): ${def.title}. Nothing was changed.`,
          next_steps: [`Call ${def.name} again with dry_run false (or omitted) to ask the person to accept this change.`],
        });
      }

      const state = ctx.mcpReq.requestState();
      if (!state) {
        if (!supportsFormElicitation(getCaps(ctx))) {
          throw new ToolFailure('confirm_unsupported', {
            message: 'This app can\'t show a confirmation, so changes are off here. Nothing was changed.',
            fix: FIX.confirm_unsupported,
            extra: { preview_available: true },
          });
        }
        const nonce = confirm.newNonce();
        const token = await confirm.mint({ tool: def.name, a: argsDigest, h: previewHash, n: nonce, p: confirm.principal }, ctx);
        return inputRequired({
          inputRequests: { confirm: inputRequired.elicit({ message: app.redact.redactString(previewText(def, prep)), requestedSchema: CONFIRM_SCHEMA }) },
          requestState: token,
        });
      }

      // Second entry: the person has answered.
      if (state.invalid) {
        if (state.invalid === 'expired') throw new ToolFailure('confirm_expired', { message: 'The confirmation expired, so nothing changed.', fix: `Call ${def.name} again for a fresh preview.` });
        throw new ToolFailure('confirm_invalid', { message: 'The confirmation could not be verified, so nothing changed.', fix: `Call ${def.name} again for a fresh preview.` });
      }
      if (state.tool !== def.name || state.a !== argsDigest || state.p !== confirm.principal || typeof state.n !== 'string') {
        throw new ToolFailure('confirm_invalid', { message: 'The confirmation does not match this request, so nothing changed.', fix: `Call ${def.name} again for a fresh preview.` });
      }
      const view = inputResponse(ctx.mcpReq.inputResponses, 'confirm');
      if (view.kind !== 'elicit') {
        throw new ToolFailure('confirm_invalid', { message: 'No answer to the confirmation arrived, so nothing changed.', fix: `Call ${def.name} again for a fresh preview.` });
      }
      if (view.action !== 'accept' || !view.content || view.content.confirm !== true) {
        confirm.consume(state.n);
        throw new ToolFailure('confirm_declined', { message: 'The person declined, so nothing changed.', fix: 'Nothing changed. Ask the person what they would like to change.' });
      }
      if (!confirm.consume(state.n)) {
        throw new ToolFailure('confirm_used', { message: 'This confirmation was already used, so nothing changed.', fix: `Call ${def.name} again for a fresh preview.` });
      }
      if (state.h !== previewHash) {
        throw new ToolFailure('stale_preview', {
          message: 'This changed since you saw the preview, so nothing changed.',
          fix: `Show the new preview and call ${def.name} again.`,
          extra: { preview: { title: def.title, lines: prep.lines, warnings: prep.warnings } },
        });
      }
      if (def.preflight) await def.preflight(args, prep); // env file re-check, still before the admin call
      let api;
      try {
        api = await client.write(prep.call.method, prep.call.path, prep.call.body, idempotencyKeyFor(state.n));
      } catch (e) {
        throw e instanceof ApiError ? ToolFailure.fromMapped(mapApiError(e, { write: true, thing: def.thing })) : e;
      }
      return def.finish(args, prep, api);
    };
  }

  // ---- create_customer ----------------------------------------------------------------------------------------------
  const create_customer = {
    name: 'create_customer',
    kind: 'write',
    thing: 'customer',
    scopes: ['customers:write'],
    title: 'Create a customer',
    description: 'Create a customer (test mode). The person sees a preview and must accept; nothing is created if they decline. Check list_customers first to avoid duplicates. Side effect: one customer and one audit row. Needs customers:write. Next: create_plan for that customer.',
    inputSchema: z.strictObject({
      name: z.string().min(1).max(200),
      external_id: z.string().max(200).optional().describe('Your own id for this customer, optional.'),
      dry_run: dryRun,
    }),
    outputSchema: previewOut,
    annotations: annotationsWrite('Create a customer', false),
    async prepare(args) {
      const all = await scanAll(client, '/v1/admin/customers', 'customers');
      const dups = all.items.filter((c) => c.name.toLowerCase() === args.name.toLowerCase() || (args.external_id && c.external_id === args.external_id));
      const lines = [`Create a customer named ${q(args.name)}${args.external_id ? ` (your id ${q(args.external_id)})` : ''}.`, 'Test mode only. Adds one customer and one change-log row.'];
      const warnings = dups.map((d) => `A customer ${q(d.name)} already exists (id ${d.id}). Use it with create_plan instead if it is the same one.`);
      return { facts: { dups: dups.map((d) => d.id).sort() }, lines, warnings, wouldCall: 'POST /v1/admin/customers', call: { method: 'POST', path: '/v1/admin/customers', body: { name: args.name, ...(args.external_id ? { external_id: args.external_id } : {}) } } };
    },
    async finish(args, prep, api) {
      const c = api.json;
      return result({
        done: true,
        customer: { id: c.id, name: c.name, external_id: c.external_id ?? null, cap_alert_emails: c.cap_alert_emails, created_at: c.created_at },
        request_id: api.requestId,
        next_steps: [`create_plan with customer_id ${c.id}.`],
      }, `Created customer ${q(c.name)} (id ${c.id}).`);
    },
  };

  // ---- create_plan --------------------------------------------------------------------------------------------------
  const create_plan = {
    name: 'create_plan',
    kind: 'write',
    thing: 'plan',
    scopes: ['plans:write'],
    title: 'Create a plan',
    description: 'Create a plan for one tool. It starts in shadow by default, so nothing is denied until someone switches it to enforce; recommend shadow first. The period can\'t be changed later. Preview, then the person accepts. Side effect: one plan and one audit row. Needs plans:write. Next: create_key on this plan.',
    inputSchema: z.strictObject({
      name: z.string().min(1).max(100),
      customer_id: id.optional().describe('Omit for a plan shared by all customers.'),
      tool: z.string().max(200).default('*').describe('Tool name this plan limits, or * for any tool.'),
      max_allows: z.number().int().min(0).max(1_000_000_000),
      period: z.enum(['month', 'day', 'minute']).default('month'),
      mode: z.enum(['shadow', 'enforce']).default('shadow'),
      dry_run: dryRun,
    }),
    outputSchema: previewOut,
    annotations: annotationsWrite('Create a plan', false),
    async prepare(args) {
      const customer = args.customer_id ? await getCustomer(client, args.customer_id) : null;
      const all = await scanAll(client, '/v1/admin/plans', 'plans');
      const dups = all.items.filter((p) => p.name.toLowerCase() === args.name.toLowerCase() && (p.customer_id ?? null) === (args.customer_id ?? null));
      const lines = [
        `Create plan ${q(args.name)} for ${customer ? `customer ${q(customer.name)}` : 'all customers (a shared plan)'}.`,
        `Limits tool ${args.tool === '*' ? '* (any tool)' : `${q(args.tool)}`} to ${args.max_allows} allowed calls per ${args.period}.`,
        args.mode === 'shadow' ? 'Mode: shadow. Calls over the cap are recorded as would-denies but still run; nothing is denied.' : 'Mode: enforce. Calls over the cap are DENIED.',
        'Adds one plan and one change-log row. The period can\'t be changed later.',
      ];
      const warnings = dups.map((d) => `A plan named ${q(d.name)} already exists for this customer (id ${d.id}).`);
      if (args.mode === 'enforce') warnings.push('This plan starts in enforce mode; shadow first is the usual advice.');
      return {
        facts: { customer: customer ? { id: customer.id, name: customer.name } : null, dups: dups.map((d) => d.id).sort() },
        lines, warnings, wouldCall: 'POST /v1/admin/plans',
        call: { method: 'POST', path: '/v1/admin/plans', body: { name: args.name, tool: args.tool, max_allows: args.max_allows, period: args.period, mode: args.mode, ...(args.customer_id ? { customer_id: args.customer_id } : {}) } },
      };
    },
    async finish(args, prep, api) {
      const p = api.json;
      return result({
        done: true, plan: planView(p), request_id: api.requestId,
        next_steps: [p.customer_id ? `create_key with customer_id ${p.customer_id} and plan_id ${p.id}.` : `create_key with plan_id ${p.id} (and the customer_id it is for).`],
      }, `Created plan ${q(p.name)} (id ${p.id}): ${capWords(p)}, mode ${p.mode}.`);
    },
  };

  // ---- set_cap ------------------------------------------------------------------------------------------------------
  const set_cap = {
    name: 'set_cap',
    kind: 'write',
    thing: 'plan',
    scopes: ['plans:write'],
    title: 'Change a plan\'s cap',
    description: 'Change a plan\'s cap (max_allows) and nothing else. The preview shows old → new, how many test keys are on the plan, and warns if a key has already used more than the new cap (its next calls are denied until the period resets). Applies from the next call. Refused if a live key is on the plan. Needs plans:write. Next: get_key_usage to confirm.',
    inputSchema: z.strictObject({ plan_id: id, max_allows: z.number().int().min(0).max(1_000_000_000), dry_run: dryRun }),
    outputSchema: previewOut,
    annotations: annotationsWrite('Change a plan\'s cap', true),
    async prepare(args) {
      const plan = await getPlan(client, args.plan_id);
      if (plan.max_allows === args.max_allows) {
        throw new ToolFailure('invalid_input', { message: `Plan ${q(plan.name)} already has a cap of ${plan.max_allows}.`, fix: 'Nothing to change. Pick a different max_allows.' });
      }
      const keys = await keysOnPlan(client, plan.id);
      const over = keys.filter((k) => k.usage && k.usage.key && k.usage.key.used > args.max_allows);
      const lines = [
        `Change the cap on plan ${q(plan.name)} from ${plan.max_allows} to ${args.max_allows} allowed calls per ${plan.period}. Nothing else changes.`,
        `${plural(keys.length, 'test key')} on this plan. Applies from the next call. Mode is ${plan.mode}${plan.mode === 'enforce' ? ': calls over the cap are denied' : ': nothing is denied, over-cap calls are only recorded'}.`,
      ];
      const warnings = over.map((k) => `Key ${q(k.label)} has already used ${k.usage.key.used}, more than the new cap ${args.max_allows}${plan.mode === 'enforce' ? ': its next calls are denied until the period resets' : ' (would-denies in shadow mode)'}.`);
      return {
        facts: { plan: { id: plan.id, name: plan.name, max_allows: plan.max_allows, mode: plan.mode, period: plan.period }, keys: keys.map((k) => k.id).sort() },
        lines, warnings, wouldCall: `PATCH /v1/admin/plans/${plan.id}`, plan,
        call: { method: 'PATCH', path: `/v1/admin/plans/${plan.id}`, body: { max_allows: args.max_allows } },
      };
    },
    async finish(args, prep, api) {
      const p = api.json;
      return result({
        done: true, plan: planView(p), previous_max_allows: prep.plan.max_allows, request_id: api.requestId,
        next_steps: [`get_key_usage with plan_id ${p.id} to confirm the new cap.`],
      }, `Changed the cap on plan ${q(p.name)} from ${prep.plan.max_allows} to ${p.max_allows}.`);
    },
  };

  // ---- set_mode -----------------------------------------------------------------------------------------------------
  const set_mode = {
    name: 'set_mode',
    kind: 'write',
    thing: 'plan',
    scopes: ['plans:mode'],
    title: 'Switch a plan between shadow and enforce',
    description: 'Switch a plan between shadow (record would-denies, deny nothing) and enforce (deny over cap). Applies from the next call. The preview includes this period\'s would-deny count; check list_decisions first. Refused if a live key is on the plan. Needs plans:mode (plans:write is not enough).',
    inputSchema: z.strictObject({ plan_id: id, mode: z.enum(['shadow', 'enforce']), dry_run: dryRun }),
    outputSchema: previewOut,
    annotations: annotationsWrite('Switch a plan between shadow and enforce', true),
    async prepare(args) {
      const plan = await getPlan(client, args.plan_id);
      if (plan.mode === args.mode) {
        throw new ToolFailure('invalid_input', { message: `Plan ${q(plan.name)} is already in ${plan.mode} mode.`, fix: 'Nothing to change.' });
      }
      const keys = await keysOnPlan(client, plan.id);
      const lines = [];
      const warnings = [];
      if (args.mode === 'enforce') {
        const starts = keys.map((k) => k.usage && k.usage.key && k.usage.key.period_start).filter(Boolean).sort();
        let would = null;
        if (starts[0]) {
          const res = await client.get('/v1/admin/decisions', { would_deny: 'true', plan_id: plan.id, since: starts[0], limit: 100 });
          would = Array.isArray(res.json.decisions) ? res.json.decisions.length : null;
        }
        const atCap = keys.filter((k) => k.usage && k.usage.key && k.usage.key.cap !== null && k.usage.key.used >= k.usage.key.cap);
        lines.push(`Switch plan ${q(plan.name)} from shadow to ENFORCE. From the next call, calls over the cap of ${plan.max_allows} per ${plan.period} are DENIED.`);
        lines.push(`${plural(keys.length, 'test key')} on this plan.${would === null ? '' : ` This period so far: ${would >= 100 ? '100 or more' : would} ${would === 1 ? 'would-deny' : 'would-denies'} recorded (calls that would have been denied).`}`);
        if (atCap.length) warnings.push(`${plural(atCap.length, 'key')} already at or over the cap: their next calls are denied right away.`);
        if (would === null) warnings.push('Could not count this period\'s would-denies (no key has usage yet).');
      } else {
        lines.push(`Switch plan ${q(plan.name)} from enforce to shadow. Calls over the cap are still recorded as would-denies but are no longer denied.`);
        lines.push(`${plural(keys.length, 'test key')} on this plan.`);
      }
      return {
        facts: { plan: { id: plan.id, name: plan.name, max_allows: plan.max_allows, mode: plan.mode, period: plan.period }, keys: keys.map((k) => k.id).sort() },
        lines, warnings, wouldCall: `POST /v1/admin/plans/${plan.id}/mode`, plan,
        call: { method: 'POST', path: `/v1/admin/plans/${plan.id}/mode`, body: { mode: args.mode } },
      };
    },
    async finish(args, prep, api) {
      const p = api.json;
      return result({
        done: true, plan: planView(p), previous_mode: prep.plan.mode, changed: p.changed !== false, request_id: api.requestId,
        next_steps: [p.mode === 'enforce' ? `get_key_usage with plan_id ${p.id}; list_decisions with would_deny_only false, decision deny and mode enforce to see enforced denies.` : `list_decisions with plan_id ${p.id} to watch would-denies.`],
      }, `Plan ${q(p.name)} is now in ${p.mode} mode (was ${prep.plan.mode}).`);
    },
  };

  // ---- create_key / rotate_key (option C) ---------------------------------------------------------------------------
  async function secretToFile(envPlan, secret, { mode, keyPrefix, keyId }) {
    try {
      writeSecret(envPlan, secret, { cwd: config.cwd, mode, keyPrefix });
    } catch (e) {
      const code = e instanceof ToolFailure ? e.code : 'env_write_failed';
      throw new ToolFailure(code === 'env_write_failed' ? 'env_write_failed' : code, {
        message: mode === 'create'
          ? 'The key was created but its env file could not be written. The secret was discarded and is never shown.'
          : 'The key was rotated but its env file could not be written. The new secret was discarded and is never shown.',
        fix: mode === 'create'
          ? 'Fix the path or permissions, then call rotate_key on this key id to get a new key into a file, or revoke it in the console. The secret was not shown.'
          : 'Fix the path or permissions, then call rotate_key again on the new key id, or revoke it in the console. The secret was not shown.',
        extra: { key_id: keyId },
      });
    }
  }

  const keyResult = async ({ envPlan, key, secret, mode, extra = {}, summary }) => {
    const git = await checkGitignore(envPlan.path);
    const warning = gitignoreWarning(git);
    const hint = sdkHintFor(envPlan.varName);
    const masked = `${key.key_prefix ? key.key_prefix.slice(0, 9) : 'ord_test_'}…${secret.slice(-4)}`;
    const warnings = warning ? [warning] : [];
    return result({
      done: true,
      key_id: key.id,
      label: key.label,
      masked_key: masked,
      env_file: envPlan.rel,
      env_var: envPlan.varName,
      sdk_hint: hint,
      gitignore_covered: git.covered,
      warnings,
      console_url: `${config.consoleUrl}/keys`,
      customer_id: key.customer_id,
      plan_id: key.plan_id,
      ...extra,
      next_steps: [
        `Run the integration's own code with ${q(envPlan.rel)} loaded to make a first decide call. Do not read the file into chat, print it, or commit it.`,
        `get_key_usage with key_id ${key.id} to see it count.`,
      ],
    }, summary(masked));
  };

  const create_key = {
    name: 'create_key',
    kind: 'write',
    thing: 'key',
    scopes: ['keys:write'],
    title: 'Create a test key',
    description: 'Create one test agent key (ord_test_) for a customer and plan, after the person accepts. The secret is written as ORDAINER_KEY (the variable the Ordainer SDKs read with no configuration), or ORDAINER_KEY_<LABEL> if you pass env_label for a second key, to a local env file readable only by the user, and is never shown to you: you get the file path, the masked key (ord_test_…last4) and the key id, plus a console link. If the file already has that variable, nothing is created: pass env_label or name a new file with env_file, and say so to the user. If the file can\'t be written, nothing is created and the secret is never shown instead. If the file isn\'t covered by .gitignore, the result warns you; tell the user before anything is committed. Do not read the file into chat, print it, or commit it. Test keys only; never creates live or admin keys. Needs keys:write. Next: run the integration\'s own code with that file loaded to make a first decide call.',
    inputSchema: z.strictObject({
      label: z.string().min(1).max(100).describe('Name of the integration, e.g. email-send.'),
      customer_id: id,
      plan_id: id,
      env_file: z.string().max(300).optional().describe('Env file to write the key into, relative to the server\'s working folder. Default: .env. If that file already has the variable, the call refuses; name a new file (e.g. .env.email-send) or pass env_label.'),
      env_label: z.string().max(60).optional().describe('Optional. Write ORDAINER_KEY_<LABEL> instead of ORDAINER_KEY, for a second key in the same file. The SDKs then need the variable passed explicitly; the result says how.'),
      dry_run: dryRun,
    }),
    outputSchema: previewOut,
    annotations: annotationsWrite('Create a test key', false),
    precheck(args) {
      planEnvTarget({ cwd: config.cwd, envFile: args.env_file, envLabel: args.env_label, mode: 'create' });
    },
    async prepare(args) {
      const envPlan = planEnvTarget({ cwd: config.cwd, envFile: args.env_file, envLabel: args.env_label, mode: 'create' });
      const customer = await getCustomer(client, args.customer_id);
      const plan = await getPlan(client, args.plan_id);
      if (plan.customer_id && plan.customer_id !== args.customer_id) {
        throw new ToolFailure('invalid_input', { message: `Plan ${q(plan.name)} belongs to a different customer.`, fix: 'Use a plan for this customer, or a shared plan (list_plans).', next_tool: 'list_plans' });
      }
      const git = await checkGitignore(envPlan.path);
      const lines = [
        `Create a test key ${q(args.label)} for customer ${q(customer.name)} on plan ${q(plan.name)} (${capWords(plan)}, mode ${plan.mode}).`,
        `The secret is written to ${q(envPlan.rel)} as ${envPlan.varName} (readable only by you, mode 0600). It is never shown in this chat.`,
        'Test keys only. Adds one key and one change-log row.',
      ];
      const w = gitignoreWarning(git);
      return {
        facts: { customer: { id: customer.id, name: customer.name }, plan: { id: plan.id, name: plan.name, max_allows: plan.max_allows, mode: plan.mode }, env: { rel: envPlan.rel, varName: envPlan.varName, existed: envPlan.existed }, label: args.label },
        lines, warnings: w ? [w] : [], wouldCall: 'POST /v1/admin/keys', envPlan,
        call: { method: 'POST', path: '/v1/admin/keys', body: { label: args.label, customer_id: args.customer_id, plan_id: args.plan_id } },
      };
    },
    async preflight(args, prep) {
      planEnvTarget({ cwd: config.cwd, envFile: args.env_file, envLabel: args.env_label, mode: 'create' });
    },
    async finish(args, prep, api) {
      const key = api.json;
      let secret = key.secret;
      if (typeof secret !== 'string' || !secret) {
        throw new ToolFailure('env_write_failed', { message: 'The key exists but its secret was not returned, so there is nothing to write.', fix: 'Call rotate_key on this key id to get a new key into a file.', extra: { key_id: key.id } });
      }
      app.redact.add(secret);
      await secretToFile(prep.envPlan, secret, { mode: 'create', keyPrefix: null, keyId: key.id });
      const out = await keyResult({ envPlan: prep.envPlan, key, secret, mode: 'create', extra: { request_id: api.requestId }, summary: (m) => `Created test key ${q(key.label)} (id ${key.id}, ${m}). The secret is in ${q(prep.envPlan.rel)} as ${prep.envPlan.varName}; it was not shown.` });
      secret = null;
      return out;
    },
  };

  const rotate_key = {
    name: 'rotate_key',
    kind: 'write',
    thing: 'key',
    scopes: ['keys:write', 'keys:revoke'],
    title: 'Rotate a test key',
    description: 'Replace one test key in a single step, after the person accepts. The new key keeps the customer, plan, label and all per-key limits (rate, in-flight, queued, session limit); the old key stops working immediately, with no grace period. The new secret goes to the env file as ORDAINER_KEY, never to you; you get the file path, the masked key and the key id, plus a .gitignore warning if needed. If the file holds a different key or can\'t be written, nothing is rotated and the secret is never shown instead. Use after a leak, or if a create result was lost. Test keys only; never rotates admin or live keys. Needs keys:write and keys:revoke.',
    inputSchema: z.strictObject({
      key_id: id,
      env_file: z.string().max(300).optional().describe('Env file holding this key\'s ORDAINER_KEY. Default: .env. Its line is replaced only if it holds the key being rotated; otherwise the call refuses. Name a new file to write there instead.'),
      dry_run: dryRun,
    }),
    outputSchema: previewOut,
    annotations: annotationsWrite('Rotate a test key', true),
    precheck(args) {
      planEnvTarget({ cwd: config.cwd, envFile: args.env_file, mode: 'rotate', shapeOnly: true });
    },
    async prepare(args) {
      let key;
      try {
        key = (await client.get(`/v1/admin/keys/${args.key_id}`)).json;
      } catch (e) {
        throw notFound(e, 'key');
      }
      if (key.environment !== 'test') throw ToolFailure.fromMapped(mapApiError(new ApiError({ kind: 'http', status: 404, code: 'not_found' }), { thing: 'key' }));
      if (key.revoked_at) throw new ToolFailure('invalid_input', { message: `Key ${q(key.label)} is already revoked.`, fix: 'A revoked key can\'t be rotated. Create a new key with create_key.', next_tool: 'create_key' });
      const envPlan = planEnvTarget({ cwd: config.cwd, envFile: args.env_file, mode: 'rotate', keyPrefix: key.key_prefix });
      const git = await checkGitignore(envPlan.path);
      const limits = [key.rate_per_sec != null && `rate ${key.rate_per_sec}/s`, key.max_in_flight != null && `in-flight ${key.max_in_flight}`, key.max_queued != null && `queued ${key.max_queued}`, key.session_limit != null && `session limit ${key.session_limit}`].filter(Boolean);
      const lines = [
        `Rotate test key ${q(key.label)} (${key.key_prefix}…). The old key stops working IMMEDIATELY (no grace period).`,
        `A new key keeps the same customer, plan, label${limits.length ? ` and limits (${limits.join(', ')})` : ' and per-key limits'}.`,
        envPlan.replaceLine !== null ? `The new secret replaces the line for ${envPlan.varName} in ${q(envPlan.rel)}; it is never shown in this chat.` : `The new secret is written to ${q(envPlan.rel)} as ${envPlan.varName}; it is never shown in this chat.`,
        'Adds one change-log row. Anything still using the old key will fail until it loads the new one.',
      ];
      const w = gitignoreWarning(git);
      return {
        facts: { key: { id: key.id, label: key.label, prefix: key.key_prefix, plan_id: key.plan_id, customer_id: key.customer_id, rate_per_sec: key.rate_per_sec ?? null, max_in_flight: key.max_in_flight ?? null, max_queued: key.max_queued ?? null, session_limit: key.session_limit ?? null }, env: { rel: envPlan.rel, varName: envPlan.varName, replace: envPlan.replaceLine !== null } },
        lines, warnings: w ? [w] : [], wouldCall: `POST /v1/admin/keys/${key.id}/rotate`, envPlan, key,
        call: { method: 'POST', path: `/v1/admin/keys/${key.id}/rotate`, body: {} },
      };
    },
    async preflight(args, prep) {
      planEnvTarget({ cwd: config.cwd, envFile: args.env_file, mode: 'rotate', keyPrefix: prep.key.key_prefix });
    },
    async finish(args, prep, api) {
      const fresh = api.json;
      let secret = fresh.secret;
      if (typeof secret !== 'string' || !secret) {
        throw new ToolFailure('env_write_failed', { message: 'The key was rotated but its secret was not returned, so there is nothing to write.', fix: 'Call rotate_key on the new key id to get a new key into a file.', extra: { key_id: fresh.id } });
      }
      app.redact.add(secret);
      await secretToFile(prep.envPlan, secret, { mode: 'rotate', keyPrefix: prep.key.key_prefix, keyId: fresh.id });
      const out = await keyResult({ envPlan: prep.envPlan, key: fresh, secret, mode: 'rotate', extra: { old_key_id: fresh.old_key_id || prep.key.id, request_id: api.requestId }, summary: (m) => `Rotated test key ${q(fresh.label)}: new key ${fresh.id} (${m}); the old key ${fresh.old_key_id || prep.key.id} no longer works. The secret is in ${q(prep.envPlan.rel)} as ${prep.envPlan.varName}; it was not shown.` });
      secret = null;
      return out;
    },
  };

  const defs = [create_customer, create_plan, set_cap, set_mode, create_key, rotate_key];
  for (const d of defs) d.handler = makeHandler(d);
  return defs;
}

export { maskSecret };
