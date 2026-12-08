import type { ModelCard, ModelDescriptor, ProviderType } from '@arbitergate/contracts';
import { ModelRegistry } from '@arbitergate/core';
import type { ProviderAdapter, ProviderHealthStatus } from '@arbitergate/providers';

export interface RegisteredModel {
  descriptor: ModelDescriptor;
  adapter: ProviderAdapter;
}

export class ModelCatalog {
  private readonly registry = new ModelRegistry();
  private readonly adapterByModelId = new Map<string, ProviderAdapter>();
  private readonly adaptersByProvider = new Map<ProviderType, ProviderAdapter>();
  private readonly createdEpochSeconds = Math.floor(Date.now() / 1000);

  register(descriptor: ModelDescriptor, adapter: ProviderAdapter): void {
    const validated = this.registry.register(descriptor);
    this.adapterByModelId.set(validated.id, adapter);
    this.adaptersByProvider.set(adapter.provider, adapter);
  }

  getRegistry(): ModelRegistry {
    return this.registry;
  }

  getAdapterForModel(modelId: string): ProviderAdapter | undefined {
    return this.adapterByModelId.get(modelId);
  }

  resolve(requestedModel: string): RegisteredModel | undefined {
    const descriptor = this.registry.resolve(requestedModel);
    if (!descriptor || !descriptor.enabled) {
      return undefined;
    }
    const adapter = this.adapterByModelId.get(descriptor.id);
    if (!adapter) {
      return undefined;
    }
    return { descriptor, adapter };
  }

  listModelCards(): ModelCard[] {
    return this.registry.listEnabled().map((descriptor) => ({
      id: descriptor.id,
      object: 'model' as const,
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
    }));
  }

  listProviders(): ProviderType[] {
    return Array.from(this.adaptersByProvider.keys());
  }

  size(): number {
    return this.registry.size();
  }

  async checkProvidersHealth(signal?: AbortSignal): Promise<ProviderHealthStatus[]> {
    const checks = Array.from(this.adaptersByProvider.values()).map(async (adapter) => {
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
