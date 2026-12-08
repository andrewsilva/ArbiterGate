import { CommonModule } from '@angular/common';
import { Component, computed, inject, signal, type OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type {
  DataSensitivity,
  ExecutionTier,
  ProviderType,
  RoutingDecisionTrace,
  RoutingPolicy,
  RoutingSimulateResponse,
  RoutingStrategy,
  TaskCategory,
} from '@arbitergate/contracts';
import {
  ArbiterGateApiError,
  type ArbiterResponseMeta,
  type RecentDecisionSummary,
} from '@arbitergate/sdk';
import { TraceInspectorComponent } from './components/trace-inspector.component';
import { GatewayStateService } from './services/gateway-state.service';

export type DashboardTab = 'overview' | 'simulator' | 'playground' | 'models' | 'policies';

@Component({
  selector: 'ag-root',
  standalone: true,
  imports: [CommonModule, FormsModule, TraceInspectorComponent],
  templateUrl: './app.component.html',
  styleUrl: './app.component.css',
})
export class AppComponent implements OnInit {
  readonly state = inject(GatewayStateService);

  readonly activeTab = signal<DashboardTab>('overview');

  // Connection form inputs
  connectUrl = this.state.baseUrl();
  connectKey = this.state.apiKey();
  readonly showApiKey = signal(false);

  // Overview trace selection
  readonly selectedDecision = signal<RecentDecisionSummary | null>(null);

  // Simulator state
  readonly strategies: RoutingStrategy[] = [
    'local-first',
    'evaluation_driven',
    'lowest-cost',
    'lowest-latency',
    'capability-based',
    'priority',
    'explicit',
  ];
  readonly sensitivities: DataSensitivity[] = ['public', 'internal', 'confidential', 'restricted'];
  readonly taskCategories: Array<TaskCategory | ''> = [
    '',
    'classification',
    'extraction',
    'summarization',
    'coding',
    'reasoning',
    'tool_calling',
    'creative',
    'general',
  ];

  simModel = 'auto';
  simStrategy: RoutingStrategy = 'local-first';
  simSensitivity: DataSensitivity = 'restricted';
  simTaskCategory: TaskCategory | '' = '';
  simPrompt = 'Summarize the confidential legal NDA and highlight risk clauses.';
  simRequireStreaming = false;
  simRequireTools = false;
  simRequireJsonSchema = false;
  readonly simUnavailableModels = signal<string[]>([]);
  readonly simRunning = signal(false);
  readonly simError = signal<string | null>(null);
  readonly simResult = signal<RoutingSimulateResponse | null>(null);

  // Live Playground state
  playModel = 'auto';
  playStrategy: RoutingStrategy = 'lowest-cost';
  playSensitivity: DataSensitivity = 'public';
  playPrompt = 'Explain in 2 short sentences why deterministic LLM routing matters.';
  playStream = true;
  playExplain = true;
  playCacheBypass = false;
  playMaxTokens = 256;
  readonly playRunning = signal(false);
  readonly playOutput = signal('');
  readonly playError = signal<string | null>(null);
  readonly playMeta = signal<ArbiterResponseMeta | null>(null);
  readonly playTrace = signal<RoutingDecisionTrace | null>(null);
  private playAbort?: AbortController;

  // Phase 7: Live Budget Editor state
  readonly editingBudget = signal(false);
  budgetLimitInput = 25;
  budgetResetSpent = false;
  readonly budgetSaving = signal(false);
  readonly budgetMessage = signal<string | null>(null);

  // Phase 7: Live Circuit Breaker controls state
  readonly circuitBusy = signal<string | null>(null);
  readonly circuitMessage = signal<string | null>(null);

  // Phase 7: Live Policy Builder state
  readonly showPolicyBuilder = signal(false);
  polId = '';
  polDescription = '';
  polTier: 'hard_constraint' | 'soft_preference' | 'default_strategy' = 'hard_constraint';
  polPriority = 500;
  polWhenSensitivity: DataSensitivity | '' = 'confidential';
  polWhenTask: TaskCategory | '' = '';
  polRequireExecution: ExecutionTier | '' = 'local';
  polRequireMaxCost: number | null = null;
  polPreferStrategy: RoutingStrategy = 'lowest-cost';
  polPreferMinPassRate: number | null = null;
  polDefaultStrategy: RoutingStrategy = 'local-first';
  readonly policySaving = signal(false);
  readonly policyError = signal<string | null>(null);
  readonly policySuccess = signal<string | null>(null);

  readonly budgetPercent = computed(() => {
    const b = this.state.overview()?.budget;
    if (!b || b.limitUsd <= 0) return 0;
    return Math.min(100, Math.round(((b.spentUsd + b.reservedUsd) / b.limitUsd) * 100));
  });

  readonly hardPolicies = computed(() =>
    this.state.policies().filter((p) => p.tier === 'hard_constraint')
  );
  readonly softPolicies = computed(() =>
    this.state.policies().filter((p) => p.tier === 'soft_preference')
  );
  readonly defaultPolicies = computed(() =>
    this.state.policies().filter((p) => p.tier === 'default_strategy')
  );

  ngOnInit(): void {
    // Auto-check health & reconnect if sessionStorage already holds a key
    void this.state.refresh();
  }

  async onConnect(): Promise<void> {
    await this.state.connect(this.connectUrl, this.connectKey);
  }

  onDisconnect(): void {
    this.connectKey = '';
    this.state.disconnect();
  }

  selectTab(tab: DashboardTab): void {
    this.activeTab.set(tab);
  }

  toggleUnavailableModel(modelId: string): void {
    const current = this.simUnavailableModels();
    if (current.includes(modelId)) {
      this.simUnavailableModels.set(current.filter((id) => id !== modelId));
    } else {
      this.simUnavailableModels.set([...current, modelId]);
    }
  }

  isMarkedUnavailable(modelId: string): boolean {
    return this.simUnavailableModels().includes(modelId);
  }

  applySimPreset(preset: 'restricted' | 'outage_t01' | 'coding' | 'extraction' | 'eval'): void {
    const allLocalIds = (this.state.overview()?.models ?? [])
      .filter((m) => m.capabilities.execution === 'local')
      .map((m) => m.id);

    this.simModel = 'auto';
    this.simRequireStreaming = false;
    this.simRequireTools = false;
    this.simRequireJsonSchema = false;
    this.simTaskCategory = '';
    this.simUnavailableModels.set([]);

    switch (preset) {
      case 'restricted':
        this.simStrategy = 'local-first';
        this.simSensitivity = 'restricted';
        this.simPrompt = 'Summarize this restricted patient medical record.';
        break;
      case 'outage_t01':
        this.simStrategy = 'local-first';
        this.simSensitivity = 'restricted';
        this.simPrompt = 'Summarize this restricted patient medical record during Ollama outage.';
        this.simUnavailableModels.set(allLocalIds);
        break;
      case 'coding':
        this.simStrategy = 'capability-based';
        this.simSensitivity = 'public';
        this.simPrompt =
          'Refactor this TypeScript async parser and add unit tests:\n```ts\nexport function parse(s: string) { return s.trim(); }\n```';
        break;
      case 'extraction':
        this.simStrategy = 'lowest-cost';
        this.simSensitivity = 'internal';
        this.simRequireJsonSchema = true;
        this.simPrompt = 'Extract vendor, date, and total from this invoice as structured JSON.';
        break;
      case 'eval':
        this.simStrategy = 'evaluation_driven';
        this.simSensitivity = 'public';
        this.simPrompt = 'Classify the sentiment of this customer support ticket as positive or negative.';
        break;
    }

    void this.runSimulation();
  }

  async runSimulation(): Promise<void> {
    this.simRunning.set(true);
    this.simError.set(null);
    try {
      const result = await this.state.simulateRouting({
        request: {
          model: this.simModel || 'auto',
          messages: [{ role: 'user', content: this.simPrompt }],
          stream: this.simRequireStreaming,
          ...(this.simRequireTools
            ? {
                tools: [
                  {
                    type: 'function',
                    function: {
                      name: 'lookup_record',
                      description: 'Simulated tool call requirement',
                    },
                  },
                ],
              }
            : {}),
          ...(this.simRequireJsonSchema
            ? {
                response_format: {
                  type: 'json_schema',
                  json_schema: {
                    name: 'extracted_record',
                    schema: { type: 'object', required: ['vendor', 'total'] },
                  },
                },
              }
            : {}),
        },
        context: {
          strategy: this.simStrategy,
          sensitivity: this.simSensitivity,
          ...(this.simTaskCategory ? { taskCategory: this.simTaskCategory } : {}),
          ...(this.simUnavailableModels().length > 0
            ? { unavailableModels: this.simUnavailableModels() }
            : {}),
        },
      });
      this.simResult.set(result);
    } catch (err: unknown) {
      if (err instanceof ArbiterGateApiError) {
        this.simError.set(`HTTP ${err.httpStatus}: ${err.message}`);
      } else if (err instanceof Error) {
        this.simError.set(err.message);
      } else {
        this.simError.set('Simulation request failed.');
      }
    } finally {
      this.simRunning.set(false);
    }
  }

  async runPlayground(): Promise<void> {
    this.playAbort?.abort();
    this.playAbort = new AbortController();
    this.playRunning.set(true);
    this.playOutput.set('');
    this.playError.set(null);
    this.playMeta.set(null);
    this.playTrace.set(null);

    const request = {
      model: this.playModel || 'auto',
      messages: [{ role: 'user' as const, content: this.playPrompt }],
      max_tokens: this.playMaxTokens,
    };
    const routing = {
      strategy: this.playStrategy,
      sensitivity: this.playSensitivity,
      explain: this.playExplain,
      cacheBypass: this.playCacheBypass,
    };

    try {
      if (this.playStream) {
        let accumulated = '';
        for await (const chunk of this.state.runChatCompletionStream(request, {
          routing,
          signal: this.playAbort.signal,
          onMeta: (meta) => {
            this.playMeta.set(meta);
            if (meta.trace) {
              this.playTrace.set(meta.trace);
            }
          },
        })) {
          const delta = chunk.choices[0]?.delta?.content ?? '';
          if (delta) {
            accumulated += delta;
            this.playOutput.set(accumulated);
          }
        }
        void this.state.refresh();
      } else {
        const res = await this.state.runChatCompletion(request, routing);
        this.playOutput.set(res.data.choices[0]?.message?.content ?? '(empty response)');
        this.playMeta.set(res.meta);
        if (res.trace) {
          this.playTrace.set(res.trace);
        }
      }
    } catch (err: unknown) {
      if (err instanceof ArbiterGateApiError) {
        this.playError.set(`HTTP ${err.httpStatus} (${err.code ?? err.errorType}): ${err.message}`);
        if (err.trace) {
          this.playTrace.set(err.trace);
        }
      } else if (err instanceof Error && err.name !== 'AbortError') {
        this.playError.set(err.message);
      }
    } finally {
      this.playRunning.set(false);
    }
  }

  stopPlayground(): void {
    this.playAbort?.abort();
    this.playRunning.set(false);
  }

  // Phase 7: Live Control Plane actions
  openBudgetEditor(): void {
    const current = this.state.overview()?.budget;
    this.budgetLimitInput = current ? current.limitUsd : 25;
    this.budgetResetSpent = false;
    this.budgetMessage.set(null);
    this.editingBudget.set(true);
  }

  async saveBudget(): Promise<void> {
    this.budgetSaving.set(true);
    this.budgetMessage.set(null);
    try {
      await this.state.setProjectBudget(Number(this.budgetLimitInput), this.budgetResetSpent);
      this.editingBudget.set(false);
      this.budgetMessage.set(`Budget updated to $${Number(this.budgetLimitInput).toFixed(2)}.`);
    } catch (err: unknown) {
      this.budgetMessage.set(err instanceof Error ? err.message : 'Failed to update budget.');
    } finally {
      this.budgetSaving.set(false);
    }
  }

  async onCircuitAction(action: 'open' | 'reset' | 'reset_all', target?: string): Promise<void> {
    this.circuitBusy.set(target ?? '__all__');
    this.circuitMessage.set(null);
    try {
      await this.state.controlCircuit(action, target);
      this.circuitMessage.set(
        action === 'reset_all'
          ? 'All circuit breakers reset to CLOSED.'
          : `Circuit for ${target} set to ${action === 'open' ? 'OPEN' : 'CLOSED'}.`
      );
    } catch (err: unknown) {
      this.circuitMessage.set(err instanceof Error ? err.message : 'Circuit update failed.');
    } finally {
      this.circuitBusy.set(null);
    }
  }

  async createPolicy(): Promise<void> {
    this.policySaving.set(true);
    this.policyError.set(null);
    this.policySuccess.set(null);

    const id = this.polId.trim();
    if (!id) {
      this.policyError.set('Policy ID is required (e.g. "confidential-local-only").');
      this.policySaving.set(false);
      return;
    }

    const when: { sensitivity?: DataSensitivity; taskCategory?: TaskCategory } = {};
    if (this.polWhenSensitivity) when.sensitivity = this.polWhenSensitivity;
    if (this.polWhenTask) when.taskCategory = this.polWhenTask;

    let policy: RoutingPolicy;
    if (this.polTier === 'hard_constraint') {
      const requireObj: {
        execution?: ExecutionTier;
        allowedProviders?: ProviderType[];
        maxCostUsd?: number;
      } = {};
      if (this.polRequireExecution) requireObj.execution = this.polRequireExecution;
      if (this.polRequireMaxCost !== null && this.polRequireMaxCost > 0) {
        requireObj.maxCostUsd = Number(this.polRequireMaxCost);
      }
      policy = {
        id,
        ...(this.polDescription.trim() ? { description: this.polDescription.trim() } : {}),
        tier: 'hard_constraint',
        enabled: true,
        priority: Number(this.polPriority),
        when,
        require: requireObj,
      };
    } else if (this.polTier === 'soft_preference') {
      policy = {
        id,
        ...(this.polDescription.trim() ? { description: this.polDescription.trim() } : {}),
        tier: 'soft_preference',
        enabled: true,
        priority: Number(this.polPriority),
        when,
        prefer: {
          strategy: this.polPreferStrategy,
          ...(this.polPreferMinPassRate !== null && this.polPreferMinPassRate > 0
            ? { minPassRate: Number(this.polPreferMinPassRate) }
            : {}),
        },
      };
    } else {
      policy = {
        id,
        ...(this.polDescription.trim() ? { description: this.polDescription.trim() } : {}),
        tier: 'default_strategy',
        enabled: true,
        priority: Number(this.polPriority),
        when,
        strategy: this.polDefaultStrategy,
      };
    }

    try {
      await this.state.upsertPolicy(policy);
      this.policySuccess.set(`Policy "${id}" saved and validated with 0 conflicts.`);
      this.polId = '';
      this.polDescription = '';
      this.showPolicyBuilder.set(false);
    } catch (err: unknown) {
      if (err instanceof ArbiterGateApiError) {
        this.policyError.set(`HTTP ${err.httpStatus} (${err.code ?? err.errorType}): ${err.message}`);
      } else if (err instanceof Error) {
        this.policyError.set(err.message);
      } else {
        this.policyError.set('Failed to save policy.');
      }
    } finally {
      this.policySaving.set(false);
    }
  }

  async togglePolicyEnabled(policy: RoutingPolicy): Promise<void> {
    this.policyError.set(null);
    this.policySuccess.set(null);
    try {
      await this.state.upsertPolicy({ ...policy, enabled: !policy.enabled });
      this.policySuccess.set(
        `Policy "${policy.id}" ${!policy.enabled ? 'enabled' : 'disabled'}.`
      );
    } catch (err: unknown) {
      this.policyError.set(err instanceof Error ? err.message : 'Failed to toggle policy.');
    }
  }

  async removePolicy(policyId: string): Promise<void> {
    this.policyError.set(null);
    this.policySuccess.set(null);
    try {
      await this.state.deletePolicy(policyId);
      this.policySuccess.set(`Policy "${policyId}" deleted.`);
    } catch (err: unknown) {
      this.policyError.set(err instanceof Error ? err.message : 'Failed to delete policy.');
    }
  }
}
