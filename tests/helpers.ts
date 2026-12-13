import { expect, type Page } from '@playwright/test';
import sharp from 'sharp';

export interface Collected { errors: string[]; warnings: string[]; logs: string[] }

/** Console errors + uncaught page errors (the acceptance criterion is zero of both). */
export function collect(page: Page, label = ''): Collected {
  const c: Collected = { errors: [], warnings: [], logs: [] };
  page.on('console', (m) => {
    const text = `${label}${m.type()}: ${m.text()}`;
    if (m.type() === 'error') c.errors.push(text);
    else if (m.type() === 'warning') c.warnings.push(text);
    else c.logs.push(text);
  });
  page.on('pageerror', (e) => c.errors.push(`${label}pageerror: ${e.message}`));
  return c;
}

export async function waitReady(page: Page, timeout = 90_000): Promise<void> {
  await page.waitForFunction(() => {
    const es = (window as unknown as { __ES?: { ready(): boolean } }).__ES;
    return !!es && es.ready();
  }, null, { timeout, polling: 250 });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function es<T = any>(page: Page, expr: string): Promise<T> {
  return page.evaluate((e) => {
    // eslint-disable-next-line no-new-func
    return new Function('ES', `return (${e});`)((window as unknown as { __ES: unknown }).__ES);
  }, expr) as Promise<T>;
}

export interface Img { w: number; h: number; ch: number; data: Buffer }

export async function shot(page: Page): Promise<Img> {
  const png = await page.screenshot({ type: 'png' });
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  return { w: info.width, h: info.height, ch: info.channels, data };
}

/** Mean luminance (0..255) of a rectangle given as fractions of the image. */
export function meanLuma(img: Img, x0 = 0, y0 = 0, x1 = 1, y1 = 1): number {
  const X0 = Math.floor(img.w * x0), X1 = Math.floor(img.w * x1), Y0 = Math.floor(img.h * y0), Y1 = Math.floor(img.h * y1);
  let s = 0, n = 0;
  for (let y = Y0; y < Y1; y++) {
    for (let x = X0; x < X1; x++) {
      const i = (y * img.w + x) * img.ch;
      s += 0.2126 * img.data[i] + 0.7152 * img.data[i + 1] + 0.0722 * img.data[i + 2];
      n++;
    }
  }
  return n ? s / n : 0;
}

/** Mean absolute per-channel difference (0..255) between two same-sized images. */
export function meanDiff(a: Img, b: Img): number {
  expect(a.w).toBe(b.w);
  expect(a.h).toBe(b.h);
  let s = 0;
  const n = a.w * a.h;
  for (let p = 0; p < n; p++) {
    const i = p * a.ch, j = p * b.ch;
    s += (Math.abs(a.data[i] - b.data[j]) + Math.abs(a.data[i + 1] - b.data[j + 1]) + Math.abs(a.data[i + 2] - b.data[j + 2])) / 3;
  }
  return s / n;
}

/** Mean green-dominance of a region: night vision is green, the naked eye is not. */
export function greenBias(img: Img, x0 = 0.25, y0 = 0.25, x1 = 0.75, y1 = 0.75): number {
  const X0 = Math.floor(img.w * x0), X1 = Math.floor(img.w * x1), Y0 = Math.floor(img.h * y0), Y1 = Math.floor(img.h * y1);
  let s = 0, n = 0;
  for (let y = Y0; y < Y1; y++) for (let x = X0; x < X1; x++) {
    const i = (y * img.w + x) * img.ch;
    s += img.data[i + 1] - (img.data[i] + img.data[i + 2]) / 2;
    n++;
  }
  return n ? s / n : 0;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
