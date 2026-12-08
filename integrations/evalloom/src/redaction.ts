const REDACT_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}\b/gi,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
];

export type CaptureMode = 'redacted' | 'metadata_only';

export function redactEdgeText(value: string): string {
  let out = value;
  for (const pattern of REDACT_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }
  return out;
}
