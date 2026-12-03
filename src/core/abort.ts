/**
 * abort：统一的中断 / 超时工具。
 * Ctrl+C 中断当前请求时，需要把同一个 AbortSignal 一路传到 LLM 和各个联网工具，
 * 否则只是界面上"看起来能中断"，底层 fetch 还在跑。
 */

/** 构造一个可识别的中断错误 */
export function makeAbortError(message = "已中断"): Error {
  const e = new Error(message);
  e.name = "AbortError";
  return e;
}

/** 兼容简写：调用方用它作为 AbortController.abort() 的 reason */
export const abortError = makeAbortError;

/** 超时错误保留独立类型，避免被当成用户主动中断 */
function makeTimeoutError(timeoutMs: number): Error {
  const e = new Error(`请求超时（${Math.round(timeoutMs / 1000)}s）`);
  e.name = "TimeoutError";
  return e;
}

/** 判断一个错误是否由用户中断引起 */
export function isAbortError(e: unknown): boolean {
  if (e === null || e === undefined) return false;
  if (typeof e === "string") return /abort|中断/i.test(e);
  const err = e as { name?: string; message?: string };
  if (err.name === "AbortError") return true;
  return /abort|中断/i.test(err.message ?? "");
}

/** 在关键 await 之后检查：已中断就立刻抛出，不让流程继续调下一轮 */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? makeAbortError();
}

/**
 * 把外部中断信号和超时合并给 fetch 使用。
 * 外部 Ctrl+C -> reason 是 AbortError；内部超时 -> TimeoutError（工具会转成普通错误文本）。
 */
export function requestSignal(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const ctrl = new AbortController();
  const abort = (reason?: unknown): void => {
    if (!ctrl.signal.aborted) ctrl.abort(reason ?? makeAbortError());
  };

  if (parent?.aborted) {
    abort(parent.reason);
    return ctrl.signal;
  }

  const onParentAbort = (): void => abort(parent?.reason);
  parent?.addEventListener("abort", onParentAbort, { once: true });

  const timer = setTimeout(() => {
    parent?.removeEventListener("abort", onParentAbort);
    abort(makeTimeoutError(timeoutMs));
  }, timeoutMs);

  ctrl.signal.addEventListener("abort", () => {
    clearTimeout(timer);
    parent?.removeEventListener("abort", onParentAbort);
  }, { once: true });

  return ctrl.signal;
}

/** 可中断的 sleep（用于重试退避） */
export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? makeAbortError());
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? makeAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
