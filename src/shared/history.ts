/** One step: the state on its other side, and what made it. Steps with the same key are one edit of one field. */
interface IStep<T> {
  state: T;
  key: string | null;
  at: number;
}
export interface IHistory<T> {
  now: T;
  past: IStep<T>[];
  future: IStep<T>[];
}

export const startHistory = <T>(now: T): IHistory<T> => ({ now, past: [], future: [] });

/** Typing without a longer pause than this is one step. */
const PAUSE = 1000;

const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>];
  return Object.keys(x).length === Object.keys(y).length && Object.keys(x).every((k) => Object.hasOwn(y, k) && same(x[k], y[k]));
};

export function record<T>(history: IHistory<T>, next: T, key: string | null, at: number): IHistory<T> {
  const { now, past } = history;
  if (same(now, next)) return history;
  const last = past.at(-1);
  const goesOn = key !== null && last?.key === key && at - last.at < PAUSE;
  // Typed and erased again: no step is left, so undo cannot run through it into another edit.
  if (goesOn && same(last.state, next)) return { now: next, past: past.slice(0, -1), future: [] };
  return { now: next, past: goesOn ? [...past.slice(0, -1), { ...last, at }] : [...past, { state: now, key, at }], future: [] };
}

/** One step back or forward; `whole` takes every step of the same edit. Steps that change nothing in the end are passed over. */
export function travel<T>(history: IHistory<T>, to: 'past' | 'future', whole: boolean): IHistory<T> {
  const steps = [...history[to]];
  const behind = [...history[to === 'past' ? 'future' : 'past']];
  let { now } = history;
  let step: IStep<T> | undefined;
  while (steps.length && (!step || same(now, history.now) || (whole && step.key !== null && steps.at(-1)!.key === step.key))) {
    step = steps.pop()!;
    behind.push({ ...step, state: now });
    now = step.state;
  }
  return to === 'past' ? { now, past: steps, future: behind } : { now, past: behind, future: steps };
}
