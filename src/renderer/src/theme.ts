import { useEffect, useSyncExternalStore } from 'react';
import type { IAppState, ITheme } from '../../shared/types';

export const PRESETS: ITheme[] = [
  { id: 'white-red', name: 'ขาว/แดง', mode: 'light', accent: '#c8202f' },
  { id: 'black-red', name: 'ดำ/แดง', mode: 'dark', accent: '#d92b3b' },
  { id: 'white-green', name: 'ขาว/เขียว', mode: 'light', accent: '#1c7a4a' },
  { id: 'black-blue', name: 'ดำ/น้ำเงิน', mode: 'dark', accent: '#2f6fd0' },
  { id: 'white-violet', name: 'ขาว/ม่วง', mode: 'light', accent: '#6b46c1' },
  { id: 'black-amber', name: 'ดำ/อำพัน', mode: 'dark', accent: '#d08a1d' },
];

const dark = matchMedia('(prefers-color-scheme: dark)');
const subscribe = (cb: () => void) => {
  dark.addEventListener('change', cb);
  return () => dark.removeEventListener('change', cb);
};

/** Black or white, whichever has the higher WCAG contrast on `hex`. */
export function readableOn(hex: string): string {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? '#000' : '#fff';
}

export function resolveTheme(themeId: string, custom: ITheme[], prefersDark: boolean): ITheme {
  return [...PRESETS, ...custom].find((t) => t.id === themeId) ?? PRESETS[prefersDark ? 1 : 0];
}

/** Every other colour in styles.css derives from the mode and the accent. */
export function useTheme({ themeId, themes, ui, reflection }: IAppState) {
  const prefersDark = useSyncExternalStore(subscribe, () => dark.matches);
  const { mode, accent } = resolveTheme(themeId, themes, prefersDark);
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.ui = ui;
    root.dataset.reflection = reflection ? 'on' : 'off';
    root.dataset.mode = mode;
    root.style.setProperty('--ac', accent);
    const on = readableOn(accent);
    root.style.setProperty('--on-ac', on);
    // Shading a button towards this keeps or raises the contrast of its label.
    root.style.setProperty('--off-ac', on === '#fff' ? '#000' : '#fff');
  }, [ui, reflection, mode, accent]);
}
