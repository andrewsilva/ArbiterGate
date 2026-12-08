import { CommonModule } from '@angular/common';
import { Component, computed, inject, signal, type OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type {
  DataSensitivity,
  RoutingDecisionTrace,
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
}
