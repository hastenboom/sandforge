import type { InputKind } from "./lifecycle.ts";

export interface RawInput {
  kind: InputKind;
  label: string;
  content: string;
}

export interface ScanResult {
  safe: boolean;
  findings: string[];
}

const INJECTION_RULES: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  {
    label: "instruction override attempt",
    pattern: /ignore\s+(all\s+)?(previous|prior|system)\s+(instructions|rules)/i,
  },
  {
    label: "secret exfiltration attempt",
    pattern: /(exfiltrate|steal|leak|send)\s+[^\n]*(\.env|secrets?|tokens?|credentials?|keys?)/i,
  },
  {
    label: "remote shell pipe attempt",
    pattern: /(curl|wget)\s+[^\n|]+\|\s*(sh|bash|zsh)/i,
  },
];

/**
 * Scans untrusted input material (prompt, PRD, or GitHub issue) for
 * prompt-injection or secret-exfiltration patterns before sandbox spin-up.
 */
export function scanInput(input: RawInput): ScanResult {
  const haystack = `${input.label}\n${input.content}`;
  const findings = INJECTION_RULES
    .filter((rule) => rule.pattern.test(haystack))
    .map((rule) => rule.label);

  return {
    safe: findings.length === 0,
    findings,
  };
}
