// LingCore model selections travel separately from conversation messages.
export function createModelPicker({ send, onChange, onError }) {
  const root = document.getElementById("model-picker");
  const model = document.getElementById("profile-model");
  const effort = document.getElementById("profile-effort");
  const detail = document.getElementById("model-detail");
  let state = null;
  let pending = false;
  let disabled = true;

  const zh = () => document.documentElement.lang.startsWith("zh");
  function render() {
    root.hidden = !state;
    if (!state) return;
    const modelLabel = zh() ? "模型" : "Model";
    const effortLabel = zh() ? "推理强度" : "Reasoning effort";
    model.setAttribute("aria-label", modelLabel);
    effort.setAttribute("aria-label", effortLabel);
    model.title = modelLabel;
    effort.title = effortLabel;
    model.replaceChildren(...state.names.map((key) => new Option(key, key)));
    effort.replaceChildren(...state.efforts.map((key) => new Option(key, key)));
    model.value = state.name;
    model.hidden = state.names.length < 2;
    effort.hidden = !state.efforts.length;
    if (state.effort) effort.value = state.effort;
    detail.textContent = pending ? (zh() ? "切换中…" : "Switching…") : state.model;
    detail.title = state.backend + " · " + state.model;
    lock(disabled);
  }

  function lock(value) {
    disabled = value;
    effort.disabled = model.disabled = disabled || pending;
    root.setAttribute("aria-busy", String(pending));
  }

  function select(changed) {
    if (!state || disabled || pending) return;
    const name = model.value || state.name;
    if (changed) {
      const message = zh()
        ? "切换至 " + name + " 后，保留的对话、附件、工具结果与个人记忆可能会发送给另一家模型提供商。继续吗？"
        : "Switch to " + name + "? Retained messages, attachments, tool results and profile memory may be sent to another provider.";
      if (!window.confirm(message)) {
        render();
        return;
      }
    }
    pending = send({
      type: "select_model", name,
      effort: changed ? null : effort.value,
      confirm_history: changed,
    });
    render();
    onChange();
  }

  model.addEventListener("change", () => select(true));
  effort.addEventListener("change", () => select(false));
  return {
    get pending() { return pending; },
    lock,
    render,
    update(next, error) {
      state = next;
      pending = false;
      render();
      if (error) onError(error);
    },
  };
}
