import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export interface Config {
  toolMode?: 'strict' | 'full';
  leads?: Record<string, string>;
  leadThinkingLevels?: Record<string, 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'>;
  defaultLead?: string;
  roles?: string[];
  excludeByLead?: Record<string, string[]>;
  blockedRoles?: string[];
  enforceInNormalMode?: boolean;
  resumePins?: Record<string, { model: string; thinking?: string }>;
  escalation?: { role: string; categories: string[]; blockerCategory?: string; priorRoles: string[] };
  instructionsFile?: string;
  fullInstructionsFile?: string;
  planning?: { skillFile: string; templateFile?: string };
}

type ObjectValue = Record<string, unknown>;
function object(value: unknown, name: string): ObjectValue {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be an object`);
  return value as ObjectValue;
}
function string(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} must be a nonempty string`);
  return value;
}
function strings(value: unknown, name: string, nonempty = false): string[] {
  if (!Array.isArray(value) || (nonempty && !value.length)) throw new Error(`${name} must be ${nonempty ? 'a nonempty' : 'an'} array`);
  return value.map((item: unknown, index: number) => string(item, `${name}[${index}]`));
}
function model(value: unknown, name: string): string {
  const result = string(value, name);
  if (!/^[^\s/]+\/[^\s/]+(?:\/[^\s/]+)*$/.test(result)) throw new Error(`${name} must be provider/model`);
  return result;
}
function alias(value: string, name: string): string {
  if (!/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(value)) throw new Error(`${name} must be a lowercase alias`);
  return value;
}
function entries<T>(value: unknown, name: string, parse: (value: unknown, key: string) => T): Record<string, T> {
  return Object.fromEntries(Object.entries(object(value, name)).map(([key, item]) => [key, parse(item, key)]));
}

export function parseConfig(raw: unknown): Config {
  const input = object(raw, 'config');
  const config: Config = {};
  if (input.toolMode !== undefined) {
    if (input.toolMode !== 'strict' && input.toolMode !== 'full') throw new Error('toolMode must be "strict" or "full"');
    config.toolMode = input.toolMode;
  }
  if (input.leads !== undefined) config.leads = entries(input.leads, 'leads', (v, k) => model(v, `leads.${alias(k, 'lead alias')}`));
  if (input.leadThinkingLevels !== undefined) config.leadThinkingLevels = entries(input.leadThinkingLevels, 'leadThinkingLevels', (v, k) => {
    alias(k, 'leadThinkingLevels key');
    if (!Object.hasOwn(config.leads ?? {}, k)) throw new Error(`leadThinkingLevels.${k} must name a lead`);
    if (typeof v !== 'string' || !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(v)) throw new Error(`leadThinkingLevels.${k} must be a Pi thinking level`);
    return v as NonNullable<Config['leadThinkingLevels']>[string];
  });
  if (input.defaultLead !== undefined) {
    config.defaultLead = alias(string(input.defaultLead, 'defaultLead'), 'defaultLead');
    if (!Object.hasOwn(config.leads ?? {}, config.defaultLead)) throw new Error('defaultLead must name a lead');
  }
  if (input.roles !== undefined) config.roles = strings(input.roles, 'roles', true);
  if (input.excludeByLead !== undefined) config.excludeByLead = entries(input.excludeByLead, 'excludeByLead', (v, k) => {
    alias(k, 'excludeByLead key');
    if (!Object.hasOwn(config.leads ?? {}, k)) throw new Error(`excludeByLead.${k} must name a lead`);
    return strings(v, `excludeByLead.${k}`);
  });
  if (input.blockedRoles !== undefined) config.blockedRoles = strings(input.blockedRoles, 'blockedRoles');
  if (input.enforceInNormalMode !== undefined) {
    if (typeof input.enforceInNormalMode !== 'boolean') throw new Error('enforceInNormalMode must be a boolean');
    config.enforceInNormalMode = input.enforceInNormalMode;
  }
  if (input.resumePins !== undefined) config.resumePins = entries(input.resumePins, 'resumePins', (v, k) => {
    const pin = object(v, `resumePins.${k}`);
    const result: { model: string; thinking?: string } = { model: string(pin.model, `resumePins.${k}.model`) };
    if (pin.thinking !== undefined) result.thinking = string(pin.thinking, `resumePins.${k}.thinking`);
    return result;
  });
  if (input.escalation !== undefined) {
    const e = object(input.escalation, 'escalation');
    const categories = strings(e.categories, 'escalation.categories');
    if (categories.some(category => !/^[a-zA-Z0-9-]+$/.test(category))) throw new Error('escalation.categories must contain only letters, digits and hyphens');
    const result: NonNullable<Config['escalation']> = { role: string(e.role, 'escalation.role'), categories, priorRoles: strings(e.priorRoles, 'escalation.priorRoles', true) };
    if (e.blockerCategory !== undefined) {
      result.blockerCategory = string(e.blockerCategory, 'escalation.blockerCategory');
      if (!categories.includes(result.blockerCategory)) throw new Error('blockerCategory must be one of escalation.categories');
    }
    config.escalation = result;
  }
  if (input.instructionsFile !== undefined) config.instructionsFile = string(input.instructionsFile, 'instructionsFile');
  if (input.fullInstructionsFile !== undefined) config.fullInstructionsFile = string(input.fullInstructionsFile, 'fullInstructionsFile');
  if (input.planning !== undefined) {
    const p = object(input.planning, 'planning');
    config.planning = { skillFile: string(p.skillFile, 'planning.skillFile') };
    if (p.templateFile !== undefined) config.planning.templateFile = string(p.templateFile, 'planning.templateFile');
  }
  return config;
}

/** Read only supervisor-mode.json; undefined means the file was missing. */
export function loadConfig(agentDir: string): Config | undefined {
  let contents: string;
  try {
    contents = readFileSync(join(agentDir, 'supervisor-mode.json'), 'utf8');
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const config = parseConfig(JSON.parse(contents) as unknown);
  const path = (value: string): string => {
    if (value === '~') return homedir();
    if (value.startsWith('~/')) return join(homedir(), value.slice(2));
    return isAbsolute(value) ? value : resolve(agentDir, value);
  };
  if (config.instructionsFile !== undefined) config.instructionsFile = path(config.instructionsFile);
  if (config.fullInstructionsFile !== undefined) config.fullInstructionsFile = path(config.fullInstructionsFile);
  if (config.planning) {
    config.planning.skillFile = path(config.planning.skillFile);
    if (config.planning.templateFile !== undefined) config.planning.templateFile = path(config.planning.templateFile);
  }
  return config;
}
