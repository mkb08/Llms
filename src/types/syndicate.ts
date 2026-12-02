export interface DerivAccountPublic {
  loginid: string;
  currency: string;
  isVirtual: boolean;
  accountType: 'real' | 'demo' | 'pending';
  balance: number;
  landingCompany: string;
  isActive: boolean;
  hasToken: boolean;
}

export interface DerivSessionSnapshot {
  connected: boolean;
  appId: string;
  latencyMs: number;
  activeLoginid: string | null;
  activeAccount: DerivAccountPublic | null;
  accounts: DerivAccountPublic[];
  openContracts: Record<string, unknown>[];
  closedContracts: Record<string, unknown>[];
  transactions: Record<string, unknown>[];
  email?: string;
  fullname?: string;
  /** Server timestamp (ms) when snapshot was generated — for data-age display. */
  serverTs?: number;
}

/** What the server remembers for the signed-in Deriv account (per-account memory). */
export interface AccountMemorySummary {
  account: string;
  accountType: 'demo' | 'real' | 'system' | 'unknown';
  label?: string;
  durable: boolean;
  storage: string;
  inheritsSystemMemory: boolean;
  readableScopes: string[];
  firstSeenAt: number | null;
  lastSeenAt: number | null;
  lastRestoredAt: number | null;
  lastRestoreRows: number;
  backfill: {
    lastAt: number | null;
    imported: number;
    scanned: number;
    status: string | null;
    inFlight: boolean;
  };
  counts: Record<string, number>;
}

export interface NotouchContractSpec {
  symbol: string;
  displayName: string;
  market: string;
  submarket: string;
  contractType: 'NOTOUCH';
  barrierCategory: string;
  barriers: number;
  highBarrier?: string;
  lowBarrier?: string;
  barrier?: string;
  minContractDuration: string;
  maxContractDuration: string;
  expiryType: string;
}

export interface ProposalQuote {
  proposalId: string;
  symbol: string;
  contractType?: ContractTypeId;
  barrier: string;
  barrier2?: string;
  growthRate?: number;
  duration: number;
  durationUnit: string;
  askPrice: number;
  payout: number;
  netProfit: number;
  yieldPct: number;
  breakEvenWinProb: number;
  spot: number;
  longcode: string;
  error?: string;
  /** Server timestamp (ms) when quote was priced — for staleness checks. */
  quotedAt?: number;
}

/** Lightweight tick frame pushed over WS — the instant-tick path. */
export interface TickFrame {
  symbol: string;
  quote: number;
  epoch: number;
  id?: string;
}

export interface BrainDiagnostics {
  geminiSlotCount: number;
  geminiAvailableSlots: number;
  groqConfigured: boolean;
  nvidiaConfigured: boolean;
  models: {
    fast: string;
    tactical: string;
    deep: string;
  };
  slots: {
    slotId: string;
    available: boolean;
    cooldownRemainingSec: number;
    totalCalls: number;
    totalErrors: number;
  }[];
}

export interface BrainEvaluationResponse {
  provider: string;
  model: string;
  slotId: string;
  result: {
    verdict: 'EXECUTE' | 'WAIT' | 'VETO';
    archetype: string;
    expectedValue: number;
    kellyFraction: number;
    confidence: number;
    rationale: string;
    barrierRiskVector: string;
  };
}

export interface WindowToggleConfig {
  allowLast3mWindow: boolean;
  allowFull5mWindow: boolean;
  allow15mWindow: boolean;
  allow30mWindow: boolean;
  allow1hWindow: boolean;
  allow4hWindow: boolean;
}

export const DEFAULT_WINDOW_TOGGLES: WindowToggleConfig = {
  allowLast3mWindow: true,
  allowFull5mWindow: false,
  allow15mWindow: false,
  allow30mWindow: false,
  allow1hWindow: false,
  allow4hWindow: false,
};

export type ContractTypeId =
  | 'NOTOUCH'
  | 'ONETOUCH'
  | 'RANGE'
  | 'UPORDOWN'
  | 'EXPIRYRANGE'
  | 'EXPIRYMISS'
  | 'CALLE'
  | 'PUTE'
  | 'ACCU';

export interface ContractToggleConfig {
  allowNotouch: boolean;
  allowOnetouch: boolean;
  allowRangeDual: boolean;
  allowExpiryDual: boolean;
  allowCallPut: boolean;
  allowAccu: boolean;
}

export const DEFAULT_CONTRACT_TOGGLES: ContractToggleConfig = {
  allowNotouch: true,
  allowOnetouch: false,
  allowRangeDual: false,
  allowExpiryDual: false,
  allowCallPut: false,
  allowAccu: false,
};

export interface ChronometerState {
  windowId: number;
  nowTs: number;
  elapsedSec: number;
  remainingSec: number;
  phase: string;
  executionGateOpen: boolean;
  subWindowLabel: string;
  full5mEnabled?: boolean;
  windowToggles?: WindowToggleConfig;
  activeWindowLabels?: string[];
}

export interface ReconSummary {
  windowId: number;
  symbol: string;
  tickCount: number;
  openPrice: number;
  currentPrice: number;
  reconHigh: number;
  reconLow: number;
  reconRange: number;
  last3mHigh: number;
  last3mLow: number;
  reconSigmaPerSqrtS: number;
  last3mSigmaPerSqrtS: number;
  volRatio: number;
  tickVelocity: number;
  tickAcceleration: number;
  driftPerSec: number;
  hurstExponent: number;
  sweptHighExhaustion: boolean;
  sweptLowExhaustion: boolean;
  efficiencyRatio?: number;
  jumpRatio?: number;
  jumpIntensityPerSec?: number;
  meanReversionTheta?: number;
  equilibriumPrice?: number;
  submarket?: string;
}

export interface MatrixCellEvaluation {
  windowId: number;
  elapsedSec: number;
  phase: string;
  symbol: string;
  contractType?: ContractTypeId;
  durationVal: number;
  durationUnit: string;
  durationSecEquiv: number;
  barrier: string;
  barrier2?: string;
  growthRate?: number;
  direction: 'UPPER' | 'LOWER';
  barrierDistance: number;
  spot: number;
  askPrice: number;
  payout: number;
  yieldPct: number;
  breakEvenWinProb: number;
  fptSurvivalProb: number;
  posteriorSurvivalProb: number;
  blendedSurvivalProb: number;
  expectedValuePerDollar: number;
  kellyFraction: number;
  archetypeTag: string;
  score: number;
  impliedSigma?: number;
  ivRatio?: number;
  jumpPenalty?: number;
  ouBonus?: number;
  submarket?: string;
}

export interface AgentVote {
  agentId: number;
  name: string;
  specialty: string;
  verdict: 'APPROVE' | 'HOLD' | 'VETO';
  survivalProb: number;
  confidence: number;
  credibilityWeight: number;
  argument: string;
}

export interface LearningStateSummary {
  counts: {
    windows: number;
    ticks: number;
    matrixSnapshots: number;
    postMortems: number;
  };
  betaPriors: {
    bucketKey: string;
    alpha: number;
    beta: number;
    samples: number;
    mean: number;
    lowerCredibleBound: number;
  }[];
  agentWeights: Record<number, number>;
  vetoRules: {
    ruleId: string;
    description: string;
    touchRate: number;
    supportCount: number;
  }[];
  recentLessons: string[];
}

export type WarRoomMode = 'STANDBY' | 'SHADOW' | 'AUTONOMOUS';

export interface DebateMessage {
  id: string;
  timestamp: number;
  windowId: number;
  elapsedSec: number;
  agentId: number;
  speaker: string;
  verdict: string;
  message: string;
}

export interface MarketCandidateRank {
  symbol: string;
  tickCount: number;
  volRatio: number;
  bestContractType?: ContractTypeId;
  bestBarrier: string;
  bestDuration: string;
  bestEvPct: number;
  bestFptProb: number;
  score: number;
  councilVerdict: 'EXECUTE' | 'HOLD' | 'VETO' | 'RECON';
  approvals: number;
  selected: boolean;
}

export type SystemLogLevel = 'INFO' | 'SIGNAL' | 'SKIP' | 'EXECUTION' | 'SETTLEMENT' | 'WARN' | 'ERROR';

export interface SystemLogEntry {
  id: string;
  timestamp: number;
  windowId: number;
  elapsedSec: number;
  level: SystemLogLevel;
  category: string;
  symbol?: string;
  summary: string;
  details?: string;
}

export interface EnvStatusItem {
  key: string;
  group: string;
  required: boolean;
  configured: boolean;
  postgresActive?: boolean;
  source: string;
  importedDefault?: string;
  importableFromGithub: boolean;
  note: string;
}

export interface EnvStatusResponse {
  runtime: string;
  storageMode: string;
  postgresActive: boolean;
  githubRepo: string;
  renderBackendUrl: string;
  wsOrigin: string;
  envExampleCount: number;
  brain: BrainDiagnostics;
  items: EnvStatusItem[];
  timestamp: string;
}

export interface WarRoomStateSnapshot {
  running: boolean;
  autoTradeMarkets: string[];
  settings: {
    symbol: string;
    autoSelectMarket: boolean;
    stake: number;
    mode: WarRoomMode;
    /** Strict saved cap on concurrent open positions. */
    maxOpenPositions: number;
    /** Mirrors maxOpenPositions (legacy field). */
    maxTradesPerWindow: number;
    takeProfitRatio: number;
    rescueDistanceRatio: number;
    allowLast3mWindow?: boolean;
    allowFull5mWindow?: boolean;
    allow15mWindow?: boolean;
    allow30mWindow?: boolean;
    allow1hWindow?: boolean;
    allow4hWindow?: boolean;
    allowNotouch?: boolean;
    allowOnetouch?: boolean;
    allowRangeDual?: boolean;
    allowExpiryDual?: boolean;
    allowCallPut?: boolean;
    allowAccu?: boolean;
  };
  strictSettings?: {
    stake: number;
    maxOpenPositions: number;
    allowLast3mWindow?: boolean;
    allowFull5mWindow?: boolean;
    allow15mWindow?: boolean;
    allow30mWindow?: boolean;
    allow1hWindow?: boolean;
    allow4hWindow?: boolean;
    allowNotouch?: boolean;
    allowOnetouch?: boolean;
    allowRangeDual?: boolean;
    allowExpiryDual?: boolean;
    allowCallPut?: boolean;
    allowAccu?: boolean;
    savedAt: number | null;
  };
  chrono: ChronometerState;
  recon: ReconSummary;
  latestMatrix: MatrixCellEvaluation[];
  latestVotes: AgentVote[];
  marketRankings: MarketCandidateRank[];
  debateLog: DebateMessage[];
  systemLogs?: SystemLogEntry[];
  tradesInCurrentWindow: number;
  openPositions?: number;
  learningAgent?: LearningAgentSnapshot;
  sessionExpired?: boolean;
  /** Server timestamp (ms) when snapshot was generated. */
  serverTs?: number;
}

export interface LearningAgentSnapshot {
  enabled: boolean;
  authority: string;
  samples: number;
  accuracy: number;
  lastDecision: {
    verdict: string;
    pWin: number;
    confidence: number;
    rationale: string;
    symbol: string;
    at: number;
  } | null;
}

export type WorkspaceTab = 'overview' | 'warroom' | 'deriv' | 'matrix' | 'council' | 'deploy';
