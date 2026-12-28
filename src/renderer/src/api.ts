import type { TBridge } from '../../preload';
import type { IApi, IError } from '../../shared/types';

declare global {
  interface Window {
    bridge: TBridge;
  }
}

export class ApiError extends Error {
  constructor(readonly info: IError) {
    super([info.message, info.detail, info.hint].filter(Boolean).join('\n'));
  }
}

export const api = new Proxy({} as IApi, {
  get:
    (_target, method: string) =>
    async (...args: unknown[]) => {
      const { value, error } = await window.bridge.invoke(method, args);
      if (error) throw new ApiError(error);
      return value;
    },
});

export const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
