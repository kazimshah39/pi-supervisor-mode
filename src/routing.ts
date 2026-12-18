import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Config } from './config.ts';

type RecordEntry = { id: string; type: string; status: string; result?: string };
type Launch = { agentId: string; modelName?: string; tags?: string[] };

export function escalation(prompt: unknown, config?: Config['escalation']) {
  if (!config || typeof prompt !== 'string') return;
  const line = prompt.indexOf('\n');
  if (line < 0 || !prompt.slice(line + 1).trim()) return;
  const match = /^Escalation: ([\w-]+) \| (none|[\w-]+) \| ([^|\r\n]+?) -> ([^|\r\n]+)$/.exec(prompt.slice(0, line).trim());
  if (!match) return;
  const [, category, prior, action, risk] = match.map(s => s.trim());
  if (!config.categories.includes(category) || [action, risk].some(s => s.length < 8 || s.length > 100 || !/\p{L}/u.test(s)) || action === risk) return;
  return { category, prior: prior === 'none' ? null : prior, reason: action + ' -> ' + risk };
}

function previous(ctx: ExtensionContext, id: string) {
  let record: RecordEntry | undefined;
  let launch: Launch | undefined;
  for (const entry of [...ctx.sessionManager.getBranch()].reverse()) {
    if (!record && entry.type === 'custom' && entry.customType === 'subagents:record') {
      const data = entry.data as RecordEntry;
      if (data?.id === id) record = data;
    }
    if (!launch && entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolName === 'Agent') {
      const details = entry.message.details as Launch;
      if (details?.agentId === id && details.modelName) launch = details;
    }
  }
  return { record, launch };
}

function matchesPin(role: string, launch: Launch | undefined, config: Config) {
  const pin = config.resumePins?.[role];
  if (!pin) return true;
  const display = launch?.modelName?.toLowerCase();
  const model = pin.model.toLowerCase();
  return !!display && (display === model || display === model.slice(model.indexOf('/') + 1)) &&
    (!pin.thinking || !!launch?.tags?.includes('thinking: ' + pin.thinking));
}

export function allowedRole(role: string, config: Config, lead?: string) {
  return !!role && role === role.trim() && !/^(?:plan|planner)$/i.test(role) &&
    (!config.roles || config.roles.includes(role)) &&
    !config.blockedRoles?.some(r => r.toLowerCase() === role.toLowerCase()) &&
    !config.excludeByLead?.[lead ?? '']?.some(r => r.toLowerCase() === role.toLowerCase());
}

export function routingError(args: Record<string, unknown>, ctx: ExtensionContext, config: Config, lead?: string): string | undefined {
  const role = typeof args.subagent_type === 'string' ? args.subagent_type : '';
  if (!allowedRole(role, config, lead)) return 'This role is not allowed. The lead owns planning and delegation.';
  if (args.resume) {
    if (typeof args.resume !== 'string') return 'Resume requires an exact agent ID.';
    const { record, launch } = previous(ctx, args.resume);
    if (!record || record.type !== role) return 'Resume with the exact recorded agent ID and original role on this branch.';
    if (!matchesPin(role, launch, config)) return 'This saved session does not match its configured pin. Start a fresh agent.';
  }
  const policy = config.escalation;
  if (!policy || role.toLowerCase() !== policy.role.toLowerCase()) return;
  if (args.schedule) return 'Escalations require immediate, scoped work.';
  const info = escalation(args.prompt, policy);
  if (!info) return `Use first line Escalation: CATEGORY | PRIOR | ACTION -> RISK, followed by a brief. Categories: ${policy.categories.join(', ')}.`;
  if (!info.prior) {
    if (info.category === policy.blockerCategory) return 'A blocker requires the exact ID of a prior failed assignment.';
    return;
  }
  const { record, launch } = previous(ctx, info.prior);
  if (!record || !policy.priorRoles.includes(record.type) || !['completed', 'error'].includes(record.status) || !matchesPin(record.type, launch, config)) {
    return 'PRIOR must reference a finished eligible assignment on this branch with its configured pin.';
  }
  if (info.category === policy.blockerCategory && (record.status !== 'completed' || !/^\s*(?:\*\*\s*)?(blocked|partial|fail(?:ed)?)\b/i.test(record.result ?? ''))) {
    return 'A blocker requires a completed Blocked, Partial or Fail report.';
  }
}
