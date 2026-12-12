import type { PaneElement } from "@or3/plugin-sdk/ui";

/** Reconcile only validated elements. Never parse publisher data as HTML. */
export function createPaneDom(
  doc: Document,
  keepDraft: (input: HTMLInputElement) => boolean,
) {
  const descriptions = new WeakMap<Element, PaneElement>();
  function patch(el: HTMLElement, node: PaneElement) {
    const old = descriptions.get(el);
    descriptions.set(el, node);
    const attrs = node.attrs ?? {};
    const oldAttrs = old?.attrs ?? {};
    for (const k of Object.keys(oldAttrs))
      if (!Object.hasOwn(attrs, k)) el.removeAttribute(k);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "value" && el.tagName === "INPUT") {
        const field = el as HTMLInputElement;
        if (field.value !== String(v) && !keepDraft(field))
          field.value = String(v);
        continue;
      }
      if (k === "caret" || k === "select") continue;
      if (oldAttrs[k] === v) continue;
      if (["disabled", "hidden", "readonly"].includes(k))
        el.toggleAttribute(k, v !== false);
      else el.setAttribute(k, String(v));
    }
    if (el.tagName === "INPUT" && !keepDraft(el as HTMLInputElement)) {
      const input = el as HTMLInputElement;
      if (attrs.select === true && oldAttrs.select !== true)
        queueMicrotask(() => {
          if (input.isConnected) {
            input.focus();
            input.select();
          }
        });
      if (
        typeof attrs.caret === "number" &&
        (oldAttrs.caret !== attrs.caret || oldAttrs.value !== attrs.value)
      ) {
        const pos = attrs.caret;
        queueMicrotask(() => {
          if (input.isConnected && input.type === "text")
            input.setSelectionRange(pos, pos);
        });
      }
    }
    if (node.children) {
      if (!old?.children) el.textContent = "";
      children(el, node.children);
    } else if (el.textContent !== (node.text ?? ""))
      el.textContent = node.text ?? "";
  }
  function children(parent: HTMLElement, nodes: readonly PaneElement[]) {
    const keyed = new Map<string, HTMLElement>();
    const previous = Array.from(parent.children) as HTMLElement[];
    for (const el of previous) {
      const key = descriptions.get(el)?.key;
      if (key !== undefined) keyed.set(key, el);
    }
    nodes.forEach((node, index) => {
      let el = node.key === undefined ? previous[index] : keyed.get(node.key);
      if (
        !el ||
        el.localName !== node.tag ||
        descriptions.get(el)?.key !== node.key
      )
        el = doc.createElement(node.tag);
      const at = parent.children[index] ?? null;
      if (at !== el) parent.insertBefore(el, at);
      patch(el, node);
    });
    while (parent.children.length > nodes.length)
      parent.lastElementChild!.remove();
  }
  return {
    render: (tree: PaneElement) => children(doc.body, [tree]),
    descriptions,
  };
}
