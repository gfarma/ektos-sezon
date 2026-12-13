// Tiny DOM helpers. No framework: screens are built once and updated in place.

type Child = Node | string | null | undefined | false;
type Attrs = Record<string, string | number | boolean | null | undefined | EventListener>;

/** el('button.es-btn.primary', { onclick: fn, type: 'button' }, 'text', child) */
export function el<K extends keyof HTMLElementTagNameMap>(spec: K | `${K}.${string}` | `${K}#${string}`, attrs?: Attrs | null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const m = /^([a-z0-9]+)((?:[.#][\w-]+)*)$/i.exec(spec);
  const tag = (m ? m[1] : spec) as K;
  const node = document.createElement(tag);
  if (m && m[2]) {
    for (const part of m[2].match(/[.#][\w-]+/g) ?? []) {
      if (part[0] === '.') node.classList.add(part.slice(1));
      else node.id = part.slice(1);
    }
  }
  if (attrs) setAttrs(node, attrs);
  append(node, children);
  return node;
}

export function setAttrs(node: HTMLElement, attrs: Attrs): void {
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'class') node.className = String(v);
    else if (k === 'text') node.textContent = String(v);
    else if (k === 'value' && 'value' in node) (node as HTMLInputElement).value = String(v);
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, String(v));
  }
}

export function append(node: Node, children: Child[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg';
export function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs?: Record<string, string | number>, ...children: Array<SVGElement | null>): SVGElementTagNameMap[K] {
  const n = document.createElementNS(SVG_NS, tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  for (const c of children) if (c) n.appendChild(c);
  return n;
}

/** Write text only when it differs (the HUD calls this every frame). */
export function setText(node: Node, text: string): boolean {
  if (node.textContent === text) return false;
  node.textContent = text;
  return true;
}

/** Toggle a class only when it differs. */
export function setClass(node: Element, cls: string, on: boolean): boolean {
  if (node.classList.contains(cls) === on) return false;
  node.classList.toggle(cls, on);
  return true;
}

/** Set an inline style property only when it differs. */
export function setStyle(node: HTMLElement | SVGElement, prop: string, value: string): boolean {
  if (node.style.getPropertyValue(prop) === value) return false;
  node.style.setProperty(prop, value);
  return true;
}

export function setAttr(node: Element, name: string, value: string): boolean {
  if (node.getAttribute(name) === value) return false;
  node.setAttribute(name, value);
  return true;
}

/** Round to a quantum so continuous values (stamina, rings) only touch the DOM when the change is visible. */
export function quantize(v: number, q: number): number {
  const c = Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0));
  return Math.round(c / q) * q;
}

export function clear(node: Node): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}
