import { Injectable, computed, signal } from '@angular/core';
import type {
  ChatCompletionChunk,
  ChatCompletionRequest,
  ChatCompletionResponse,
  RoutingDecisionTrace,
  RoutingPolicy,
  RoutingSimulateRequest,
  RoutingSimulateResponse,
} from '@arbitergate/contracts';
import {
  ArbiterGateApiError,
  ArbiterGateClient,
  type ArbiterResponseMeta,
  type ArbiterRoutingHeaders,
  type GatewayOverviewResponse,
  type HealthResponse,
} from '@arbitergate/sdk';

const STORAGE_URL_KEY = 'arbitergate.dashboard.baseUrl';
const STORAGE_APIKEY_KEY = 'arbitergate.dashboard.apiKey';

function safeSessionGet(key: string): string {
  try {
    return typeof sessionStorage !== 'undefined' ? (sessionStorage.getItem(key) ?? '') : '';
  } catch {
    return '';
  }
}

function safeSessionSet(key: string, value: string): void {
  try {
    if (typeof sessionStorage !== 'undefined') {
      if (value) {
        sessionStorage.setItem(key, value);
      } else {
        sessionStorage.removeItem(key);
      }
    }
  } catch {
    // Ignore storage restriction errors in sandboxed iframes
  }
}

@Injectable({ providedIn: 'root' })
export class GatewayStateService {
  private fetchOverride?: typeof fetch;

  readonly baseUrl = signal<string>(safeSessionGet(STORAGE_URL_KEY) || '/api');
  readonly apiKey = signal<string>(safeSessionGet(STORAGE_APIKEY_KEY));

  readonly connected = signal<boolean>(false);
  readonly loading = signal<boolean>(false);
  readonly error = signal<string | null>(null);
  readonly lastUpdated = signal<string | null>(null);

  readonly health = signal<HealthResponse | null>(null);
  readonly overview = signal<GatewayOverviewResponse | null>(null);
  readonly policies = signal<RoutingPolicy[]>([]);

  readonly localModelsCount = computed(
    () => this.overview()?.models.filter((m) => m.capabilities.execution === 'local').length ?? 0
  );
  readonly cloudModelsCount = computed(
    () => this.overview()?.models.filter((m) => m.capabilities.execution === 'cloud').length ?? 0
  );
  readonly openCircuitsCount = computed(
    () => this.overview()?.models.filter((m) => m.circuitState === 'OPEN').length ?? 0
  );

  setFetchForTesting(fetchFn: typeof fetch): void {
    this.fetchOverride = fetchFn;
  }

  private createClient(): ArbiterGateClient {
    return new ArbiterGateClient({
      baseUrl: this.baseUrl().trim() || '/api',
      ...(this.apiKey().trim() ? { apiKey: this.apiKey().trim() } : {}),
      ...(this.fetchOverride ? { fetchFn: this.fetchOverride } : {}),
    });
  }

  async connect(url: string, key: string): Promise<boolean> {
    const cleanUrl = url.trim() || '/api';
    const cleanKey = key.trim();
    this.baseUrl.set(cleanUrl);
    this.apiKey.set(cleanKey);
    safeSessionSet(STORAGE_URL_KEY, cleanUrl);
    safeSessionSet(STORAGE_APIKEY_KEY, cleanKey);
    return this.refresh();
  }

  disconnect(): void {
    this.apiKey.set('');
    safeSessionSet(STORAGE_APIKEY_KEY, '');
    this.connected.set(false);
    this.overview.set(null);
    this.policies.set([]);
    this.error.set(null);
  }

  async refresh(): Promise<boolean> {
    this.loading.set(true);
    this.error.set(null);
    const client = this.createClient();

    try {
      const health = await client.health();
      this.health.set(health);

      if (!this.apiKey().trim()) {
        this.connected.set(false);
        this.error.set(
          'Gateway is reachable! Paste your ArbiterGate API key secret (after "default:" in .env) to unlock Control Plane & Simulator.'
        );
        return false;
      }

      const [overview, policiesRes] = await Promise.all([
        client.getGatewayOverview(),
        client.listPolicies(),
      ]);

      this.overview.set(overview);
      this.policies.set(policiesRes.data);
      this.connected.set(true);
      this.lastUpdated.set(new Date().toLocaleTimeString());
      return true;
    } catch (err: unknown) {
      this.connected.set(false);
      if (err instanceof ArbiterGateApiError) {
        this.error.set(`HTTP ${err.httpStatus} (${err.code ?? err.errorType}): ${err.message}`);
      } else if (err instanceof Error) {
        this.error.set(
          `Cannot reach gateway at "${this.baseUrl()}": ${err.message}. Is "pnpm dev" running on port 4000?`
        );
      } else {
        this.error.set('Unexpected connection error.');
      }
      return false;
    } finally {
      this.loading.set(false);
    }
  }

  async simulateRouting(
    input: RoutingSimulateRequest,
    routing?: ArbiterRoutingHeaders
  ): Promise<RoutingSimulateResponse> {
    return this.createClient().simulateRouting(input, { routing });
  }

  async runChatCompletion(
    request: Omit<ChatCompletionRequest, 'stream'>,
    routing?: ArbiterRoutingHeaders
  ): Promise<{
    data: ChatCompletionResponse;
    trace?: RoutingDecisionTrace;
    meta: ArbiterResponseMeta;
  }> {
    const res = await this.createClient().chatCompletions(request, { routing });
    void this.refresh();
    return res;
  }

  runChatCompletionStream(
    request: Omit<ChatCompletionRequest, 'stream'>,
    options?: {
      routing?: ArbiterRoutingHeaders;
      signal?: AbortSignal;
      onMeta?: (meta: ArbiterResponseMeta) => void;
    }
  ): AsyncGenerator<ChatCompletionChunk, void, void> {
    return this.createClient().chatCompletionsStream(request, options);
  }

  async upsertPolicy(policy: RoutingPolicy): Promise<void> {
    const res = await this.createClient().upsertPolicy(policy);
    this.policies.set(res.data);
    await this.refresh();
  }

  async deletePolicy(policyId: string): Promise<void> {
    const res = await this.createClient().deletePolicy(policyId);
    this.policies.set(res.data);
    await this.refresh();
  }

  async setProjectBudget(limitUsd: number, resetSpent = false): Promise<void> {
    const projectId = this.overview()?.projectId ?? 'default';
    await this.createClient().setProjectBudget(projectId, { limitUsd, resetSpent });
    await this.refresh();
  }

  async controlCircuit(action: 'open' | 'reset' | 'reset_all', target?: string): Promise<void> {
    await this.createClient().controlCircuit({ action, ...(target ? { target } : {}) });
    await this.refresh();
  }
}
