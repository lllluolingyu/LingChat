// Only display data from the current viewer belongs on a phone. Credentials,
// endpoints and the full catalog stay with LingCore on the computer.
export type ModelPicker = {
  names: string[];
  name: string;
  model: string;
  backend: string;
  efforts: string[];
  effort: string | null;
};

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
  const { names, name, model, backend, efforts, effort } = value as Partial<ModelPicker>;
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
  return { names, name, model, backend, efforts, effort };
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
