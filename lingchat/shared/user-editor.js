// Both browser clients keep the draft and the saved branch until the server
// confirms the rewind. A rejection is a standalone reply, without turn_end.
export function createUserEditor({ renderAttachments, renderUserBubble, scrollToBottom, getLabels }) {
  let submit = null;
  let pending = null;

  function start(r, bubble, actions, text, attachments, seq) {
    if (!submit || pending || r.classList.contains("editing")) return;
    const labels = getLabels();
    r.classList.add("editing");
    actions.hidden = true;
    bubble.textContent = "";

    const input = document.createElement("textarea");
    input.className = "user-edit-input";
    input.value = text;
    input.rows = Math.min(8, Math.max(2, text.split("\n").length));
    input.setAttribute("aria-label", labels.edit);
    bubble.appendChild(input);
    renderAttachments(bubble, attachments, seq);

    const editActions = document.createElement("div");
    editActions.className = "user-edit-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn";
    cancel.textContent = labels.cancel;
    const save = document.createElement("button");
    save.type = "button";
    save.className = "btn btn-primary";
    save.textContent = labels.save;
    editActions.append(cancel, save);
    r.appendChild(editActions);

    const error = document.createElement("div");
    error.className = "note error";
    error.setAttribute("role", "alert");

    function close(value) {
      renderUserBubble(bubble, value, attachments, seq);
      error.remove();
      editActions.remove();
      actions.hidden = false;
      r.classList.remove("editing");
    }

    function finish(shouldSave) {
      if (input.disabled || !r.classList.contains("editing")) return;
      if (!shouldSave) return close(text);
      const edited = input.value;
      if (!edited.trim() && !attachments.length) return;
      if (pending || !submit(seq, edited, r)) return;
      error.remove();
      input.disabled = cancel.disabled = save.disabled = true;
      pending = (message) => {
        if (!r.isConnected) return false;
        if (message) {
          input.disabled = cancel.disabled = save.disabled = false;
          error.textContent = message;
          r.insertBefore(error, editActions);
          input.focus();
        } else {
          while (r.nextElementSibling) r.nextElementSibling.remove();
          close(edited);
          scrollToBottom(true);
        }
        return true;
      };
    }

    cancel.addEventListener("click", () => finish(false));
    save.addEventListener("click", () => finish(true));
    input.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      if (event.key === "Escape") finish(false);
      else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) finish(true);
    });
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  return {
    start,
    setEditHandler(handler) { submit = handler; },
    settleEdit(message) {
      const complete = pending;
      pending = null;
      return complete?.(message) ?? false;
    },
    reset() { pending = null; },
  };
}
