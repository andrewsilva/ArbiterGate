import type {
  ChatCompletionChunk,
  ChatCompletionRequest,
  ChatCompletionResponse,
  DataSensitivity,
  ModelDescriptor,
  OpenAIErrorResponse,
  RoutingDecisionTrace,
  RoutingPolicy,
  RoutingSimulateRequest,
  RoutingSimulateResponse,
  RoutingStrategy,
  TaskCategory,
} from '@arbitergate/contracts';

export interface ArbiterGateClientOptions {
  baseUrl: string;
  apiKey?: string;
  fetchFn?: typeof fetch;
}

export interface ArbiterRoutingHeaders {
  strategy?: RoutingStrategy;
  sensitivity?: DataSensitivity;
  task?: TaskCategory;
  explain?: boolean;
  cacheBypass?: boolean;
}

export interface ArbiterResponseMeta {
  requestId?: string;
  decisionId?: string;
  strategy?: string;
  provider?: string;
  model?: string;
  attempts?: number;
  fallbackUsed?: boolean;
  escalated?: boolean;
  escalationTrigger?: string;
  overheadMs?: number;
  upstreamMs?: number;
  ttftMs?: number;
  cacheStatus?: string;
  cacheMatch?: string;
  trace?: RoutingDecisionTrace;
}

export interface HealthResponse {
  status: string;
  version: string;
  uptimeSeconds: number;
  modelsCount: number;
}

export interface ProjectBudgetResponse {
  projectId: string;
  limitUsd: number;
  spentUsd: number;
  reservedUsd: number;
  remainingUsd: number;
}

export interface OverviewModel extends ModelDescriptor {
  circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  available: boolean;
}

export interface RecentDecisionSummary {
  requestId: string;
  timestamp: string;
  status: 'ok' | 'error';
  strategy: string;
  taskCategory?: string;
  sensitivity?: string;
  executedModelId?: string;
  executedProvider?: string;
  totalLatencyMs: number;
  gatewayOverheadMs?: number;
  upstreamLatencyMs?: number;
  ttftMs?: number;
  estimatedCostUsd?: number;
  escalated?: boolean;
  escalationTrigger?: string;
  cacheStatus?: 'hit' | 'miss' | 'bypass';
  fallbackUsed?: boolean;
  errorCode?: string;
  trace: RoutingDecisionTrace;
}

export interface GatewayOverviewResponse {
  projectId: string;
  environment: string;
  models: OverviewModel[];
  policiesCount: number;
  evaluationProfileVersion: string | null;
  cache: {
    enabled: boolean;
    mode?: 'exact' | 'semantic';
    hits?: number;
    exactHits?: number;
    semanticHits?: number;
    misses?: number;
    bypasses?: number;
    entries?: number;
    hitRate?: number;
  };
  budget: ProjectBudgetResponse | null;
  recentDecisions: RecentDecisionSummary[];
}

export class ArbiterGateApiError extends Error {
  readonly httpStatus: number;
  readonly code: string | null;
  readonly errorType: string;
  readonly param: string | null;
  readonly trace?: RoutingDecisionTrace;

  constructor(
    httpStatus: number,
    message: string,
    options?: {
      code?: string | null;
      errorType?: string;
      param?: string | null;
      trace?: RoutingDecisionTrace;
    }
  ) {
    super(message);
    this.name = 'ArbiterGateApiError';
    this.httpStatus = httpStatus;
    this.code = options?.code ?? null;
    this.errorType = options?.errorType ?? 'api_error';
    this.param = options?.param ?? null;
    this.trace = options?.trace;
  }
}

function parseNumberHeader(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name);
  if (raw === null) return undefined;
  const num = Number(raw);
  return Number.isFinite(num) ? num : undefined;
}

function extractMetaFromHeaders(headers: Headers): ArbiterResponseMeta {
  const traceHeader = headers.get('x-arbiter-decision-trace');
  let headerTrace: RoutingDecisionTrace | undefined;
  if (traceHeader) {
    try {
      headerTrace = JSON.parse(traceHeader) as RoutingDecisionTrace;
    } catch {
      headerTrace = undefined;
    }
  }

  return {
    ...(headers.get('x-request-id') ? { requestId: headers.get('x-request-id')! } : {}),
    ...(headers.get('x-arbiter-decision-id')
      ? { decisionId: headers.get('x-arbiter-decision-id')! }
      : {}),
    ...(headers.get('x-arbiter-strategy') ? { strategy: headers.get('x-arbiter-strategy')! } : {}),
    ...(headers.get('x-arbiter-provider') ? { provider: headers.get('x-arbiter-provider')! } : {}),
    ...(headers.get('x-arbiter-model') ? { model: headers.get('x-arbiter-model')! } : {}),
    ...(parseNumberHeader(headers, 'x-arbiter-attempts') !== undefined
      ? { attempts: parseNumberHeader(headers, 'x-arbiter-attempts') }
      : {}),
    ...(headers.get('x-arbiter-fallback-used') !== null
      ? { fallbackUsed: headers.get('x-arbiter-fallback-used') === 'true' }
      : {}),
    ...(headers.get('x-arbiter-escalated') !== null
      ? { escalated: headers.get('x-arbiter-escalated') === 'true' }
      : {}),
    ...(headers.get('x-arbiter-escalation-trigger')
      ? { escalationTrigger: headers.get('x-arbiter-escalation-trigger')! }
      : {}),
    ...(parseNumberHeader(headers, 'x-arbiter-overhead-ms') !== undefined
      ? { overheadMs: parseNumberHeader(headers, 'x-arbiter-overhead-ms') }
      : {}),
    ...(parseNumberHeader(headers, 'x-arbiter-upstream-ms') !== undefined
      ? { upstreamMs: parseNumberHeader(headers, 'x-arbiter-upstream-ms') }
      : {}),
    ...(parseNumberHeader(headers, 'x-arbiter-ttft-ms') !== undefined
      ? { ttftMs: parseNumberHeader(headers, 'x-arbiter-ttft-ms') }
      : {}),
    ...(headers.get('x-arbiter-cache') ? { cacheStatus: headers.get('x-arbiter-cache')! } : {}),
    ...(headers.get('x-arbiter-cache-match')
      ? { cacheMatch: headers.get('x-arbiter-cache-match')! }
      : {}),
    ...(headerTrace ? { trace: headerTrace } : {}),
  };
}

export class ArbiterGateClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: ArbiterGateClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.fetchFn = options.fetchFn ?? fetch.bind(globalThis);
  }

  private buildHeaders(routing?: ArbiterRoutingHeaders, hasBody = false): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.apiKey) {
      headers['authorization'] = `Bearer ${this.apiKey}`;
    }
    if (hasBody) {
      headers['content-type'] = 'application/json';
    }
    if (routing?.strategy) headers['x-arbiter-strategy'] = routing.strategy;
    if (routing?.sensitivity) headers['x-arbiter-sensitivity'] = routing.sensitivity;
    if (routing?.task) headers['x-arbiter-task'] = routing.task;
    if (routing?.explain !== undefined) headers['x-arbiter-explain'] = String(routing.explain);
    if (routing?.cacheBypass) headers['x-arbiter-cache'] = 'bypass';
    return headers;
  }

  private async throwIfNotOk(response: Response): Promise<void> {
    if (response.ok) return;
    let payload: (OpenAIErrorResponse & { x_arbiter?: RoutingDecisionTrace }) | undefined;
    try {
      payload = (await response.json()) as OpenAIErrorResponse & {
        x_arbiter?: RoutingDecisionTrace;
      };
    } catch {
      payload = undefined;
    }
    throw new ArbiterGateApiError(
      response.status,
      payload?.error?.message ?? `ArbiterGate request failed with HTTP ${response.status}.`,
      {
        code: payload?.error?.code ?? null,
        errorType: payload?.error?.type ?? 'api_error',
        param: payload?.error?.param ?? null,
        ...(payload?.x_arbiter ? { trace: payload.x_arbiter } : {}),
      }
    );
  }

  async health(signal?: AbortSignal): Promise<HealthResponse> {
    const res = await this.fetchFn(`${this.baseUrl}/health`, {
      method: 'GET',
      ...(signal ? { signal } : {}),
    });
    await this.throwIfNotOk(res);
    return (await res.json()) as HealthResponse;
  }

  async listModels(signal?: AbortSignal): Promise<{ object: 'list'; data: Array<{ id: string; owned_by: string }> }> {
    const res = await this.fetchFn(`${this.baseUrl}/v1/models`, {
      method: 'GET',
      headers: this.buildHeaders(),
      ...(signal ? { signal } : {}),
    });
    await this.throwIfNotOk(res);
    return (await res.json()) as { object: 'list'; data: Array<{ id: string; owned_by: string }> };
  }

  async listPolicies(signal?: AbortSignal): Promise<{ object: 'list'; data: RoutingPolicy[] }> {
    const res = await this.fetchFn(`${this.baseUrl}/v1/policies`, {
      method: 'GET',
      headers: this.buildHeaders(),
      ...(signal ? { signal } : {}),
    });
    await this.throwIfNotOk(res);
    return (await res.json()) as { object: 'list'; data: RoutingPolicy[] };
  }

  async upsertPolicy(
    policy: RoutingPolicy,
    signal?: AbortSignal
  ): Promise<{ object: 'list'; data: RoutingPolicy[] }> {
    const res = await this.fetchFn(`${this.baseUrl}/v1/policies`, {
      method: 'POST',
      headers: this.buildHeaders(undefined, true),
      body: JSON.stringify(policy),
      ...(signal ? { signal } : {}),
    });
    await this.throwIfNotOk(res);
    return (await res.json()) as { object: 'list'; data: RoutingPolicy[] };
  }

  async deletePolicy(
    policyId: string,
    signal?: AbortSignal
  ): Promise<{ object: 'list'; data: RoutingPolicy[] }> {
    const res = await this.fetchFn(
      `${this.baseUrl}/v1/policies/${encodeURIComponent(policyId)}`,
      {
        method: 'DELETE',
        headers: this.buildHeaders(),
        ...(signal ? { signal } : {}),
      }
    );
    await this.throwIfNotOk(res);
    return (await res.json()) as { object: 'list'; data: RoutingPolicy[] };
  }

  async getProjectBudget(projectId: string, signal?: AbortSignal): Promise<ProjectBudgetResponse> {
    const res = await this.fetchFn(
      `${this.baseUrl}/v1/projects/${encodeURIComponent(projectId)}/budget`,
      {
        method: 'GET',
        headers: this.buildHeaders(),
        ...(signal ? { signal } : {}),
      }
    );
    await this.throwIfNotOk(res);
    return (await res.json()) as ProjectBudgetResponse;
  }

  async setProjectBudget(
    projectId: string,
    input: { limitUsd: number; resetSpent?: boolean },
    signal?: AbortSignal
  ): Promise<ProjectBudgetResponse> {
    const res = await this.fetchFn(
      `${this.baseUrl}/v1/projects/${encodeURIComponent(projectId)}/budget`,
      {
        method: 'PUT',
        headers: this.buildHeaders(undefined, true),
        body: JSON.stringify(input),
        ...(signal ? { signal } : {}),
      }
    );
    await this.throwIfNotOk(res);
    return (await res.json()) as ProjectBudgetResponse;
  }

  async controlCircuit(
    input: { action: 'open' | 'reset' | 'reset_all'; target?: string },
    signal?: AbortSignal
  ): Promise<{
    ok: true;
    action: 'open' | 'reset' | 'reset_all';
    target?: string;
    circuits: Array<{ modelId: string; circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN'; available: boolean }>;
  }> {
    const res = await this.fetchFn(`${this.baseUrl}/v1/circuits/action`, {
      method: 'POST',
      headers: this.buildHeaders(undefined, true),
      body: JSON.stringify(input),
      ...(signal ? { signal } : {}),
    });
    await this.throwIfNotOk(res);
    return (await res.json()) as {
      ok: true;
      action: 'open' | 'reset' | 'reset_all';
      target?: string;
      circuits: Array<{ modelId: string; circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN'; available: boolean }>;
    };
  }

  async getGatewayOverview(signal?: AbortSignal): Promise<GatewayOverviewResponse> {
    const res = await this.fetchFn(`${this.baseUrl}/v1/gateway/overview`, {
      method: 'GET',
      headers: this.buildHeaders(),
      ...(signal ? { signal } : {}),
    });
    await this.throwIfNotOk(res);
    return (await res.json()) as GatewayOverviewResponse;
  }

  async simulateRouting(
    input: RoutingSimulateRequest,
    options?: { routing?: ArbiterRoutingHeaders; signal?: AbortSignal }
  ): Promise<RoutingSimulateResponse> {
    const res = await this.fetchFn(`${this.baseUrl}/v1/routing/simulate`, {
      method: 'POST',
      headers: this.buildHeaders(options?.routing, true),
      body: JSON.stringify(input),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    await this.throwIfNotOk(res);
    return (await res.json()) as RoutingSimulateResponse;
  }

  async chatCompletions(
    request: Omit<ChatCompletionRequest, 'stream'>,
    options?: { routing?: ArbiterRoutingHeaders; signal?: AbortSignal }
  ): Promise<{
    data: ChatCompletionResponse;
    trace?: RoutingDecisionTrace;
    meta: ArbiterResponseMeta;
  }> {
    const res = await this.fetchFn(`${this.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: this.buildHeaders(options?.routing, true),
      body: JSON.stringify({ ...request, stream: false }),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    await this.throwIfNotOk(res);
    const meta = extractMetaFromHeaders(res.headers);
    const body = (await res.json()) as ChatCompletionResponse & {
      x_arbiter?: RoutingDecisionTrace;
    };
    const trace = body.x_arbiter ?? meta.trace;
    return {
      data: body,
      ...(trace ? { trace } : {}),
      meta: { ...meta, ...(trace ? { trace } : {}) },
    };
  }

  async *chatCompletionsStream(
    request: Omit<ChatCompletionRequest, 'stream'>,
    options?: {
      routing?: ArbiterRoutingHeaders;
      signal?: AbortSignal;
      onMeta?: (meta: ArbiterResponseMeta) => void;
    }
  ): AsyncGenerator<ChatCompletionChunk, void, void> {
    const res = await this.fetchFn(`${this.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: this.buildHeaders(options?.routing, true),
      body: JSON.stringify({ ...request, stream: true }),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    await this.throwIfNotOk(res);

    const meta = extractMetaFromHeaders(res.headers);
    options?.onMeta?.(meta);

    if (!res.body) {
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop() ?? '';

        for (const frame of frames) {
          const lines = frame.split(/\r?\n/);
          let eventType = 'message';
          const dataLines: string[] = [];
          for (const line of lines) {
            if (line.startsWith('event:')) {
              eventType = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            }
          }
          const payload = dataLines.join('\n');
          if (!payload || payload === '[DONE]') {
            continue;
          }
          if (eventType === 'error') {
            const errBody = JSON.parse(payload) as OpenAIErrorResponse;
            throw new ArbiterGateApiError(502, errBody.error?.message ?? 'Stream error', {
              code: errBody.error?.code ?? 'stream_error',
              errorType: errBody.error?.type ?? 'server_error',
            });
          }
          yield JSON.parse(payload) as ChatCompletionChunk;
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
}
