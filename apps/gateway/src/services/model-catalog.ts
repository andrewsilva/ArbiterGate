import type { ModelCard, ModelDescriptor, ProviderType } from '@arbitergate/contracts';
import type { ProviderAdapter, ProviderHealthStatus } from '@arbitergate/providers';

export interface RegisteredModel {
  descriptor: ModelDescriptor;
  adapter: ProviderAdapter;
}

export class ModelCatalog {
  private readonly byId = new Map<string, RegisteredModel>();
  private readonly adapters = new Map<ProviderType, ProviderAdapter>();
  private readonly createdEpochSeconds = Math.floor(Date.now() / 1000);

  register(descriptor: ModelDescriptor, adapter: ProviderAdapter): void {
    this.byId.set(descriptor.id, { descriptor, adapter });
    this.adapters.set(adapter.provider, adapter);
  }

  resolve(requestedModel: string): RegisteredModel | undefined {
    const exact = this.byId.get(requestedModel);
    if (exact && exact.descriptor.enabled) {
      return exact;
    }

    // Fallback alias lookup by providerModelId when unambiguous
    const matches: RegisteredModel[] = [];
    for (const entry of this.byId.values()) {
      if (entry.descriptor.enabled && entry.descriptor.providerModelId === requestedModel) {
        matches.push(entry);
      }
    }
    if (matches.length === 1) {
      return matches[0];
    }
    return undefined;
  }

  listModelCards(): ModelCard[] {
    const cards: ModelCard[] = [];
    for (const { descriptor } of this.byId.values()) {
      if (!descriptor.enabled) {
        continue;
      }
      cards.push({
        id: descriptor.id,
        object: 'model',
        created: this.createdEpochSeconds,
        owned_by: descriptor.provider,
        x_arbiter: {
          provider: descriptor.provider,
          providerModelId: descriptor.providerModelId,
          execution: descriptor.capabilities.execution,
          streaming: descriptor.capabilities.streaming,
          toolCalling: descriptor.capabilities.toolCalling,
          structuredOutput: descriptor.capabilities.structuredOutput,
          contextWindow: descriptor.capabilities.contextWindow,
        },
      });
    }
    return cards;
  }

  listProviders(): ProviderType[] {
    return Array.from(this.adapters.keys());
  }

  size(): number {
    return this.byId.size;
  }

  async checkProvidersHealth(signal?: AbortSignal): Promise<ProviderHealthStatus[]> {
    const checks = Array.from(this.adapters.values()).map(async (adapter) => {
      if (adapter.healthCheck) {
        return adapter.healthCheck(signal);
      }
      return {
        provider: adapter.provider,
        ok: true,
        latencyMs: 0,
      };
    });
    return Promise.all(checks);
  }
}
