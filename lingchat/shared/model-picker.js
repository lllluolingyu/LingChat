// These controls never submit a chat message or reveal credential values.
const zh = () => document.documentElement.lang.startsWith("zh");
const tr = (en, cn) => zh() ? cn : en;

function statusLabel(status) {
  switch (status) {
    case "ready": return tr("Configured", "已配置");
    case "sign_in": return tr("Sign in to ChatGPT", "请登录 ChatGPT");
    case "missing_key": return tr("API key needed", "需要 API 密钥");
    case "changed": return tr("Saved model changed", "已保存的模型已变更");
    default: return tr("Check configuration", "请检查配置");
  }
}

function setupHint(setup) {
  if (setup.destination_reason === "changed") return tr(
    "The saved model destination changed. Check the provider before sharing this conversation.",
    "已保存的模型服务已变更。请在共享此对话前确认服务提供商。",
  );
  if (setup.requires_consent) return setup.destination_reason === "unknown" ? tr(
    "This older chat has no recorded model destination. Check the provider before sharing it.",
    "此旧对话没有记录之前的模型服务。请在共享前确认服务提供商。",
  ) : tr("Check the provider before sharing this conversation.", "请在共享此对话前确认服务提供商。");
  if (!zh()) return setup.hint || "Check the profile on your computer.";
  if (setup.key_env) return "请设置 " + setup.key_env + "。配置目录的 .env 文件优先于系统环境变量，空值也会覆盖系统设置。";
  const problem = setup.choices.find((item) => item.name === setup.unavailable);
  if (problem?.status === "sign_in") {
    const command = setup.hint?.includes("--consent")
      ? "lingcore siwc login --account <client-id> --consent"
      : "lingcore siwc login";
    return "请在电脑上检查 ChatGPT 登录状态与套餐使用授权。登录命令为 " + command + "。";
  }
  if (problem?.status === "changed") return "已保存模型的配置发生了变化。请恢复原配置或选择其他可用模型。";
  if (problem?.status === "invalid") return "请检查模型定义和所需的环境变量。";
  return setup.hint || "请在电脑上检查配置。";
}

function destination(choice) {
  return [...new Set([choice.name, choice.model, choice.provider || choice.backend].filter(Boolean))].join(" · ");
}

function confirmSwitch(name) {
  return window.confirm(tr(
    "Switch to " + name + "? Retained messages, attachments, tool results and profile memory may be sent to another provider.",
    "切换至 " + name + " 后，保留的对话、附件、工具结果与个人记忆可能会发送给另一家模型提供商。继续吗？",
  ));
}

function element(tag, text) {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}

export function createModelPicker({ send, onChange, onError }) {
  const root = document.getElementById("model-picker");
  const model = document.getElementById("profile-model");
  const effort = document.getElementById("profile-effort");
  const detail = document.getElementById("model-detail");
  const panel = element("section", "");
  panel.id = "model-setup";
  panel.setAttribute("aria-labelledby", "setup-heading");
  panel.hidden = true;
  document.getElementById("messages").prepend(panel);
  let setup = null;
  let state = null;
  let pending = false;
  let disabled = true;

  function renderSetup() {
    const heading = element("h2", setup.requires_consent
      ? tr("Confirm where to send this chat", "确认向哪个模型发送此对话")
      : tr("Set up a model", "配置模型"));
    heading.id = "setup-heading";
    heading.tabIndex = -1;
    panel.replaceChildren(heading);
    if (setup.has_history) panel.append(element("p", tr(
      "Your saved conversation is unchanged. Choose a configured model to continue.",
      "已保存的对话保持不变。选择已配置的模型以继续。",
    )));
    panel.append(element("p", setupHint(setup)));
    for (const choice of setup.choices) {
      const option = element("button", "");
      option.type = "button";
      option.disabled = pending || choice.status !== "ready";
      option.append(
        element("span", destination(choice)),
        element("span", choice.status === "ready" ? tr("Use model →", "使用此模型 →") : statusLabel(choice.status)),
      );
      option.addEventListener("click", () => {
        if (!pending && confirmSwitch(destination(choice))) {
          pending = send({ type: "select_model", name: choice.name, confirm_history: true });
          renderSetup();
        }
      });
      panel.append(option);
    }
    panel.append(element("p", tr(
      "After editing .env or YAML, restart the server. After signing in, try again.",
      "更改 .env 或 YAML 后请重启服务。登录后可直接重试。",
    )));
    const retry = element("button", pending ? tr("Checking…", "检查中…") : tr("Try again", "重试"));
    retry.type = "button";
    retry.className = "retry-setup";
    retry.disabled = pending;
    retry.addEventListener("click", () => {
      pending = send({ type: "retry_setup" });
      renderSetup();
    });
    panel.append(retry);
    panel.setAttribute("aria-busy", String(pending));
    heading.focus({ preventScroll: true });
  }

  function render() {
    panel.hidden = !setup;
    document.body.classList.toggle("model-setup", !!setup);
    if (setup) renderSetup();
    root.hidden = !state;
    if (!state) return;
    const modelLabel = tr("Model", "模型");
    const effortLabel = tr("Reasoning effort", "推理强度");
    model.setAttribute("aria-label", modelLabel);
    effort.setAttribute("aria-label", effortLabel);
    model.title = modelLabel;
    effort.title = effortLabel;
    model.replaceChildren(...state.names.map((key) => {
      const choice = state.choices?.find((item) => item.name === key);
      const caption = choice ? key + " · " + statusLabel(choice.status) : key;
      const option = new Option(caption, key);
      if (choice) option.title = destination(choice);
      option.disabled = !!choice && choice.status !== "ready" && key !== state.name;
      return option;
    }));
    effort.replaceChildren(...state.efforts.map((key) => new Option(key, key)));
    model.value = state.name;
    model.hidden = state.names.length < 2;
    effort.hidden = !state.efforts.length;
    if (state.effort) effort.value = state.effort;
    detail.textContent = pending ? tr("Switching…", "切换中…") : state.model;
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
    const choice = state.choices?.find((item) => item.name === name);
    if (changed && !confirmSwitch(choice ? destination(choice) : name)) {
      render();
      return;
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
    get pending() { return pending || !!setup; },
    lock,
    render,
    setup(message) {
      setup = message;
      state = null;
      pending = false;
      render();
      onChange();
    },
    update(next, error) {
      setup = null;
      state = next;
      pending = false;
      render();
      if (error) onError(error);
    },
  };
}
