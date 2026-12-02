// Prompts (chosen by the person, never called by the model). Text only: no account data, no secrets.
import * as z from 'zod/v4';

const user = (text) => ({ messages: [{ role: 'user', content: { type: 'text', text } }] });

export function registerPrompts(server) {
  server.registerPrompt(
    'onboard_integration',
    {
      title: 'Onboard an integration',
      description: 'Set up a customer, a shadow plan and a test key for one integration, with a preview and accept at each step.',
      argsSchema: z.object({
        integration: z.string().min(1).max(100).describe('What the integration is called, e.g. "email sending".'),
        monthly_cap: z.string().max(12).optional().describe('Allowed calls per month, e.g. 1000.'),
      }),
    },
    ({ integration, monthly_cap }) => user(
      `Set up Ordainer for my integration "${integration}" in shadow mode${monthly_cap ? ` at ${monthly_cap} allowed calls a month` : ''}.\n`
      + '1. Read list_customers and list_plans first so nothing is duplicated.\n'
      + '2. Use create_customer, then create_plan (shadow), then create_key. Each shows me a preview; I accept each one myself.\n'
      + '3. The key goes to a local env file and is never shown to you. Do not read the file. Tell me where it is and whether .gitignore covers it.\n'
      + '4. Finish by telling me the one next step: run the integration with that file loaded.',
    ),
  );
  server.registerPrompt(
    'shadow_to_enforce_review',
    {
      title: 'Review before switching to enforce',
      description: 'Read the would-denies for a plan and say whether switching to enforce is safe, before changing anything.',
      argsSchema: z.object({ plan: z.string().min(1).max(200).describe('The plan name or id.') }),
    },
    ({ plan }) => user(
      `Is it safe to switch plan "${plan}" from shadow to enforce?\n`
      + '1. Find the plan with list_plans. Use list_decisions for that plan with the default (would-denies only) and summarise who would have been denied, for which tool, and how often.\n'
      + '2. Check get_key_usage for the keys on the plan if any are near the cap.\n'
      + '3. Give me a plain recommendation. Only if I ask, call set_mode; I will see a preview and accept it myself.',
    ),
  );
  server.registerPrompt(
    'investigate_deny',
    {
      title: 'Investigate a denied call',
      description: 'Explain why one call was denied, from its request_id.',
      argsSchema: z.object({ request_id: z.string().min(1).max(80).describe('The request_id of the decision, e.g. req_...') }),
    },
    ({ request_id }) => user(
      `Why was request ${request_id} denied?\n`
      + '1. Call list_decisions with that request_id (it ignores the would-deny filter).\n'
      + '2. Say in plain words what the reason means, whether it was enforced or only a shadow would-deny, and how far the key was from its cap.\n'
      + '3. Call list_changes for that plan around the same time and mention any cap or mode change that explains it. Change nothing.',
    ),
  );
}
