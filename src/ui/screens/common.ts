// Shared screen plumbing.
import { t } from '../../core/strings';
import { el } from '../dom';

export interface Screen {
  el: HTMLElement;
  /** Esc pressed while this screen is open (undefined = Esc does nothing here) */
  onEsc?(): void;
  /** any other key while this screen is open (not while a key is being captured for binding) */
  onKey?(e: KeyboardEvent): void;
  /** element to focus when shown */
  focus?: HTMLElement | null;
  dispose?(): void;
}

export function page(opts: { title: string; headRight?: Node | null; body: Node; foot?: Node[] }): HTMLElement {
  const head = el('header.es-page-head', null, el('h1.es-h1', { text: opts.title }), opts.headRight ?? null);
  const foot = opts.foot && opts.foot.length ? el('footer.es-page-foot', null, ...opts.foot) : el('footer.es-page-foot');
  return el('div.es-page', null, head, opts.body, foot);
}

export function screen(content: Node, opts: { veil?: boolean; scan?: boolean } = {}): HTMLElement {
  const s = el('div.es-screen', { class: `es-screen${opts.veil ? ' is-veil' : ''}` }, content);
  if (opts.scan !== false) s.append(el('div.es-scan'));
  return s;
}

export function button(text: string, onClick: () => void, cls = ''): HTMLButtonElement {
  const b = el('button.es-btn', { type: 'button', class: `es-btn${cls ? ' ' + cls : ''}`, text });
  b.addEventListener('click', () => onClick());
  return b;
}

export function backButton(onClick: () => void): HTMLButtonElement {
  return button(t('ui.back'), onClick);
}

export function seg<T extends string>(options: Array<{ value: T; label: string }>, value: T, onPick: (v: T) => void): { el: HTMLElement; set(v: T): void } {
  const buttons = options.map((o) => {
    const b = el('button', { type: 'button', 'aria-pressed': String(o.value === value), text: o.label, 'data-value': o.value });
    b.addEventListener('click', () => { set(o.value); onPick(o.value); });
    return b;
  });
  const root = el('div.es-seg', { role: 'group' }, ...buttons);
  function set(v: T): void { buttons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.value === v))); }
  return { el: root, set };
}

export function range(opts: {
  value: number; min: number; max: number; step: number; label: string; format(v: number): string; onInput(v: number): void;
}): { el: HTMLElement; input: HTMLInputElement; set(v: number): void } {
  const input = el('input', { type: 'range', min: opts.min, max: opts.max, step: opts.step, 'aria-label': opts.label });
  const out = el('output');
  const paint = (v: number) => {
    out.textContent = opts.format(v);
    input.style.setProperty('--fill', `${(((v - opts.min) / (opts.max - opts.min)) * 100).toFixed(1)}%`);
  };
  const set = (v: number) => { input.value = String(v); paint(v); };
  set(opts.value);
  input.addEventListener('input', () => { const v = Number(input.value); paint(v); opts.onInput(v); });
  return { el: el('div.es-range', null, input, out), input, set };
}

/**
 * "More below" hint for a scroller: toggles .has-more (fade mask) and shows a small label at the scroller's bottom
 * edge while content is hidden below. The label lives in the screen element (not in the scroller), so screens can
 * rebuild their scroller's content freely. Updates on scroll, resize and content changes, never per frame.
 * Returns a disposer.
 */
export function scrollHint(scroller: HTMLElement): () => void {
  const hint = el('div.es-more', { 'aria-hidden': 'true', hidden: true }, el('span', { text: t('ui.more') }));
  let raf = 0;
  const update = () => {
    raf = 0;
    const host = scroller.closest<HTMLElement>('.es-screen');
    // the scroller's own bottom padding (room for the fade) is not "more content"
    const pad = parseFloat(getComputedStyle(scroller).paddingBottom) || 0;
    const more = !!host && scroller.scrollHeight - pad - scroller.clientHeight - scroller.scrollTop > 2;
    scroller.classList.toggle('has-more', more);
    if (!host) return;
    if (hint.parentElement !== host) host.append(hint);
    if (hint.hidden === more) hint.hidden = !more;
    if (!more) return;
    const r = scroller.getBoundingClientRect();
    const hr = host.getBoundingClientRect();
    hint.style.left = `${(r.left - hr.left + r.width / 2).toFixed(1)}px`;
    hint.style.top = `${(r.bottom - hr.top).toFixed(1)}px`;
  };
  const schedule = () => { if (!raf) raf = requestAnimationFrame(update); };
  scroller.addEventListener('scroll', schedule, { passive: true });
  addEventListener('resize', schedule);
  const ro = new ResizeObserver(schedule);
  ro.observe(scroller);
  const mo = new MutationObserver(schedule);
  mo.observe(scroller, { childList: true, subtree: true, characterData: true });
  schedule();
  return () => {
    if (raf) cancelAnimationFrame(raf);
    scroller.removeEventListener('scroll', schedule);
    removeEventListener('resize', schedule);
    ro.disconnect();
    mo.disconnect();
    hint.remove();
    scroller.classList.remove('has-more');
  };
}
