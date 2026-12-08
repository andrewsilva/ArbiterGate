export interface SseEvent {
  event?: string;
  data: string;
}

export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncGenerator<SseEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  const flushEvent = (): SseEvent | null => {
    if (dataLines.length === 0) {
      currentEvent = undefined;
      return null;
    }
    const event: SseEvent = {
      ...(currentEvent !== undefined ? { event: currentEvent } : {}),
      data: dataLines.join('\n'),
    };
    currentEvent = undefined;
    dataLines = [];
    return event;
  };

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel(signal.reason).catch(() => undefined);
        return;
      }

      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (line === '') {
          const evt = flushEvent();
          if (evt) {
            yield evt;
          }
          continue;
        }
        if (line.startsWith(':')) {
          continue; // SSE comment / heartbeat
        }
        if (line.startsWith('event:')) {
          currentEvent = line.slice('event:'.length).trim();
          continue;
        }
        if (line.startsWith('data:')) {
          const payload = line.slice('data:'.length);
          dataLines.push(payload.startsWith(' ') ? payload.slice(1) : payload);
        }
      }
    }

    buffer += decoder.decode();
    if (buffer.length > 0) {
      for (const line of buffer.split(/\r?\n/)) {
        if (line.startsWith('event:')) {
          currentEvent = line.slice('event:'.length).trim();
        } else if (line.startsWith('data:')) {
          const payload = line.slice('data:'.length);
          dataLines.push(payload.startsWith(' ') ? payload.slice(1) : payload);
        }
      }
    }
    const finalEvent = flushEvent();
    if (finalEvent) {
      yield finalEvent;
    }
  } finally {
    reader.releaseLock();
  }
}

export async function* parseNdjsonStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel(signal.reason).catch(() => undefined);
        return;
      }

      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.length > 0) {
          yield trimmed;
        }
      }
    }

    buffer += decoder.decode();
    const tail = buffer.trim();
    if (tail.length > 0) {
      yield tail;
    }
  } finally {
    reader.releaseLock();
  }
}

export interface ComposedAbort {
  signal: AbortSignal;
  isTimedOut: () => boolean;
  isCallerAborted: () => boolean;
  cleanup: () => void;
}

export function composeAbortSignal(
  callerSignal?: AbortSignal,
  timeoutMs?: number
): ComposedAbort {
  const controller = new AbortController();
  let timedOut = false;

  const onCallerAbort = (): void => {
    controller.abort(callerSignal?.reason ?? new Error('Caller aborted request'));
  };

  if (callerSignal) {
    if (callerSignal.aborted) {
      onCallerAbort();
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs !== undefined && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new Error(`Upstream request timed out after ${timeoutMs}ms`);
      err.name = 'TimeoutError';
      controller.abort(err);
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    isCallerAborted: () => Boolean(callerSignal?.aborted) && !timedOut,
    cleanup: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (callerSignal) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    },
  };
}
