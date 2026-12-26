export function syncHiddenAttr(node: Element | null, hidden: boolean): void {
  if (!node) return;
  if (hidden) node.setAttribute("hidden", "");
  else node.removeAttribute("hidden");
}
