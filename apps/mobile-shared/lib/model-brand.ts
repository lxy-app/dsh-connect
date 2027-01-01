import type { MobileModelSelection } from '../types/mobile';

function identifyBrand(value: string) {
  const id = value.trim().toLowerCase();
  if (/^(deep[-_ ]?seek|深度求索)(?![a-z])/.test(id)) return 'deepseek';
  if (/^(kimi|moonshot(?:ai)?|月之暗面)(?![a-z])/.test(id)) return 'kimi';
  if (/^(claude|anthropic)(?![a-z])/.test(id)) return 'claude';
  if (/^gemini(?![a-z])/.test(id)) return 'gemini';
  if (/^(gpt|chatgpt|o[134]|openai)(?![a-z])/.test(id)) return 'openai';
  if (/^(qwen|通义千问)(?![a-z])/.test(id)) return 'qwen';
  return null;
}

// A gateway can serve multiple brands. Prefer the actual model over the provider.
export function modelBrand(selection?: MobileModelSelection, name?: string) {
  if (!selection) return 'cube';
  const id = selection.model.split('/').pop() ?? '';
  return identifyBrand(id) ?? identifyBrand(name ?? '') ?? identifyBrand(selection.provider) ?? 'cube';
}
