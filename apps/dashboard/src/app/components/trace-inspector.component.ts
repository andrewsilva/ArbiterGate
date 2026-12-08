import { CommonModule } from '@angular/common';
import { Component, Input, signal } from '@angular/core';
import type { RoutingDecisionTrace } from '@arbitergate/contracts';

@Component({
  selector: 'ag-trace-inspector',
  standalone: true,
  imports: [CommonModule],
  template: `
    @if (trace) {
      <div class="trace-root">
        <!-- Winner or Fail-Closed Status Banner -->
        @if (trace.selected) {
          <div class="winner-banner">
            <div class="winner-main">
              <span class="winner-label">Selected Winner</span>
              <div class="winner-model mono">{{ trace.selected.modelId }}</div>
              <div class="winner-tags">
                <span
                  class="pill"
                  [class.pill-emerald]="trace.selected.execution === 'local'"
                  [class.pill-sky]="trace.selected.execution === 'cloud'"
                >
                  {{ trace.selected.execution.toUpperCase() }}
                </span>
                <span class="pill pill-slate">{{ trace.selected.provider }}</span>
                <span class="pill pill-violet">strategy: {{ trace.strategy }}</span>
                @if (trace.sensitivity) {
                  <span
                    class="pill"
                    [class.pill-rose]="trace.sensitivity === 'restricted'"
                    [class.pill-amber]="trace.sensitivity === 'confidential'"
                    [class.pill-slate]="trace.sensitivity === 'public' || trace.sensitivity === 'internal'"
                  >
                    sensitivity: {{ trace.sensitivity }}
                  </span>
                }
              </div>
            </div>
            <div class="winner-metrics">
              <div class="mini-stat">
                <span class="mini-label">Score</span>
                <span class="mini-val mono">{{ trace.selected.score.toFixed(4) }}</span>
              </div>
              <div class="mini-stat">
                <span class="mini-label">Est. Cost</span>
                <span class="mini-val mono">\${{ trace.selected.estimatedCostUsd.toFixed(6) }}</span>
              </div>
              <div class="mini-stat">
                <span class="mini-label">Decision</span>
                <span class="mini-val mono">{{ trace.decisionLatencyMs }} ms</span>
              </div>
            </div>
          </div>
        } @else {
          <div class="fail-closed-banner">
            <div class="fail-title">
              FAIL-CLOSED BLOCKED — Zero Unauthorized Fallbacks
              @if (httpStatus) {
                <span class="pill pill-rose">HTTP {{ httpStatus }}</span>
              }
            </div>
            <p class="fail-msg">
              {{ errorMessage || 'No registered model satisfies active hard constraints and operational health checks.' }}
            </p>
            <div class="winner-tags">
              <span class="pill pill-violet">strategy: {{ trace.strategy }}</span>
              @if (trace.sensitivity) {
                <span class="pill pill-rose">sensitivity: {{ trace.sensitivity }}</span>
              }
              <span class="pill pill-slate mono">decision: {{ trace.decisionLatencyMs }} ms</span>
            </div>
          </div>
        }

        <!-- Metadata Row: Classification + Eval Profile + Fallbacks -->
        <div class="meta-grid">
          @if (trace.taskClassification) {
            <div class="sub-panel">
              <div class="sub-label">Task Classification</div>
              <div class="sub-row">
                <span class="pill pill-sky">{{ trace.taskClassification.category }}</span>
                <span class="pill pill-amber">complexity: {{ trace.taskClassification.complexity }}</span>
                <span class="pill pill-slate">{{ (trace.taskClassification.confidence * 100).toFixed(0) }}% conf</span>
                <span class="pill pill-slate">{{ trace.taskClassification.source }}</span>
              </div>
              @if (trace.taskClassification.signals.length > 0) {
                <div class="signals-list">
                  @for (sig of trace.taskClassification.signals; track sig) {
                    <span class="signal-chip mono">{{ sig }}</span>
                  }
                </div>
              }
            </div>
          }

          <div class="sub-panel">
            <div class="sub-label">Policy-Safe Fallback Chain</div>
            @if (trace.fallbackOrder.length > 0) {
              <div class="sub-row">
                @for (fb of trace.fallbackOrder; track fb; let idx = $index) {
                  <span class="signal-chip mono">#{{ idx + 1 }} {{ fb }}</span>
                }
              </div>
            } @else {
              <span class="muted-note">No fallback candidates (pinned or single compliant model).</span>
            }
            @if (trace.evaluationProfileVersion) {
              <div class="eval-note">
                EvalLoom Profile: <code class="mono">{{ trace.evaluationProfileVersion }}</code>
              </div>
            }
            @if (trace.fallbackReason) {
              <div class="eval-note">
                Fallback Note: <code class="mono">{{ trace.fallbackReason }}</code>
              </div>
            }
          </div>
        </div>

        <!-- Applied Policies -->
        @if (trace.appliedPolicies.length > 0) {
          <div class="section">
            <div class="sub-label">Applied Policies ({{ trace.appliedPolicies.length }})</div>
            <div class="policy-chips">
              @for (p of trace.appliedPolicies; track p.id + p.effect) {
                <div class="policy-item">
                  <span
                    class="pill"
                    [class.pill-rose]="p.tier === 'hard_constraint'"
                    [class.pill-sky]="p.tier === 'soft_preference'"
                    [class.pill-slate]="p.tier === 'default_strategy'"
                  >
                    {{ p.tier }}
                  </span>
                  <span class="mono policy-id">{{ p.id }}</span>
                  <span class="policy-effect">{{ p.effect }}</span>
                </div>
              }
            </div>
          </div>
        }

        <!-- Eliminated Candidates -->
        <div class="section">
          <div class="section-head">
            <div class="sub-label">Eliminated Candidates ({{ trace.eliminatedCandidates.length }})</div>
            <button type="button" class="btn btn-ghost btn-sm" (click)="showRaw.set(!showRaw())">
              {{ showRaw() ? 'Hide Raw JSON' : 'Show Raw JSON' }}
            </button>
          </div>

          @if (trace.eliminatedCandidates.length > 0) {
            <table class="data-table">
              <thead>
                <tr>
                  <th>Model</th>
                  <th>Reason Code</th>
                  <th>Policy</th>
                  <th>Detail</th>
                </tr>
              </thead>
              <tbody>
                @for (e of trace.eliminatedCandidates; track e.modelId + e.reason) {
                  <tr>
                    <td class="mono">{{ e.modelId }}</td>
                    <td><span class="pill pill-rose mono">{{ e.reason }}</span></td>
                    <td class="mono">{{ e.policyId || '—' }}</td>
                    <td class="detail-cell">{{ e.detail || '—' }}</td>
                  </tr>
                }
              </tbody>
            </table>
          } @else {
            <p class="muted-note">Zero candidates eliminated — all registered models were eligible.</p>
          }
        </div>

        @if (showRaw()) {
          <pre class="json-view">{{ trace | json }}</pre>
        }
      </div>
    }
  `,
  styles: [
    `
      .trace-root {
        display: flex;
        flex-direction: column;
        gap: 14px;
      }
      .winner-banner {
        display: flex;
        justify-content: space-between;
        align-items: center;
        flex-wrap: wrap;
        gap: 14px;
        padding: 16px 18px;
        border-radius: 12px;
        background: linear-gradient(135deg, rgba(16, 185, 129, 0.1), rgba(56, 189, 248, 0.08));
        border: 1px solid rgba(52, 211, 153, 0.3);
      }
      .winner-label {
        font-size: 11px;
        text-transform: uppercase;
        letter-spacing: 0.08em;
        color: var(--emerald);
        font-weight: 700;
      }
      .winner-model {
        font-size: 18px;
        font-weight: 700;
        color: var(--text-primary);
        margin: 2px 0 8px;
      }
      .winner-tags {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
      }
      .winner-metrics {
        display: flex;
        gap: 18px;
      }
      .mini-stat {
        display: flex;
        flex-direction: column;
        align-items: flex-end;
      }
      .mini-label {
        font-size: 11px;
        color: var(--text-secondary);
      }
      .mini-val {
        font-size: 15px;
        font-weight: 700;
        color: var(--text-primary);
      }
      .fail-closed-banner {
        padding: 16px 18px;
        border-radius: 12px;
        background: rgba(251, 113, 133, 0.09);
        border: 1px solid rgba(251, 113, 133, 0.38);
      }
      .fail-title {
        display: flex;
        align-items: center;
        gap: 10px;
        font-weight: 700;
        font-size: 14px;
        color: var(--rose);
      }
      .fail-msg {
        margin: 8px 0 10px;
        font-size: 13px;
        color: var(--text-primary);
      }
      .meta-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
        gap: 12px;
      }
      .sub-panel {
        background: var(--bg-canvas);
        border: 1px solid var(--border-subtle);
        border-radius: 10px;
        padding: 12px 14px;
      }
      .sub-label {
        font-size: 11px;
        text-transform: uppercase;
        letter-spacing: 0.06em;
        color: var(--text-muted);
        font-weight: 600;
        margin-bottom: 8px;
      }
      .sub-row {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
      }
      .signals-list {
        display: flex;
        flex-wrap: wrap;
        gap: 5px;
        margin-top: 8px;
      }
      .signal-chip {
        font-size: 11px;
        padding: 2px 7px;
        border-radius: 5px;
        background: var(--bg-elevated);
        color: var(--text-secondary);
        border: 1px solid var(--border-subtle);
      }
      .eval-note {
        margin-top: 8px;
        font-size: 12px;
        color: var(--text-secondary);
      }
      .section-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 6px;
      }
      .policy-chips {
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .policy-item {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
        padding: 7px 10px;
        background: var(--bg-canvas);
        border: 1px solid var(--border-subtle);
        border-radius: 8px;
        font-size: 12.5px;
      }
      .policy-id {
        font-weight: 600;
        color: var(--text-primary);
      }
      .policy-effect {
        color: var(--text-secondary);
      }
      .detail-cell {
        color: var(--text-secondary);
      }
      .muted-note {
        margin: 0;
        font-size: 12px;
        color: var(--text-muted);
      }
    `,
  ],
})
export class TraceInspectorComponent {
  @Input() trace: RoutingDecisionTrace | null = null;
  @Input() httpStatus?: number;
  @Input() errorMessage?: string;

  readonly showRaw = signal(false);
}
