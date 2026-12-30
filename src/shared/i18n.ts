import type { TLanguage } from './types';

export const LANGUAGES: Record<TLanguage, string> = { th: 'ไทย', en: 'English' };

let current: TLanguage = 'th';

/** The main process and the window each keep their own; both are set when the app starts and on a change. */
export const setLang = (language: TLanguage) => void (current = language);

/**
 * Picks the text for the current language. Call it where the text is shown: at the top of a module it
 * would keep the language the app started with. test/i18n.test.ts finds Thai text that skips it.
 */
export const tr = (th: string, en: string): string => (current === 'th' ? th : en);
