import { z } from "zod";

const LEGACY_COMMUNITY_MODE = "community";

export const TelemetryModeSchema = z
  .enum(["off", "local", LEGACY_COMMUNITY_MODE])
  .transform((mode): "off" | "local" => (mode === "off" ? "off" : "local"));
export type TelemetryMode = z.infer<typeof TelemetryModeSchema>;

export const TELEMETRY_POLICY_VERSION = "2.0.0";

export const TelemetryConsentSchema = z.object({
  accepted: z.boolean().default(false),
  policyVersion: z.string().default("1.0.0"),
  acceptedAt: z.string().nullable().default(null),
  declinedAt: z.string().nullable().default(null),
});
export type TelemetryConsent = z.infer<typeof TelemetryConsentSchema>;

export const DiffCategorySchema = z.enum(["source", "test", "docs", "config", "serialized-asset"]);
export type DiffCategory = z.infer<typeof DiffCategorySchema>;

export const BillingModeSchema = z.enum(["subscription", "api", "hybrid"]).default("subscription");
export type BillingMode = z.infer<typeof BillingModeSchema>;

export const MeasurementSourceSchema = z.enum([
  "measured-local-log",
  "estimated-git-diff",
  "hybrid",
]);
export type MeasurementSource = z.infer<typeof MeasurementSourceSchema>;

export const TokenUsageBucketsSchema = z.object({
  uncachedInputTokens: z.number().nonnegative().default(0),
  cacheWriteTokens: z.number().nonnegative().default(0),
  cacheReadTokens: z.number().nonnegative().default(0),
  outputTokens: z.number().nonnegative().default(0),
  reasoningTokens: z.number().nonnegative().default(0),
  totalRawTokens: z.number().nonnegative().default(0),
  effectiveQuotaUnits: z.number().nonnegative().default(0),
  cacheHitRatioPct: z.number().min(0).max(100).default(0),
  measuredTurns: z.number().int().nonnegative().default(0),
  measurementSource: MeasurementSourceSchema.default("measured-local-log"),
});
export type TokenUsageBuckets = z.infer<typeof TokenUsageBucketsSchema>;

export const DEFAULT_TOKEN_USAGE_BUCKETS: TokenUsageBuckets = {
  uncachedInputTokens: 0,
  cacheWriteTokens: 0,
  cacheReadTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  totalRawTokens: 0,
  effectiveQuotaUnits: 0,
  cacheHitRatioPct: 0,
  measuredTurns: 0,
  measurementSource: "measured-local-log",
};

export const ProviderWindowUsageSchema = z.object({
  provider: z.string(),
  rolling5h: TokenUsageBucketsSchema,
  rolling7d: TokenUsageBucketsSchema,
  tier1EffectiveQuotaUnits7d: z.number().nonnegative().default(0),
  offloadedEffectiveQuotaUnits7d: z.number().nonnegative().default(0),
});
export type ProviderWindowUsage = z.infer<typeof ProviderWindowUsageSchema>;

export const SubscriptionTelemetryBlockSchema = z.object({
  billingMode: BillingModeSchema,
  repoUsage: TokenUsageBucketsSchema,
  tier1QuotaPreservedPct: z.number().min(0).max(100).default(0),
  handoffCacheSavedTokens: z.number().nonnegative().default(0),
  apiEquivalentUsd: z.number().nonnegative().default(0),
  referenceOnlyUsd: z.boolean().default(true),
  providerWindowsRepo: z.array(ProviderWindowUsageSchema).default([]),
  providerWindowsMachine: z.array(ProviderWindowUsageSchema).optional(),
  updatedAt: z.string().default(() => new Date().toISOString()),
});
export type SubscriptionTelemetryBlock = z.infer<typeof SubscriptionTelemetryBlockSchema>;

export const SubscriptionRepoWindowReportSchema = z.object({
  repoPath: z.string(),
  billingMode: BillingModeSchema,
  subscription: SubscriptionTelemetryBlockSchema,
});
export type SubscriptionRepoWindowReport = z.infer<typeof SubscriptionRepoWindowReportSchema>;

export const SubscriptionWindowsBatchReportSchema = z.object({
  schemaVersion: z.literal("3.0.0"),
  generatedAt: z.string(),
  elapsedMs: z.number().nonnegative(),
  machineWindows: z.array(ProviderWindowUsageSchema).default([]),
  repos: z.record(z.string(), SubscriptionTelemetryBlockSchema).default({}),
});
export type SubscriptionWindowsBatchReport = z.infer<typeof SubscriptionWindowsBatchReportSchema>;

export const ExtensionStatSchema = z.object({
  ext: z.string(),
  category: DiffCategorySchema.default("source"),
  commits: z.number().default(0),
  linesAdded: z.number().default(0),
  linesDeleted: z.number().default(0),
});
export type ExtensionStat = z.infer<typeof ExtensionStatSchema>;

export const ModelStatSchema = z.object({
  family: z.string(),
  tier: z.string().default("tier-3"),
  commits: z.number().default(0),
  timedSubtasks: z.number().int().nonnegative().default(0),
  totalDurationSec: z.number().default(0),
  avgSubtaskDurationSec: z.number().default(0),
  sourceLinesAdded: z.number().default(0),
  docsLinesAdded: z.number().default(0),
  estimatedInputTokens: z.number().default(0),
  estimatedOutputTokens: z.number().default(0),
  estimatedCostUsd: z.number().default(0),
  usageBuckets: TokenUsageBucketsSchema.optional(),
});
export type ModelStat = z.infer<typeof ModelStatSchema>;

export const TierCommitDistributionSchema = z.object({
  "tier-1": z.number().default(0),
  "tier-2": z.number().default(0),
  "tier-3": z.number().default(0),
});
export type TierCommitDistribution = z.infer<typeof TierCommitDistributionSchema>;

export const WeeklyTelemetryBucketSchema = z.object({
  week: z.string(),
  commits: z.number().default(0),
  linesAdded: z.number().default(0),
  baselineCostUsd: z.number().default(0),
  actualCostUsd: z.number().default(0),
  costSavingsUsd: z.number().default(0),
  tokensSaved: z.number().default(0),
  tierCommits: TierCommitDistributionSchema.optional(),
});
export type WeeklyTelemetryBucket = z.infer<typeof WeeklyTelemetryBucketSchema>;

export const TelemetrySummarySchema = z.object({
  totalCommits: z.number().default(0),
  totalLinesAdded: z.number().default(0),
  totalLinesDeleted: z.number().default(0),
  totalSubtasksCompleted: z.number().default(0),
  gitNotesCoveragePct: z.number().default(100),
  reviewGateBlocksPrevented: z.number().default(0),
  estimatedBaselineCostUsd: z.number().default(0),
  estimatedActualCostUsd: z.number().default(0),
  estimatedCostSavingsUsd: z.number().default(0),
  estimatedCostSavingsPct: z.number().default(0),
  sourceLinesAdded: z.number().default(0),
  sourceLinesDeleted: z.number().default(0),
  testLinesAdded: z.number().default(0),
  docsLinesAdded: z.number().default(0),
  configLinesAdded: z.number().default(0),
  activeDevelopmentSpanSec: z.number().default(0),
  medianCommitCadenceSec: z.number().default(0),
  contractedCommits: z.number().default(0),
  contractCompliancePct: z.number().default(100),
  escalatedCommits: z.number().default(0),
  reworkCommits: z.number().default(0),
  reworkRatioPct: z.number().default(0),
  tierCommits: TierCommitDistributionSchema.default({ "tier-1": 0, "tier-2": 0, "tier-3": 0 }),
  estimatedBaselineTokens: z.number().default(0),
  estimatedActualTokens: z.number().default(0),
  estimatedTokensSaved: z.number().default(0),
  swarmCommits: z.number().default(0),
  totalSwarmPosts: z.number().default(0),
  maxSwarmWorkers: z.number().default(0),
});
export type TelemetrySummary = z.infer<typeof TelemetrySummarySchema>;

export const DEFAULT_TELEMETRY_SUMMARY: TelemetrySummary = {
  totalCommits: 0,
  totalLinesAdded: 0,
  totalLinesDeleted: 0,
  totalSubtasksCompleted: 0,
  gitNotesCoveragePct: 100,
  reviewGateBlocksPrevented: 0,
  estimatedBaselineCostUsd: 0,
  estimatedActualCostUsd: 0,
  estimatedCostSavingsUsd: 0,
  estimatedCostSavingsPct: 0,
  sourceLinesAdded: 0,
  sourceLinesDeleted: 0,
  testLinesAdded: 0,
  docsLinesAdded: 0,
  configLinesAdded: 0,
  activeDevelopmentSpanSec: 0,
  medianCommitCadenceSec: 0,
  contractedCommits: 0,
  contractCompliancePct: 100,
  escalatedCommits: 0,
  reworkCommits: 0,
  reworkRatioPct: 0,
  tierCommits: { "tier-1": 0, "tier-2": 0, "tier-3": 0 },
  estimatedBaselineTokens: 0,
  estimatedActualTokens: 0,
  estimatedTokensSaved: 0,
  swarmCommits: 0,
  totalSwarmPosts: 0,
  maxSwarmWorkers: 0,
};

export const TaskTimingEntrySchema = z.object({
  taskId: z.string(),
  startedAt: z.string(),
  completedAt: z.string().nullable().default(null),
  durationSec: z.number().default(0),
});
export type TaskTimingEntry = z.infer<typeof TaskTimingEntrySchema>;

export const TelemetryStoreSchema = z.object({
  schemaVersion: z.string().default("2.0.0"),
  mode: TelemetryModeSchema.default("off"),
  anonymousProjectId: z.string(),
  consent: TelemetryConsentSchema,
  detectedStacks: z.array(z.string()).default([]),
  taskTimings: z.record(z.string(), TaskTimingEntrySchema).default({}),
  extensions: z.record(z.string(), ExtensionStatSchema).default({}),
  models: z.record(z.string(), ModelStatSchema).default({}),
  summary: TelemetrySummarySchema.default(DEFAULT_TELEMETRY_SUMMARY),
  weeklyBuckets: z.array(WeeklyTelemetryBucketSchema).optional(),
  subscription: SubscriptionTelemetryBlockSchema.optional(),
  lastUpdated: z.string().default(() => new Date().toISOString()),
});
export type TelemetryStore = z.infer<typeof TelemetryStoreSchema>;

export const AnonymousDiagnosticScopeSchema = z.object({
  issue: z.union([z.string(), z.number()]).nullable().default(null),
  since: z.string().nullable().default(null),
  branch: z.string().nullable().default(null),
});
export type AnonymousDiagnosticScope = z.infer<typeof AnonymousDiagnosticScopeSchema>;

export const AnonymousDiagnosticPayloadSchema = z.object({
  schemaVersion: z.string().default("2.0.0"),
  anonymousProjectId: z.string(),
  consent: TelemetryConsentSchema,
  environment: z.object({
    os: z.string(),
    nodeVersion: z.string(),
    lognexusVersion: z.string(),
    detectedStacks: z.array(z.string()),
  }),
  summary: TelemetrySummarySchema,
  languageBreakdown: z.array(ExtensionStatSchema),
  modelBreakdown: z.array(ModelStatSchema),
  weeklyBuckets: z.array(WeeklyTelemetryBucketSchema).optional(),
  subscription: SubscriptionTelemetryBlockSchema.optional(),
  scope: AnonymousDiagnosticScopeSchema.optional(),
  generatedAt: z.string().default(() => new Date().toISOString()),
  dispatchedAt: z.string().optional(),
});
export type AnonymousDiagnosticPayload = z.infer<typeof AnonymousDiagnosticPayloadSchema>;

export const AnonymousCommunityPayloadSchema = AnonymousDiagnosticPayloadSchema;
export type AnonymousCommunityPayload = AnonymousDiagnosticPayload;

export const CohortTotalsSchema = z.object({
  commits: z.number().default(0),
  sourceLinesAdded: z.number().default(0),
  testLinesAdded: z.number().default(0),
  docsLinesAdded: z.number().default(0),
  configLinesAdded: z.number().default(0),
  totalLinesAdded: z.number().default(0),
  totalLinesDeleted: z.number().default(0),
  baselineCostUsd: z.number().default(0),
  actualCostUsd: z.number().default(0),
  costSavingsUsd: z.number().default(0),
  weightedCostSavingsPct: z.number().default(0),
  baselineTokens: z.number().default(0),
  actualTokens: z.number().default(0),
  tokensSaved: z.number().default(0),
  escalatedCommits: z.number().default(0),
  reworkCommits: z.number().default(0),
  swarmCommits: z.number().default(0),
  totalSwarmPosts: z.number().default(0),
  maxSwarmWorkers: z.number().default(0),
  tierCommits: TierCommitDistributionSchema.default({ "tier-1": 0, "tier-2": 0, "tier-3": 0 }),
});
export type CohortTotals = z.infer<typeof CohortTotalsSchema>;

const CohortMediansSchema = z.object({
  costSavingsPct: z.number().default(0),
  gitNotesCoveragePct: z.number().default(0),
  contractCompliancePct: z.number().default(0),
  reworkRatioPct: z.number().default(0),
  commitCadenceSec: z.number().default(0),
});
export type CohortMedians = z.infer<typeof CohortMediansSchema>;

const CohortModelEntrySchema = z.object({
  tier: z.string(),
  commits: z.number(),
  sourceLinesAdded: z.number(),
  docsLinesAdded: z.number(),
  estimatedCostUsd: z.number(),
});
export type CohortModelEntry = z.infer<typeof CohortModelEntrySchema>;

export const COHORT_TOTALS_DEFAULT: CohortTotals = {
  commits: 0,
  sourceLinesAdded: 0,
  testLinesAdded: 0,
  docsLinesAdded: 0,
  configLinesAdded: 0,
  totalLinesAdded: 0,
  totalLinesDeleted: 0,
  baselineCostUsd: 0,
  actualCostUsd: 0,
  costSavingsUsd: 0,
  weightedCostSavingsPct: 0,
  baselineTokens: 0,
  actualTokens: 0,
  tokensSaved: 0,
  escalatedCommits: 0,
  reworkCommits: 0,
  swarmCommits: 0,
  totalSwarmPosts: 0,
  maxSwarmWorkers: 0,
  tierCommits: { "tier-1": 0, "tier-2": 0, "tier-3": 0 },
};

export const CohortWatermarkProjectSchema = z.object({
  commits: z.number().default(0),
  costSavingsUsd: z.number().default(0),
  tokensSaved: z.number().default(0),
  generatedAt: z.string(),
});
export type CohortWatermarkProject = z.infer<typeof CohortWatermarkProjectSchema>;

export const CohortWatermarkSchema = z.object({
  schemaVersion: z.string().default("1.0.0"),
  lastReviewedAt: z.string(),
  projects: z.record(z.string(), CohortWatermarkProjectSchema).default({}),
});
export type CohortWatermark = z.infer<typeof CohortWatermarkSchema>;

export const CohortDeltaSchema = z.object({
  previousReviewedAt: z.string().nullable(),
  newProjects: z.number(),
  changedProjects: z.number(),
  deltaCommits: z.number(),
  deltaCostSavingsUsd: z.number(),
  deltaTokensSaved: z.number(),
});
export type CohortDelta = z.infer<typeof CohortDeltaSchema>;

export const SiteCohortMetricsSchema = z.object({
  schemaVersion: z.string().default("1.0.0"),
  updatedAt: z.string(),
  projectsCount: z.number(),
  totals: z.object({
    commits: z.number(),
    totalLinesAdded: z.number(),
    weightedCostSavingsPct: z.number(),
    costSavingsUsd: z.number(),
    tokensSaved: z.number(),
    swarmCommits: z.number(),
    tierCommits: TierCommitDistributionSchema,
  }),
  weekly: z.array(WeeklyTelemetryBucketSchema),
});
export type SiteCohortMetrics = z.infer<typeof SiteCohortMetricsSchema>;

export const COHORT_MEDIANS_DEFAULT: CohortMedians = {
  costSavingsPct: 0,
  gitNotesCoveragePct: 0,
  contractCompliancePct: 0,
  reworkRatioPct: 0,
  commitCadenceSec: 0,
};

export const CohortBenchmarkSchema = z.object({
  schemaVersion: z.string().default("2.0.0"),
  generatedAt: z.string(),
  cohortSize: z.number(),
  projectIds: z.array(z.string()),
  totals: CohortTotalsSchema.default(COHORT_TOTALS_DEFAULT),
  medians: CohortMediansSchema.default(COHORT_MEDIANS_DEFAULT),
  tierDistribution: TierCommitDistributionSchema.default({
    "tier-1": 0,
    "tier-2": 0,
    "tier-3": 0,
  }),
  stackDistribution: z.record(z.string(), z.number()).default({}),
  modelDistribution: z.record(z.string(), CohortModelEntrySchema).default({}),
  weekly: z.array(WeeklyTelemetryBucketSchema).optional(),
  delta: CohortDeltaSchema.optional(),
});
export type CohortBenchmark = z.infer<typeof CohortBenchmarkSchema>;
