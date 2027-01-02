import { element } from "./element";
import { mobileMessages } from "./messages";

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
export interface TransferStatus {
  token: string;
  phase: string;
  code?: string;
  picker?: string;
  archive_name?: string;
  existing_key?: boolean;
  preview?: { title?: string; related: string[]; unreadable_books?: number };
  book_id?: string;
}
export function transferError(code: unknown, locale: "en" | "de") {
  const m = mobileMessages(locale);
  if (typeof code === "string" && code.startsWith("transfer_format:")) {
    return m.transferFormat.replace("{item}", code.slice("transfer_format:".length));
  }
  const messages: Record<string, string> = {
    recipient_unknown: m.recipientUnknown, recipient_schema: m.recipientSchema, recipient_preset: m.recipientPreset,
    unsupported_schema: m.unsupportedSchema,
    unsupported_project_preset: m.unsupportedPreset,
    transfer_storage: m.transferStorage, transfer_too_large: m.transferTooLarge,
    transfer_wrong_archive: m.transferWrongArchive, transfer_wrong_key: m.transferWrongKey,
    transfer_key: m.transferKeyError, transfer_provider: m.transferProvider,
    transfer_stale: m.transferStale, transfer_lifecycle: m.transferLifecycle,
    transfer_cleanup: m.transferCleanup, transfer_retained: m.transferRetained,
    transfer_disabled: m.transferDisabled, transfer_restart: m.transferRestart,
    transfer_busy: m.transferBusy, transfer_publish: m.transferPublish,
    transfer_library_unreadable: m.transferLibraryUnreadable, transfer_incomplete: m.transferIncomplete,
    transfer_cancelled: m.transferCancelled, transfer_no_scenes: m.noScenes,
  };
  return messages[String(code)] ?? m.transferInvalid;
}
/** Resolves with the book an import added, if it added one. */
export async function showTransfer(mount: HTMLElement, options: {
  invoke: Invoke; locale: "en" | "de"; theme: "light" | "dark";
  direction: "import" | "export"; generation: number; existing?: TransferStatus;
}): Promise<string | undefined> {
  const m = mobileMessages(options.locale);
  const dialog = element("dialog");
  dialog.className = "mobile-transfer mobile-workspace";
  dialog.dataset.theme = options.theme;
  dialog.setAttribute("aria-label", m.transfer);
  const title = element("h2", options.direction === "export" ? m.exportBook : m.importBook);
  const hint = element("p", m.transferHint);
  const limits = element("p", m.transferLimits);
  const state = element("p"); state.setAttribute("role", "status"); state.setAttribute("aria-live", "polite");
  const preview = element("div");
  const actions = element("div"); actions.className = "mobile-transfer-actions";
  const recipientLabel = element("label", m.recipientLabel);
  const recipient = element("select");
  recipient.setAttribute("aria-label", m.recipientLabel);
  for (const [value, label] of [["", m.recipientUnknown], ["legacy005", m.recipientLegacy], ["reader006", m.recipientReader]]) {
    const option = element("option", label); option.value = value; recipient.append(option);
  }
  recipientLabel.append(recipient);
  recipientLabel.hidden = options.direction !== "export" || options.existing !== undefined;
  dialog.append(title, hint, limits, recipientLabel, state, preview, actions);
  const lifecycle = window as Window & { __mobileTransfer?: boolean };
  lifecycle.__mobileTransfer = true;
  let status = options.existing;
  let pending = false;
  let finished = false;
  // What the dialog shows, and whether it asks again by itself.
  let shown = "";
  let polls = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveClose: () => void;
  const closed = new Promise<void>(resolve => { resolveClose = resolve; });
  function button(label: string, action: () => Promise<void>) {
    const node = element("button", label); node.type = "button";
    node.addEventListener("click", () => {
      if (pending || finished) return;
      pending = true;
      for (const child of actions.querySelectorAll("button")) child.disabled = true;
      void action().catch(report)
        .finally(() => { pending = false; for (const child of actions.querySelectorAll("button")) child.disabled = false; });
    });
    actions.append(node);
    return node;
  }
  function report(error: unknown) { shown = ""; state.textContent = transferError(error, options.locale); }
  function schedule() {
    if (!finished && timer === undefined) timer = setTimeout(() => { timer = undefined; void poll(); }, 400);
  }
  // Two questions can be on their way, and the answers may change places.
  let asked = 0;
  let answered = 0;
  async function poll() {
    if (!status || finished) return;
    const mine = ++asked;
    try {
      const answer = await options.invoke<TransferStatus>("mobile_transfer_status", { token: status.token });
      if (finished || mine < answered) return;
      answered = mine;
      status = answer;
      render();
    } catch (error) { if (!finished && mine >= answered) { report(error); schedule(); } }
  }
  async function cancel() {
    if (!status) { close(); return; }
    if (["done", "failed", "cancelled"].includes(status.phase)) {
      await options.invoke("mobile_transfer_finish", { token: status.token }); close(); return;
    }
    if (["publishing", "cancelling", "restart_required"].includes(status.phase)) return;
    await options.invoke("mobile_transfer_cancel", { token: status.token });
    await poll();
  }
  function close() {
    finished = true;
    if (timer !== undefined) clearTimeout(timer);
    window.removeEventListener("mobile-back", onBack, true);
    lifecycle.__mobileTransfer = false;
    dialog.close(); dialog.remove(); resolveClose();
  }
  function render() {
    // Rebuilding the same buttons would take the focus off them.
    const next = JSON.stringify(status ?? null);
    if (next === shown) { if (polls) schedule(); return; }
    shown = next; polls = false;
    const held = actions.contains(document.activeElement) ? document.activeElement!.textContent : null;
    draw();
    if (held !== null) [...actions.querySelectorAll("button")].find(node => node.textContent === held)?.focus();
  }
  function draw() {
    actions.replaceChildren(); preview.replaceChildren();
    if (!status) {
      state.textContent = "";
      const start = async (keyChoice: "existing" | "new") => {
        // What was sent is what the export is made for.
        recipient.disabled = true;
        status = await options.invoke<TransferStatus>("mobile_transfer_start", {
          direction: options.direction, generation: options.generation, keyChoice,
          ...(options.direction === "export" ? { recipient: recipient.value || null } : {}),
        }).finally(() => { recipient.disabled = false; });
        render();
      };
      if (options.direction === "export") {
        button(m.existingKey, () => start("existing")); button(m.newKey, () => start("new"));
      } else button(m.importBook, () => start("existing"));
      button(m.cancel, async () => close());
      return;
    }
    recipientLabel.hidden = true;
    const phaseMessages: Record<string, string> = {
      key: options.direction === "export" ? m.transferExistingKey : m.transferKey, archive: m.transferArchive, save_key: m.transferSaveKey,
      save_archive: status.existing_key ? m.transferSaveArchiveExisting : m.transferSaveArchive, reading: m.transferReading, writing: m.transferWriting,
      publishing: m.transferPublishing, cancelling: m.transferCancelling, preparing: m.transferPreparing,
      restart_required: m.transferRestart, cancelled: m.transferCancelled, done: status.book_id ? m.importDone : m.transferDone,
      failed: transferError(status.code, options.locale), preview: m.previewHint,
    };
    state.textContent = phaseMessages[status.phase] ?? m.transferPreparing;
    if (status.archive_name) preview.append(element("p", m.transferSelectedArchive.replace("{name}", status.archive_name)));
    if (status.picker) {
      if (status.code) {
        const error = element("p", transferError(status.code, options.locale));
        error.setAttribute("role", "alert"); preview.append(error);
      }
      const labels: Record<string, string> = { archive: m.chooseArchive, key: m.chooseKey, save_key: m.saveKey, save_archive: m.saveArchive };
      button(labels[status.phase], async () => {
        await options.invoke("mobile_transfer_choose", { token: status!.token, picker: status!.picker });
        await poll();
      });
      button(m.cancel, cancel);
      return;
    }
    if (status.phase === "done" && status.code) state.textContent += ` ${transferError(status.code, options.locale)}`;
    if (status.phase === "preview" && status.preview) {
      const name = element("h3", status.preview.title || m.unnamedBook);
      preview.append(name);
      if (status.preview.unreadable_books) preview.append(element("p", m.transferLibraryUnreadable));
      if (status.preview.related.length) {
        const label = element("p", m.relatedBooks); preview.append(label);
        const list = element("ul");
        for (const related of status.preview.related) { const row = element("li", related || m.unnamedBook); list.append(row); }
        preview.append(list);
      }
      button(status.preview.related.length ? m.keepBoth : m.importCopy, async () => {
        await options.invoke("mobile_transfer_confirm", { token: status!.token }); await poll();
      });
      button(m.cancel, cancel);
    } else if (["done", "failed", "cancelled"].includes(status.phase)) {
      button(m.close, async () => { await options.invoke("mobile_transfer_finish", { token: status!.token }); close(); });
    } else if (status.phase !== "restart_required") {
      if (!["publishing", "cancelling"].includes(status.phase)) button(m.cancel, cancel);
      polls = true;
      schedule();
    }
  }
  function onBack(event: Event) {
    event.stopImmediatePropagation();
    if (!pending) void cancel().catch(report);
  }
  window.addEventListener("mobile-back", onBack, true);
  dialog.addEventListener("cancel", event => { event.preventDefault(); onBack(event); });
  mount.append(dialog); render(); dialog.showModal();
  await closed;
  return status?.book_id;
}
