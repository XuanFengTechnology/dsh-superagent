/** Validation bounds shared between host schemas and management panel forms. */
export const LIMITS = {
  ruleName: 100,
  ruleInstruction: 2000,
  evalTimeoutSeconds: { min: 30, max: 600 },
  maxWorkers: { min: 1, max: 16 },
  prepareCommand: 4000,
  promptMaxChars: { min: 1000, max: 1_000_000 },
  admissionContextMaxPages: { min: 1, max: 100 },
  admissionContextTimeoutMs: { min: 1, max: 90_000 },
  masterContextMaxChars: { min: 0, max: 2_000_000 },
  masterContextKeepTurns: { min: 1, max: 100 },
  masterContextMinTurns: { min: 1, max: 1000 },
  masterContextMinReductionPercent: { min: 1, max: 99 },
} as const
