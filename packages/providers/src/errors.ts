import type {
  NormalizedProviderError,
  OpenAIErrorResponse,
  ProviderErrorCode,
  ProviderType,
} from '@arbitergate/contracts';

const SECRET_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}\b/gi,
  /\b(?:api[_-]?key|x-api-key|authorization)\s*[:=]\s*["']?[A-Za-z0-9._~+/-]{8,}["']?/gi,
];

export function redactSecrets(input: string): string {
  let sanitized = input;
  for (const pattern of SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, '[REDACTED]');
  }
  return sanitized;
}

export function extractSafeUpstreamMessage(rawBody: string, fallback: string): string {
  const trimmed = rawBody.trim();
  if (!trimmed) {
    return fallback;
  }

  let candidate = trimmed;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed === 'object' && parsed !== null) {
      const obj = parsed as Record<string, unknown>;
      if (typeof obj['error'] === 'object' && obj['error'] !== null) {
        const inner = obj['error'] as Record<string, unknown>;
        if (typeof inner['message'] === 'string' && inner['message'].trim().length > 0) {
          candidate = inner['message'];
        }
      } else if (typeof obj['error'] === 'string' && obj['error'].trim().length > 0) {
        candidate = obj['error'];
      } else if (typeof obj['message'] === 'string' && obj['message'].trim().length > 0) {
        candidate = obj['message'];
      }
    }
  } catch {
    // Plain-text upstream error body
  }

  const redacted = redactSecrets(candidate).replace(/\s+/g, ' ').trim();
  if (!redacted) {
    return fallback;
  }
  return redacted.length > 300 ? `${redacted.slice(0, 297)}...` : redacted;
}

export interface ProviderErrorInit {
  code: ProviderErrorCode;
  provider: ProviderType;
  httpStatus: number;
  retryable: boolean;
  message: string;
  upstreamStatus?: number;
  retryAfterMs?: number;
  cause?: unknown;
}

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly provider: ProviderType;
  readonly httpStatus: number;
  readonly retryable: boolean;
  readonly upstreamStatus?: number;
  readonly retryAfterMs?: number;

  constructor(init: ProviderErrorInit) {
    super(redactSecrets(init.message), { cause: init.cause });
    this.name = 'ProviderError';
    this.code = init.code;
    this.provider = init.provider;
    this.httpStatus = init.httpStatus;
    this.retryable = init.retryable;
    this.upstreamStatus = init.upstreamStatus;
    this.retryAfterMs = init.retryAfterMs;
  }

  toNormalized(): NormalizedProviderError {
    return {
      code: this.code,
      provider: this.provider,
      httpStatus: this.httpStatus,
      retryable: this.retryable,
      message: this.message,
      ...(this.upstreamStatus !== undefined ? { upstreamStatus: this.upstreamStatus } : {}),
      ...(this.retryAfterMs !== undefined ? { retryAfterMs: this.retryAfterMs } : {}),
    };
  }

  toOpenAIError(): OpenAIErrorResponse {
    const typeMap: Record<ProviderErrorCode, string> = {
      rate_limit: 'rate_limit_error',
      timeout: 'timeout_error',
      upstream_5xx: 'server_error',
      auth_error: 'authentication_error',
      invalid_request: 'invalid_request_error',
      model_not_found: 'invalid_request_error',
      ssrf_blocked: 'permission_error',
      network_error: 'server_error',
      stream_aborted: 'request_cancelled',
      stream_error: 'server_error',
    };

    return {
      error: {
        message: this.message,
        type: typeMap[this.code],
        param: null,
        code: this.code,
      },
    };
  }
}

export function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(headerValue);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

export function normalizeHttpError(
  provider: ProviderType,
  status: number,
  rawBody: string,
  retryAfterHeader: string | null = null
): ProviderError {
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader);

  if (status === 401 || status === 403) {
    return new ProviderError({
      code: 'auth_error',
      provider,
      httpStatus: 502,
      retryable: false,
      upstreamStatus: status,
      message: `Upstream provider "${provider}" authentication failed (HTTP ${status}).`,
    });
  }

  if (status === 404) {
    const safeDetail = extractSafeUpstreamMessage(
      rawBody,
      `Requested model or endpoint was not found on provider "${provider}".`
    );
    return new ProviderError({
      code: 'model_not_found',
      provider,
      httpStatus: 404,
      retryable: false,
      upstreamStatus: status,
      message: safeDetail,
    });
  }

  if (status === 429) {
    const safeDetail = extractSafeUpstreamMessage(
      rawBody,
      `Upstream provider "${provider}" rate limit exceeded.`
    );
    return new ProviderError({
      code: 'rate_limit',
      provider,
      httpStatus: 429,
      retryable: true,
      upstreamStatus: status,
      retryAfterMs,
      message: safeDetail,
    });
  }

  if (status === 408 || status === 504) {
    return new ProviderError({
      code: 'timeout',
      provider,
      httpStatus: 504,
      retryable: true,
      upstreamStatus: status,
      message: `Upstream provider "${provider}" timed out (HTTP ${status}).`,
    });
  }

  if (status >= 400 && status < 500) {
    const safeDetail = extractSafeUpstreamMessage(
      rawBody,
      `Upstream provider "${provider}" rejected the request (HTTP ${status}).`
    );
    return new ProviderError({
      code: 'invalid_request',
      provider,
      httpStatus: 400,
      retryable: false,
      upstreamStatus: status,
      message: safeDetail,
    });
  }

  const safeDetail = extractSafeUpstreamMessage(
    rawBody,
    `Upstream provider "${provider}" encountered an internal error (HTTP ${status}).`
  );
  return new ProviderError({
    code: 'upstream_5xx',
    provider,
    httpStatus: 502,
    retryable: true,
    upstreamStatus: status,
    retryAfterMs,
    message: safeDetail,
  });
}

export function normalizeFetchError(
  provider: ProviderType,
  err: unknown,
  context: { callerAborted: boolean; timedOut: boolean }
): ProviderError {
  if (err instanceof ProviderError) {
    return err;
  }

  if (context.callerAborted) {
    return new ProviderError({
      code: 'stream_aborted',
      provider,
      httpStatus: 499,
      retryable: false,
      message: `Request to provider "${provider}" was cancelled by client.`,
      cause: err,
    });
  }

  if (context.timedOut || (err instanceof Error && err.name === 'TimeoutError')) {
    return new ProviderError({
      code: 'timeout',
      provider,
      httpStatus: 504,
      retryable: true,
      message: `Request to provider "${provider}" timed out.`,
      cause: err,
    });
  }

  if (err instanceof TypeError) {
    const causeMsg =
      err.cause instanceof Error ? redactSecrets(err.cause.message) : redactSecrets(err.message);
    if (causeMsg.toLowerCase().includes('redirect')) {
      return new ProviderError({
        code: 'ssrf_blocked',
        provider,
        httpStatus: 403,
        retryable: false,
        message: `Blocked redirect from upstream provider "${provider}" (redirects are disabled).`,
        cause: err,
      });
    }
    return new ProviderError({
      code: 'network_error',
      provider,
      httpStatus: 502,
      retryable: true,
      message: `Network error communicating with provider "${provider}": ${causeMsg}`,
      cause: err,
    });
  }

  const msg = err instanceof Error ? redactSecrets(err.message) : 'Unknown upstream failure.';
  return new ProviderError({
    code: 'network_error',
    provider,
    httpStatus: 502,
    retryable: true,
    message: `Provider "${provider}" request failed: ${msg}`,
    cause: err,
  });
}
