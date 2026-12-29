// Only display data from the current viewer belongs on a phone. Credentials,
// endpoints and the full catalog stay with LingCore on the computer.
export type ModelPicker = {
  choices?: ModelOption[];
  names: string[];
  name: string;
  model: string;
  backend: string;
  efforts: string[];
  effort: string | null;
};

const statusLabels = {
  ready: 'Configured',
  missing_key: 'API key needed',
  sign_in: 'Sign in to ChatGPT',
  invalid: 'Check configuration',
  changed: 'Saved model changed',
};
export type ModelOption = {
  name: string;
  model?: string;
  provider?: string;
  backend: string | null;
  status: keyof typeof statusLabels;
};

export function destination(option: ModelOption) {
  return [...new Set([option.name, option.model, option.provider || option.backend].filter(Boolean))].join(' · ');
}

export function optionLabel(option: ModelOption) {
  return statusLabels[option.status];
}

// Project only display data, including on the setup screen before a hello.
export function readChoices(value: unknown): ModelOption[] {
  if (!Array.isArray(value)) return [];
  const result: ModelOption[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') return [];
    const { name, backend, model, status, provider } = item;
    if (
      !options([name]) ||
      (backend !== null && !options([backend])) ||
      typeof status !== 'string' ||
      !Object.hasOwn(statusLabels, status)
    )
      return [];
    const safe = typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(model);
    result.push({
      name,
      backend,
      status: status as ModelOption['status'],
      ...(safe ? { model } : {}),
      ...(['OpenAI','Anthropic','ChatGPT','DeepSeek','Google','OpenRouter','Host client','Custom endpoint'].includes(provider) ? { provider } : {}),
    });
  }
  return options(result.map((o) => o.name)) ? result : [];
}

function options(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) => typeof item === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(item),
    ) &&
    new Set(value).size === value.length
  );
}

export function readPicker(value: unknown): ModelPicker | undefined {
  if (!value || typeof value !== 'object') return;
  const { names, name, model, backend, efforts, effort, choices } = value as Partial<ModelPicker>;
  if (
    !options(names) ||
    typeof name !== 'string' ||
    !names.includes(name) ||
    !model ||
    typeof model !== 'string' ||
    !backend ||
    typeof backend !== 'string' ||
    !options(efforts) ||
    effort === undefined ||
    (efforts.length
      ? typeof effort !== 'string' || !efforts.includes(effort)
      : effort !== null) ||
    (names.length < 2 && efforts.length < 2)
  )
    return;
  const result: ModelPicker = { names, name, model, backend, efforts, effort };
  if (choices !== undefined) {
    const items = readChoices(choices);
    if (items.length !== names.length || items.some((item, i) => item.name !== names[i])) return;
    result.choices = items;
  }
  return result;
}

export type ModelChange =
  { kind: 'model'; name: string; confirmed: true } | { kind: 'effort'; level: string };

// Keep commands out of user messages and the upload/receipt queue. A model
// switch restores that model's own last effort, never the previous model's.
export function modelRequest(picker: ModelPicker, change: ModelChange) {
  if (change.kind === 'model') {
    if (
      change.confirmed !== true ||
      change.name === picker.name ||
      (picker.choices &&
        !picker.choices.some((c) => c.name === change.name && c.status === 'ready')) ||
      !picker.names.includes(change.name)
    )
      return;
    return { type: 'select_model', name: change.name, effort: null, confirm_history: true };
  }
  if (
    change.kind !== 'effort' ||
    change.level === picker.effort ||
    !picker.efforts.includes(change.level)
  )
    return;
  return {
    type: 'select_model',
    name: picker.name,
    effort: change.level,
    confirm_history: false,
  };
}
