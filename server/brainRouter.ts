import { GoogleGenAI, Type } from '@google/genai';

interface KeySlot {
  id: string;
  key: string;
  cooldownUntil: number;
  totalCalls: number;
  totalErrors: number;
  lastError: string | null;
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

export interface Last3MinEvaluationInput {
  symbol: string;
  elapsedWindowSec: number;
  spot: number;
  reconHigh: number;
  reconLow: number;
  candidateBarrier: string;
  durationSec: number;
  payoutYieldPct: number;
  breakEvenWinProb: number;
  estimatedSurvivalProb: number;
}

export interface Last3MinEvaluationOutput {
  verdict: 'EXECUTE' | 'WAIT' | 'VETO';
  archetype: 'POST_SWEEP_EXHAUSTION' | 'UNILATERAL_DRIFT_AWAY' | 'THETA_CRUSH' | 'RED_TEAM_VETO';
  expectedValue: number;
  kellyFraction: number;
  confidence: number;
  rationale: string;
  barrierRiskVector: string;
}

export class CognitiveBrainRouter {
  private slots: KeySlot[] = [];
  private cursor = 0;
  private readonly modelFast = 'gemini-3.1-flash-lite';
  private readonly modelTactical = 'gemini-4-hydrogen';
  private readonly modelDeep = 'gemini-4-hydrogen';

  constructor() {
    this.loadKeys();
  }

  private loadKeys(): void {
    const keys: string[] = [];
    const primary = (process.env.GEMINI_API_KEY || '').trim();
    if (primary && primary !== 'MY_GEMINI_API_KEY') {
      keys.push(primary);
    }
    const pool = (process.env.GEMINI_API_KEYS || '')
      .split(',')
      .map((k) => k.trim())
      .filter((k) => k && k !== 'MY_GEMINI_API_KEY');
    for (const k of pool) {
      if (!keys.includes(k)) keys.push(k);
    }

    this.slots = keys.map((key, index) => ({
      id: `gemini-slot-${index + 1}`,
      key,
      cooldownUntil: 0,
      totalCalls: 0,
      totalErrors: 0,
      lastError: null,
    }));
  }

  public getDiagnostics(): BrainDiagnostics {
    const now = Date.now();
    return {
      geminiSlotCount: this.slots.length,
      geminiAvailableSlots: this.slots.filter((s) => now >= s.cooldownUntil).length,
      groqConfigured: Boolean((process.env.GROQ_API_KEY || '').trim()),
      nvidiaConfigured: Boolean((process.env.NVIDIA_NIM_API_KEY || '').trim()),
      models: {
        fast: this.modelFast,
        tactical: this.modelTactical,
        deep: this.modelDeep,
      },
      slots: this.slots.map((s) => ({
        slotId: s.id,
        available: now >= s.cooldownUntil,
        cooldownRemainingSec: Math.max(0, Math.round((s.cooldownUntil - now) / 100) / 10),
        totalCalls: s.totalCalls,
        totalErrors: s.totalErrors,
      })),
    };
  }

  private nextAvailableSlot(): KeySlot | null {
    if (this.slots.length === 0) {
      this.loadKeys();
    }
    if (this.slots.length === 0) return null;
    const now = Date.now();
    for (let offset = 0; offset < this.slots.length; offset++) {
      const idx = (this.cursor + offset) % this.slots.length;
      const slot = this.slots[idx];
      if (now >= slot.cooldownUntil) {
        this.cursor = (idx + 1) % this.slots.length;
        return slot;
      }
    }
    return null;
  }

  public async evaluateLast3MinCandidate(
    input: Last3MinEvaluationInput,
    tier: 'fast' | 'tactical' | 'deep' = 'tactical'
  ): Promise<{ provider: string; model: string; slotId: string; result: Last3MinEvaluationOutput }> {
    const model = tier === 'fast' ? this.modelFast : tier === 'deep' ? this.modelDeep : this.modelTactical;
    const systemInstruction =
      'You are the NOTOUCH Last-3-Minutes Quantitative Arbiter. Analyze the 5-minute window state (Minutes 0-2 recon extremes vs remaining seconds in Minutes 2-5) and emit strict JSON advising whether to EXECUTE, WAIT, or VETO a Deriv NOTOUCH barrier trade. Enforce positive EV and asymmetric survival.';

    const prompt = [
      `Symbol: ${input.symbol}`,
      `Elapsed 5m Window Seconds: ${input.elapsedWindowSec}s / 300s (Remaining T=${Math.max(0, 300 - input.elapsedWindowSec)}s)`,
      `Current Spot: ${input.spot}`,
      `Min 0-2 Recon Range: High=${input.reconHigh}, Low=${input.reconLow}`,
      `Candidate NOTOUCH Barrier: ${input.candidateBarrier} | Duration: ${input.durationSec}s`,
      `Deriv Payout Yield: ${input.payoutYieldPct}% | Break-Even Survival Prob: ${(input.breakEvenWinProb * 100).toFixed(2)}%`,
      `Stochastic FPT Survival Estimate: ${(input.estimatedSurvivalProb * 100).toFixed(2)}%`,
    ].join('\n');

    let lastError: Error | null = null;
    const attempts = Math.max(1, this.slots.length);

    for (let i = 0; i < attempts; i++) {
      const slot = this.nextAvailableSlot();
      if (!slot) break;
      slot.totalCalls += 1;

      try {
        const ai = new GoogleGenAI({
          apiKey: slot.key,
          httpOptions: {
            headers: {
              'User-Agent': 'aistudio-build',
            },
          },
        });

        const response = await ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            systemInstruction,
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                verdict: { type: Type.STRING, description: 'EXECUTE, WAIT, or VETO' },
                archetype: {
                  type: Type.STRING,
                  description:
                    'POST_SWEEP_EXHAUSTION, UNILATERAL_DRIFT_AWAY, THETA_CRUSH, or RED_TEAM_VETO',
                },
                expectedValue: { type: Type.NUMBER, description: 'Net expected value per $1 staked' },
                kellyFraction: { type: Type.NUMBER, description: 'Recommended fractional Kelly (0 to 0.025)' },
                confidence: { type: Type.NUMBER, description: 'Confidence score between 0 and 1' },
                rationale: { type: Type.STRING, description: 'Concise quantitative justification' },
                barrierRiskVector: { type: Type.STRING, description: 'Primary tail risk that could touch barrier' },
              },
              required: [
                'verdict',
                'archetype',
                'expectedValue',
                'kellyFraction',
                'confidence',
                'rationale',
                'barrierRiskVector',
              ],
            },
          },
        });

        const raw = (response.text ?? '').trim();
        if (!raw) throw new Error('Empty response from Gemini model.');
        const parsed = JSON.parse(raw) as Last3MinEvaluationOutput;
        return {
          provider: 'google-gemini',
          model,
          slotId: slot.id,
          result: parsed,
        };
      } catch (err) {
        slot.totalErrors += 1;
        const msg = err instanceof Error ? err.message : String(err);
        slot.lastError = msg;
        lastError = err instanceof Error ? err : new Error(msg);
        if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED') || msg.toLowerCase().includes('quota')) {
          slot.cooldownUntil = Date.now() + 60_000;
        }
      }
    }

    // Extensible Groq / Nvidia NIM server-side slots
    const groqKey = (process.env.GROQ_API_KEY || '').trim();
    if (groqKey) {
      const res = await this.callOpenAICompatible(
        'https://api.groq.com/openai/v1/chat/completions',
        groqKey,
        'llama-3.3-70b-versatile',
        systemInstruction,
        prompt
      );
      return { provider: 'groq', model: 'llama-3.3-70b-versatile', slotId: 'groq-slot-1', result: res };
    }

    const nvidiaKey = (process.env.NVIDIA_NIM_API_KEY || '').trim();
    if (nvidiaKey) {
      const res = await this.callOpenAICompatible(
        'https://integrate.api.nvidia.com/v1/chat/completions',
        nvidiaKey,
        'meta/llama-3.3-70b-instruct',
        systemInstruction,
        prompt
      );
      return {
        provider: 'nvidia-nim',
        model: 'meta/llama-3.3-70b-instruct',
        slotId: 'nvidia-slot-1',
        result: res,
      };
    }

    throw new Error(
      lastError?.message ||
        'No active Gemini, Groq, or Nvidia NIM key available on server. Configure GEMINI_API_KEY in Settings > Secrets.'
    );
  }

  private async callOpenAICompatible(
    url: string,
    apiKey: string,
    model: string,
    systemInstruction: string,
    prompt: string
  ): Promise<Last3MinEvaluationOutput> {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: `${systemInstruction} Return JSON with keys: verdict, archetype, expectedValue, kellyFraction, confidence, rationale, barrierRiskVector.`,
          },
          { role: 'user', content: prompt },
        ],
      }),
    });
    if (!resp.ok) {
      throw new Error(`Provider HTTP ${resp.status}`);
    }
    const json = (await resp.json()) as { choices: { message: { content: string } }[] };
    return JSON.parse(json.choices[0].message.content) as Last3MinEvaluationOutput;
  }
}

export const BRAIN_ROUTER = new CognitiveBrainRouter();
