// Keyboard + mouse input: bindings (KeyboardEvent.code or Mouse0/Mouse1/Mouse2), edge detection, look delta,
// pointer lock. InputState is pure (unit-tested); Input binds it to the DOM.
import { CONTROLS } from '../../core/config';
import { CLIENT } from '../config';

export type ActionName = keyof typeof CONTROLS.bindings;
export type Bindings = Record<string, string[]>;

/** Default bindings from controls.json, overridden per action by settings (if the settings carry bindings). */
export function resolveBindings(overrides?: Partial<Record<string, string[]>> | null): Bindings {
  const out: Bindings = {};
  for (const [action, b] of Object.entries(CONTROLS.bindings)) {
    const o = overrides?.[action];
    out[action] = Array.isArray(o) && o.length > 0 ? [...o] : [...b.keys];
  }
  return out;
}

export class InputState {
  private codeActions = new Map<string, string[]>();
  private held = new Set<string>();
  private pressedEdge = new Set<string>();
  private releasedEdge = new Set<string>();
  private mdx = 0;
  private mdy = 0;

  constructor(bindings: Bindings) { this.setBindings(bindings); }

  setBindings(b: Bindings): void {
    this.codeActions.clear();
    for (const [action, codes] of Object.entries(b)) {
      for (const c of codes) {
        const list = this.codeActions.get(c) ?? [];
        list.push(action);
        this.codeActions.set(c, list);
      }
    }
  }

  /** True if the code is bound to something (the caller may preventDefault). */
  isBound(code: string): boolean { return this.codeActions.has(code); }

  codeDown(code: string): boolean {
    const actions = this.codeActions.get(code);
    if (this.held.has(code)) return !!actions; // key repeat: no new edge
    // edges are per action: only an action that was not already held by another code gets a pressed edge
    if (actions) for (const a of actions) if (!this.down(a)) this.pressedEdge.add(a);
    this.held.add(code);
    return !!actions;
  }

  codeUp(code: string): boolean {
    if (!this.held.has(code)) return this.codeActions.has(code);
    this.held.delete(code);
    const actions = this.codeActions.get(code);
    if (actions) for (const a of actions) if (!this.down(a)) this.releasedEdge.add(a);
    return !!actions;
  }

  /** Window blur / pointer lock lost: everything is released (with released edges so holds end cleanly). */
  releaseAll(): void {
    for (const code of [...this.held]) this.codeUp(code);
  }

  down(action: string): boolean {
    for (const code of this.held) {
      const actions = this.codeActions.get(code);
      if (actions && actions.includes(action)) return true;
    }
    return false;
  }

  pressed(action: string): boolean { return this.pressedEdge.has(action); }
  released(action: string): boolean { return this.releasedEdge.has(action); }

  addMouse(dx: number, dy: number): void {
    const m = CLIENT.look.maxPixelsPerFrame; // some browsers report a huge jump on lock; clamp it
    this.mdx += Math.max(-m, Math.min(m, dx));
    this.mdy += Math.max(-m, Math.min(m, dy));
  }

  /** Raw pixel delta since the last call. */
  consumeMouse(): { dx: number; dy: number } {
    const r = { dx: this.mdx, dy: this.mdy };
    this.mdx = 0; this.mdy = 0;
    return r;
  }

  /** Call once at the end of every frame. */
  endFrame(): void {
    this.pressedEdge.clear();
    this.releasedEdge.clear();
  }

  heldCodes(): string[] { return [...this.held]; }
}

/** Mouse pixels → radians of yaw/pitch. Moving the mouse right turns right (yaw decreases), up looks up. */
export function lookDelta(dx: number, dy: number, sensitivity: number, invertY: boolean): { dYaw: number; dPitch: number } {
  const k = CLIENT.look.radPerPixel * sensitivity;
  return { dYaw: -dx * k, dPitch: -dy * k * (invertY ? -1 : 1) };
}

export function mouseCode(button: number): string { return `Mouse${button}`; }

export interface InputOptions { sensitivity: number; invertY: boolean; allowWithoutLock: boolean }

/** DOM binding. Keyboard on window; mouse buttons and movement on the canvas element. */
export class Input {
  readonly state: InputState;
  private listeners: Array<[EventTarget, string, EventListener, AddEventListenerOptions | undefined]> = [];
  private lockHandlers = new Set<(locked: boolean) => void>();
  enabled = true;

  constructor(private el: HTMLElement, bindings: Bindings, public opts: InputOptions) {
    this.state = new InputState(bindings);
  }

  get locked(): boolean { return document.pointerLockElement === this.el; }
  /** Input is live: pointer locked, or a test run that never locks. */
  get active(): boolean { return this.enabled && (this.locked || this.opts.allowWithoutLock); }

  requestLock(): void {
    if (this.locked) return;
    try {
      const p = this.el.requestPointerLock() as unknown;
      if (p && typeof (p as Promise<void>).catch === 'function') (p as Promise<void>).catch(() => undefined);
    } catch { /* not allowed without a gesture; the pause screen asks for a click */ }
  }

  exitLock(): void { if (this.locked) document.exitPointerLock(); }

  onLockChange(fn: (locked: boolean) => void): () => void {
    this.lockHandlers.add(fn);
    return () => this.lockHandlers.delete(fn);
  }

  attach(): void {
    const on = (t: EventTarget, type: string, fn: EventListener, o?: AddEventListenerOptions) => {
      t.addEventListener(type, fn, o);
      this.listeners.push([t, type, fn, o]);
    };
    on(window, 'keydown', ((e: KeyboardEvent) => {
      if (!this.active) return;
      if (this.isTyping(e)) return;
      if (this.state.codeDown(e.code) && e.code !== 'Escape') e.preventDefault();
    }) as EventListener);
    on(window, 'keyup', ((e: KeyboardEvent) => {
      if (this.state.codeUp(e.code) && this.active) e.preventDefault();
    }) as EventListener);
    // window, not the canvas: while locked every event targets the canvas anyway, and in test runs (no lock) the
    // HUD layer may sit on top of it. Clicks on UI controls never count.
    on(window, 'mousedown', ((e: MouseEvent) => {
      if (!this.active) return;
      const t = e.target as HTMLElement | null;
      if (t && t !== this.el && t.closest?.('button, input, select, textarea, a, [role="button"]')) return;
      this.state.codeDown(mouseCode(e.button));
      if (e.button !== 0 || this.locked) e.preventDefault();
    }) as EventListener);
    on(window, 'mouseup', ((e: MouseEvent) => { this.state.codeUp(mouseCode(e.button)); }) as EventListener);
    on(this.el, 'contextmenu', ((e: Event) => e.preventDefault()) as EventListener);
    on(document, 'mousemove', ((e: MouseEvent) => {
      if (!this.locked || !this.enabled) return;
      this.state.addMouse(e.movementX, e.movementY);
    }) as EventListener);
    on(window, 'blur', (() => this.state.releaseAll()) as EventListener);
    on(document, 'visibilitychange', (() => { if (document.hidden) this.state.releaseAll(); }) as EventListener);
    on(document, 'pointerlockchange', (() => {
      const l = this.locked;
      if (!l) this.state.releaseAll();
      this.state.consumeMouse();
      for (const fn of this.lockHandlers) fn(l);
    }) as EventListener);
  }

  detach(): void {
    for (const [t, type, fn, o] of this.listeners) t.removeEventListener(type, fn, o);
    this.listeners = [];
    this.lockHandlers.clear();
    this.exitLock();
  }

  look(): { dYaw: number; dPitch: number } {
    const { dx, dy } = this.state.consumeMouse();
    return lookDelta(dx, dy, this.opts.sensitivity, this.opts.invertY);
  }

  private isTyping(e: KeyboardEvent): boolean {
    const t = e.target as HTMLElement | null;
    return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
  }
}
