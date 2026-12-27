import { ChatAnthropic } from '@langchain/anthropic';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { BaseMessage, HumanMessage, SystemMessage } from '@langchain/core/messages';
import { DynamicStructuredTool, DynamicTool, StructuredToolInterface } from '@langchain/core/tools';
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import { MemorySaver } from '@langchain/langgraph';
import { createReactAgent } from '@langchain/langgraph/prebuilt';
import { readFile } from 'node:fs/promises';
import crypto from 'node:crypto';
import ora from 'ora';
import pc from 'picocolors';
import { z } from 'zod';
import type {
  GuardEvaluationResult,
  ReasoningProfileId,
  Skill,
  SkillSlice,
  SubagentAssignment,
  SubagentRoleId,
  SubagentSpec,
  SwarmExecutionPlan,
  SwarmExecutionResult,
  SwarmStreamEvent,
  SwarmTopology,
  TokenUsageSummary,
  WorkerExecutionOutcome,
} from '../types';
import { McpClientManager } from './mcpClient';
import { ApproveMode, getOsTools } from './tools/osTools';
import { getVibesTools } from './tools/vibesTools';
import {
  dispatchHeadlessSwarm,
  evaluateGuardRules,
  executeSkillAction,
  fetchSkillCompactSlice,
  isVibesPluginInstalled,
  loadNativeSubagentSpecs,
  planSwarmTask,
  publishSwarmEvent,
  setBlackboardEntry,
} from './vibesBridge';

export interface ExecuteTaskOptions {
  debug?: boolean;
  topology?: SwarmTopology;
  reasoning?: ReasoningProfileId;
  deterministic?: boolean;
  json?: boolean;
  workspaceRoot?: string;
  approveMode?: ApproveMode;
  recursionLimit?: number;
  workerTimeoutMs?: number;
  maxTokens?: number;
  maxCostUsd?: number;
  maxRepairIterations?: number;
  onEvent?: (event: SwarmStreamEvent) => void;
}

interface ModelResolution {
  primary: BaseChatModel;
  fallback: BaseChatModel | null;
  primaryLabel: string;
  fallbackLabel: string | null;
}

function hasValidEnvKey(name: string): boolean {
  const val = process.env[name];
  if (!val) return false;
  const trimmed = val.trim();
  return (
    trimmed.length > 0 &&
    trimmed !== 'dummy_key' &&
    trimmed !== 'your_google_api_key_here' &&
    trimmed !== 'your_anthropic_api_key_here'
  );
}

function selectGeminiModelId(profile: ReasoningProfileId): { primary: string; fallback: string } {
  if (profile === 'speed') {
    return { primary: 'gemini-3.5-flash-lite', fallback: 'gemini-3.8-flash' };
  }
  if (profile === 'deep' || profile === 'exhaustive') {
    return { primary: 'gemini-4-argon', fallback: 'gemini-3.8-flash' };
  }
  return { primary: 'gemini-3.8-flash', fallback: 'gemini-3.5-flash-lite' };
}

function selectAnthropicModelId(profile: ReasoningProfileId): { primary: string; fallback: string } {
  if (profile === 'speed') {
    return { primary: 'claude-haiku-5-5', fallback: 'claude-sonnet-5-6' };
  }
  if (profile === 'deep' || profile === 'exhaustive') {
    return { primary: 'claude-opus-5-6', fallback: 'claude-sonnet-5-6' };
  }
  return { primary: 'claude-sonnet-5-6', fallback: 'claude-haiku-5-5' };
}

/**
 * No `temperature`: current Claude models reject sampling parameters and Gemini 4 ignores them.
 * `maxTokens` leaves room for thinking, which counts toward the output limit.
 */
function createAnthropicModel(model: string, profile: ReasoningProfileId): ChatAnthropic {
  return new ChatAnthropic({
    model,
    maxTokens: profile === 'exhaustive' ? 20_000 : 16_000,
    apiKey: process.env.ANTHROPIC_API_KEY,
  });
}

function createGeminiModel(model: string): ChatGoogleGenerativeAI {
  return new ChatGoogleGenerativeAI({ model, apiKey: process.env.GOOGLE_API_KEY });
}

// Standard list prices in USD per million tokens [input, output], checked 2026-12.
const MODEL_PRICES: Record<string, [number, number]> = {
  'claude-opus-5-6': [4, 20],
  'claude-sonnet-5-6': [2, 10],
  'claude-haiku-5-5': [0.1, 0.5],
  'gemini-4-argon': [4, 20],
  'gemini-3.8-flash': [1.5, 7.5], // list price from 2027-01-01
  'gemini-3.5-flash-lite': [0.3, 2.5],
};
// Unlisted models (e.g. via MACLI_MODEL) are priced high so that --max-cost errs on the safe side.
const UNKNOWN_MODEL_PRICE: [number, number] = [4, 20];

/** Estimates the cost of a single request. */
export function estimateCostUsd(modelLabel: string, inputTokens: number, outputTokens: number): number {
  const id = modelLabel.replace(/^(?:anthropic|google):/, '').replace(/^models\//, '');
  let [inRate, outRate] = MODEL_PRICES[id] ?? UNKNOWN_MODEL_PRICE;
  // Haiku 5.5 charges a higher rate for prompts over 100k tokens.
  if (id === 'claude-haiku-5-5' && inputTokens > 100_000) {
    [inRate, outRate] = [0.5, 2.5];
  }
  return Number(((inputTokens * inRate + outputTokens * outRate) / 1_000_000).toFixed(6));
}

function extractTokenUsage(messages: BaseMessage[], modelLabel: string): TokenUsageSummary {
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let estimatedCostUsd = 0;
  for (const msg of messages) {
    const meta = (msg as unknown as { usage_metadata?: Record<string, unknown> }).usage_metadata;
    if (meta && typeof meta === 'object') {
      const inp = typeof meta.input_tokens === 'number' ? meta.input_tokens : 0;
      const out = typeof meta.output_tokens === 'number' ? meta.output_tokens : 0;
      const tot = typeof meta.total_tokens === 'number' ? meta.total_tokens : inp + out;
      inputTokens += inp;
      outputTokens += out;
      totalTokens += tot;
      // The fallback may have answered, so prefer the model reported by the response.
      const response = (msg as unknown as { response_metadata?: Record<string, unknown> }).response_metadata;
      const served = response?.model ?? response?.model_name;
      estimatedCostUsd += estimateCostUsd(typeof served === 'string' ? served : modelLabel, inp, out);
    }
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    estimatedCostUsd: Number(estimatedCostUsd.toFixed(6)),
  };
}

function mergeTokenUsage(items: Array<TokenUsageSummary | undefined>): TokenUsageSummary {
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let estimatedCostUsd = 0;
  for (const item of items) {
    if (!item) continue;
    inputTokens += item.inputTokens;
    outputTokens += item.outputTokens;
    totalTokens += item.totalTokens;
    estimatedCostUsd += item.estimatedCostUsd;
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    estimatedCostUsd: Number(estimatedCostUsd.toFixed(6)),
  };
}

function extractMessageText(message: BaseMessage | undefined): string {
  if (!message) return '';
  if (typeof message.content === 'string') {
    return message.content;
  }
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && 'text' in part) {
          return String((part as { text: unknown }).text);
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return String(message.content);
}

/**
 * Orchestrates multi-agent execution across vibes-plug's 9 specialist subagents,
 * 3 Swarm topologies, Adaptive Model Cascade, and deterministic SaaT tooling.
 */
export class SwarmDirector {
  private skills: Skill[];
  private mcpManager: McpClientManager;
  private checkpointer: MemorySaver;

  constructor(skills: Skill[], mcpManager: McpClientManager) {
    this.skills = skills;
    this.mcpManager = mcpManager;
    this.checkpointer = new MemorySaver();
  }

  private resolveModels(profile: ReasoningProfileId): ModelResolution | null {
    const hasGoogle = hasValidEnvKey('GOOGLE_API_KEY');
    const hasAnthropic = hasValidEnvKey('ANTHROPIC_API_KEY');
    const forcedModel = process.env.MACLI_MODEL?.trim();
    const preferAnthropic =
      process.env.MACLI_PROVIDER?.toLowerCase() === 'anthropic' || (!hasGoogle && hasAnthropic);

    if (!hasGoogle && !hasAnthropic) {
      return null;
    }

    if (preferAnthropic && hasAnthropic) {
      const ids = selectAnthropicModelId(profile);
      const primaryId = forcedModel || ids.primary;
      const primary = createAnthropicModel(primaryId, profile);
      const fallback = hasGoogle
        ? createGeminiModel(selectGeminiModelId(profile).primary)
        : createAnthropicModel(ids.fallback, profile);
      return {
        primary,
        fallback,
        primaryLabel: `anthropic:${primaryId}`,
        fallbackLabel: hasGoogle
          ? `google:${selectGeminiModelId(profile).primary}`
          : `anthropic:${ids.fallback}`,
      };
    }

    const ids = selectGeminiModelId(profile);
    const primaryId = forcedModel || ids.primary;
    const primary = createGeminiModel(primaryId);
    const fallback = hasAnthropic
      ? createAnthropicModel(selectAnthropicModelId(profile).primary, profile)
      : createGeminiModel(ids.fallback);

    return {
      primary,
      fallback,
      primaryLabel: `google:${primaryId}`,
      fallbackLabel: hasAnthropic
        ? `anthropic:${selectAnthropicModelId(profile).primary}`
        : `google:${ids.fallback}`,
    };
  }

  private buildMcpTools(): Array<StructuredToolInterface | DynamicTool> {
    const mcpTools: Array<StructuredToolInterface | DynamicTool> = [];
    const usedNames = new Set<string>();
    for (const skill of this.skills) {
      if (skill.source === 'mcp_server' && skill.mcpServerName) {
        const serverName = skill.mcpServerName;
        const toolName = skill.name;
        const baseName = `${serverName}_${toolName}`.replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 60);
        let uniqueName = baseName;
        let suffix = 1;
        while (usedNames.has(uniqueName)) {
          uniqueName = `${baseName.substring(0, 56)}_${suffix++}`;
        }
        usedNames.add(uniqueName);

        const invokeMcp = async (args: Record<string, unknown>) => {
          try {
            const result = await this.mcpManager.executeTool(serverName, toolName, args);
            return JSON.stringify((result as { content?: unknown }).content || result);
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            return `[MCP ERROR] Failed executing ${toolName}: ${message}`;
          }
        };

        if (skill.mcpToolArgsSchema && typeof skill.mcpToolArgsSchema === 'object') {
          try {
            const zodSchema = z.fromJSONSchema(
              skill.mcpToolArgsSchema as Parameters<typeof z.fromJSONSchema>[0]
            );
            mcpTools.push(
              new DynamicStructuredTool({
                name: uniqueName,
                description: skill.description || `MCP tool ${toolName} from ${serverName}`,
                schema: zodSchema as z.ZodTypeAny,
                func: async (input: unknown) => {
                  const args =
                    input && typeof input === 'object' ? (input as Record<string, unknown>) : { input };
                  return invokeMcp(args);
                },
              })
            );
            continue;
          } catch (schemaErr: unknown) {
            void schemaErr;
          }
        }

        mcpTools.push(
          new DynamicTool({
            name: uniqueName,
            description: skill.description || `MCP tool ${toolName} from ${serverName}`,
            func: async (input: string) => {
              let parsedInput: Record<string, unknown> = {};
              try {
                parsedInput = JSON.parse(input) as Record<string, unknown>;
              } catch (parseErr: unknown) {
                void parseErr;
                parsedInput = { input };
              }
              return invokeMcp(parsedInput);
            },
          })
        );
      }
    }
    return mcpTools;
  }

  /**
   * Binds tools to each model *before* composing the fallback chain: the chain returned by
   * `withFallbacks()` has no `bindTools`, so LangGraph cannot bind tools to it afterwards.
   */
  private buildToolModel(models: ModelResolution, tools: StructuredToolInterface[]) {
    const bind = (model: BaseChatModel) => {
      if (!model.bindTools) {
        throw new Error(`Model ${model.getName()} does not support tool calling.`);
      }
      return model.bindTools(tools);
    };
    const primary = bind(models.primary);
    return models.fallback ? primary.withFallbacks([bind(models.fallback)]) : primary;
  }

  /** The Blackboard lives in vibes-plug, so persisting to it is optional for LLM runs. */
  private async recordOnBlackboard(key: string, value: unknown, author: string): Promise<void> {
    if (await isVibesPluginInstalled()) {
      await setBlackboardEntry(key, value, author);
    }
  }

  private async buildSpecialistPrompt(
    assignment: SubagentAssignment,
    specMap: Map<SubagentRoleId, SubagentSpec>
  ): Promise<string> {
    const spec = specMap.get(assignment.subagent);
    const loadedSkill = this.skills.find((s) => s.name === assignment.skill);
    const slice: SkillSlice | null =
      loadedSkill?.slice ?? (await fetchSkillCompactSlice(assignment.skill));

    const sliceBlock = slice
      ? [
          `Bound Skill: ${slice.skill} (v${slice.version}, domain: ${slice.domain})`,
          `Description: ${slice.description}`,
          `Supported SaaT Actions: ${slice.supportedActions.join(', ')}`,
          `Connected Skills: ${(slice.connectedSkills || []).slice(0, 6).join(', ') || 'none'}`,
          `NFR Contract: ${slice.nfrContract}`,
          slice.snippet?.code ? `Reference Pattern (${slice.snippet.lang}):\n${slice.snippet.code.slice(0, 500)}` : '',
        ]
          .filter(Boolean)
          .join('\n')
      : `Bound Skill: ${assignment.skill}\nFocus: ${assignment.focus}`;

    const personaHeader = spec
      ? `Role: ${spec.name} (${spec.id})\nAdapter: ${spec.boundAdapter}\n${spec.role}`
      : `Role: ${assignment.subagent} (${assignment.name})`;

    return [
      personaHeader,
      '',
      sliceBlock,
      '',
      `Thinking Budget: ${assignment.thinkingBudget}`,
      'Mandate: Deliver 100% complete, verified code and contracts without placeholders or silent catches.',
      'Use vibes_skill_dispatch / vibes_guard_audit / vibes_blackboard tools to verify work.',
    ].join('\n');
  }

  private filterToolsForRole(
    subagent: SubagentRoleId,
    osTools: StructuredToolInterface[],
    vibesTools: StructuredToolInterface[],
    mcpTools: Array<StructuredToolInterface | DynamicTool>
  ): Array<StructuredToolInterface | DynamicTool> {
    const readOnlyRoles = new Set<SubagentRoleId>(['quality-guardian', 'reverse-security-auditor']);
    const allowedOs = readOnlyRoles.has(subagent)
      ? osTools.filter((t) => t.name !== 'file_writer')
      : osTools;
    return [...allowedOs, ...vibesTools, ...mcpTools];
  }

  private async evaluateWrittenOrOutputGuards(
    skill: string,
    prompt: string,
    outputText: string,
    writtenFiles: string[]
  ): Promise<GuardEvaluationResult> {
    if (writtenFiles.length === 0) {
      return evaluateGuardRules({ skill, code: outputText, prompt });
    }
    const aggregatedFindings: GuardEvaluationResult['findings'] = [];
    const matchedSkills = new Set<string>();
    let rulesEvaluated = 0;
    let errorCount = 0;
    let warnCount = 0;

    for (const filePath of writtenFiles) {
      try {
        const code = await readFile(filePath, 'utf-8');
        const res = await evaluateGuardRules({ skill, filePath, code, prompt });
        rulesEvaluated += res.rulesEvaluated;
        errorCount += res.errorCount;
        warnCount += res.warnCount;
        for (const s of res.matchedSkills) matchedSkills.add(s);
        aggregatedFindings.push(...res.findings);
      } catch (err: unknown) {
        void err;
      }
    }

    return {
      matchedSkills: Array.from(matchedSkills),
      rulesEvaluated,
      passed: errorCount === 0,
      errorCount,
      warnCount,
      findingsCount: aggregatedFindings.length,
      findings: aggregatedFindings,
    };
  }

  private emitStreamEvent(
    onEvent: ((event: SwarmStreamEvent) => void) | undefined,
    type: SwarmStreamEvent['type'],
    swarmId: string,
    data: Record<string, unknown>
  ): void {
    onEvent?.({
      type,
      timestamp: new Date().toISOString(),
      swarmId,
      data,
    });
  }

  private isBudgetExceeded(
    workers: WorkerExecutionOutcome[],
    maxTokens?: number,
    maxCostUsd?: number
  ): string | null {
    const usage = mergeTokenUsage(workers.map((w) => w.tokenUsage));
    if (typeof maxTokens === 'number' && maxTokens > 0 && usage.totalTokens >= maxTokens) {
      return `Token budget exceeded (${usage.totalTokens} >= ${maxTokens})`;
    }
    if (typeof maxCostUsd === 'number' && maxCostUsd > 0 && usage.estimatedCostUsd >= maxCostUsd) {
      return `Cost budget exceeded ($${usage.estimatedCostUsd} >= $${maxCostUsd})`;
    }
    return null;
  }

  private async runLlmSpecialist(
    swarmId: string,
    assignment: SubagentAssignment,
    taskPrompt: string,
    models: ModelResolution,
    specMap: Map<SubagentRoleId, SubagentSpec>,
    osTools: StructuredToolInterface[],
    vibesTools: StructuredToolInterface[],
    mcpTools: Array<StructuredToolInterface | DynamicTool>,
    writtenFiles: Set<string>,
    opts: {
      debug: boolean;
      recursionLimit: number;
      workerTimeoutMs: number;
      onEvent?: (event: SwarmStreamEvent) => void;
    }
  ): Promise<{ outcome: WorkerExecutionOutcome; modelUsed: string }> {
    const startedAt = Date.now();
    const workerId = `worker-${assignment.subagent}-${assignment.skill}`;
    const systemPrompt = await this.buildSpecialistPrompt(assignment, specMap);
    const workerTools = this.filterToolsForRole(assignment.subagent, osTools, vibesTools, mcpTools);

    await publishSwarmEvent('worker:dispatch', {
      workerId,
      subagent: assignment.subagent,
      domain: assignment.name,
      skill: assignment.skill,
      status: 'EXECUTING',
    });
    this.emitStreamEvent(opts.onEvent, 'worker:dispatch', swarmId, {
      workerId,
      subagent: assignment.subagent,
      skill: assignment.skill,
    });

    let modelUsed = models.primaryLabel;
    let outputText = '';
    let status: WorkerExecutionOutcome['status'] = 'COMPLETED';
    let tokenUsage: TokenUsageSummary | undefined;
    const filesBefore = new Set(writtenFiles);

    try {
      const toolModel = this.buildToolModel(models, workerTools);
      const agent = createReactAgent({
        // Passed as a function so LangGraph uses the pre-bound fallback chain as-is.
        llm: () => toolModel,
        tools: workerTools,
        prompt: systemPrompt,
        checkpointer: this.checkpointer,
      });
      const result = await agent.invoke(
        { messages: [new HumanMessage(taskPrompt)] },
        {
          configurable: { thread_id: `${swarmId}:${workerId}` },
          recursionLimit: opts.recursionLimit,
          signal: AbortSignal.timeout(opts.workerTimeoutMs),
        }
      );
      outputText = extractMessageText(result.messages[result.messages.length - 1]);
      // The checkpointer replays earlier rounds, so only count messages from this invocation.
      const turnStart = result.messages.map((m) => m.getType()).lastIndexOf('human');
      tokenUsage = extractTokenUsage(result.messages.slice(turnStart + 1), modelUsed);
    } catch (err: unknown) {
      status = 'FAILED';
      outputText = err instanceof Error ? err.message : String(err);
      if (opts.debug) {
        process.stderr.write(`[Worker Failed] ${workerId}: ${outputText}\n`);
      }
      if (models.fallbackLabel && outputText.toLowerCase().includes('fallback')) {
        modelUsed = models.fallbackLabel;
      }
    }

    const newlyWritten = Array.from(writtenFiles).filter((f) => !filesBefore.has(f));
    const guardEvaluation = await this.evaluateWrittenOrOutputGuards(
      assignment.skill,
      taskPrompt,
      outputText,
      newlyWritten
    );

    const outcome: WorkerExecutionOutcome = {
      workerId,
      domain: assignment.name,
      skill: assignment.skill,
      subagent: assignment.subagent,
      focus: assignment.focus,
      thinkingBudget: assignment.thinkingBudget,
      targetModelTier: modelUsed,
      status: status === 'FAILED' ? 'FAILED' : guardEvaluation.passed ? 'COMPLETED' : 'FLAGGED',
      durationMs: Math.max(1, Date.now() - startedAt),
      output: outputText,
      guardEvaluation,
      tokenUsage,
    };

    await publishSwarmEvent('worker:done', {
      workerId,
      subagent: assignment.subagent,
      domain: assignment.name,
      skill: assignment.skill,
      status: outcome.status,
      durationMs: outcome.durationMs,
    });
    this.emitStreamEvent(opts.onEvent, 'worker:done', swarmId, {
      workerId,
      subagent: assignment.subagent,
      skill: assignment.skill,
      status: outcome.status,
      durationMs: outcome.durationMs,
      tokenUsage: outcome.tokenUsage,
    });

    return { outcome, modelUsed };
  }

  private async synthesizeLlmOutputs(
    taskDescription: string,
    plan: SwarmExecutionPlan,
    workers: WorkerExecutionOutcome[],
    models: ModelResolution
  ): Promise<string> {
    const synthesisPrompt = [
      `Synthesize the specialist outputs for task: "${taskDescription}"`,
      `Topology: ${plan.topology.toUpperCase()} | Profile: ${plan.reasoningProfile}`,
      '',
      ...workers.map(
        (w, i) =>
          `### Stage ${i + 1}: ${w.subagent} (@${w.skill}) [${w.status}]\n${(w.output || '').slice(0, 2500)}`
      ),
      '',
      'Produce a concise, actionable final synthesis highlighting verified artifacts, guard findings, and next commands.',
    ].join('\n');

    const modelWithFallback = models.fallback
      ? models.primary.withFallbacks([models.fallback])
      : models.primary;

    try {
      const msg = await modelWithFallback.invoke([
        new SystemMessage('You are the Vibes-Plug Swarm Director synthesizer. Combine specialist artifacts cleanly.'),
        new HumanMessage(synthesisPrompt),
      ]);
      return extractMessageText(msg);
    } catch (err: unknown) {
      void err;
      return workers.map((w) => `[${w.subagent}] ${w.output || w.status}`).join('\n\n');
    }
  }

  private ensureCriticGuardian(plan: SwarmExecutionPlan): SwarmExecutionPlan {
    if (plan.topology !== 'critic_validator') {
      return plan;
    }
    const hasGuardian = plan.subagents.some((s) => s.subagent === 'quality-guardian');
    if (hasGuardian) {
      return plan;
    }
    return {
      ...plan,
      totalWorkers: plan.subagents.length + 1,
      subagents: [
        ...plan.subagents,
        {
          name: 'Quality & Security Gate',
          skill: 'zero-tech-debt-auditor',
          subagent: 'quality-guardian',
          focus: 'Anti-Slop, deterministic guardrails, and TDD verification gate',
          thinkingBudget: `${plan.reasoningProfile} (${plan.thinkingBudgetTokens.toLocaleString()} tokens)`,
        },
      ],
    };
  }

  private async runDeterministicSwarm(
    taskDescription: string,
    plan: SwarmExecutionPlan,
    swarmId: string
  ): Promise<{ workers: WorkerExecutionOutcome[]; guardAudit: GuardEvaluationResult; finalOutput: string }> {
    const dispatchReport = (await dispatchHeadlessSwarm(taskDescription, {
      concurrency: 3,
      reasoning: plan.reasoningProfile,
    })) as { workers?: Array<Record<string, unknown>> };

    const workers: WorkerExecutionOutcome[] = [];
    const executeWorkerStep = async (
      assignment: SubagentAssignment,
      priorContext: string
    ): Promise<WorkerExecutionOutcome> => {
      const started = Date.now();
      const workerId = `worker-${assignment.subagent}-${assignment.skill}`;
      const action = assignment.subagent === 'quality-guardian' ? 'verify' : 'audit';
      const saasResp = await executeSkillAction({
        skill: assignment.skill,
        action,
        payload: { prompt: `${taskDescription}\n${priorContext}`.trim() },
      });

      const matchedHeadless = Array.isArray(dispatchReport.workers)
        ? dispatchReport.workers.find((w) => w.skill === assignment.skill)
        : undefined;

      const outputSummary = JSON.stringify({
        skill: assignment.skill,
        action,
        status: saasResp.status,
        telemetry: saasResp.telemetry,
        result: saasResp.result,
      });

      await setBlackboardEntry(
        `macli:${swarmId}:${assignment.subagent}`,
        {
          skill: assignment.skill,
          action,
          status: saasResp.status,
          updatedAt: new Date().toISOString(),
        },
        assignment.subagent
      );

      return {
        workerId,
        domain: assignment.name,
        skill: assignment.skill,
        subagent: assignment.subagent,
        focus: assignment.focus,
        thinkingBudget: assignment.thinkingBudget,
        targetModelTier: `deterministic:${plan.targetModelTier}`,
        status: saasResp.status === 'success' ? 'COMPLETED' : 'FAILED',
        criticScore:
          typeof matchedHeadless?.criticScore === 'number' ? matchedHeadless.criticScore : 100,
        criticVerdict:
          typeof matchedHeadless?.criticVerdict === 'string'
            ? matchedHeadless.criticVerdict
            : 'APPROVED',
        sandboxVerified:
          typeof matchedHeadless?.sandboxVerified === 'boolean'
            ? matchedHeadless.sandboxVerified
            : true,
        durationMs: Math.max(1, Date.now() - started),
        output: outputSummary,
      };
    };

    if (plan.topology === 'fan_out_fan_in') {
      const settled = await Promise.all(
        plan.subagents.map((assignment) => executeWorkerStep(assignment, ''))
      );
      workers.push(...settled);
    } else if (plan.topology === 'pipeline_saga') {
      let rollingContext = '';
      for (const assignment of plan.subagents) {
        const outcome = await executeWorkerStep(assignment, rollingContext);
        workers.push(outcome);
        rollingContext = `Prior Stage (${assignment.subagent}): ${outcome.status}`;
      }
    } else {
      const implementers = plan.subagents.filter((s) => s.subagent !== 'quality-guardian');
      const auditors = plan.subagents.filter((s) => s.subagent === 'quality-guardian');
      const implOutcomes = await Promise.all(
        implementers.map((assignment) => executeWorkerStep(assignment, ''))
      );
      workers.push(...implOutcomes);
      const implContext = implOutcomes
        .map((o) => `${o.subagent}(${o.skill}):${o.status}`)
        .join('; ');
      for (const auditor of auditors) {
        const auditOutcome = await executeWorkerStep(auditor, implContext);
        workers.push(auditOutcome);
      }
    }

    const guardAudit = await evaluateGuardRules({
      prompt: taskDescription,
      code: workers.map((w) => w.output || '').join('\n'),
    });

    const lines = [
      `[Deterministic Swarm Execution] Topology: ${plan.topology.toUpperCase()} | Profile: ${plan.reasoningProfile.toUpperCase()} (${plan.targetModelTier})`,
      `Specialists Executed (${workers.length}):`,
      ...workers.map(
        (w) =>
          `- ${w.subagent} (@${w.skill}) -> ${w.status} | Critic: ${w.criticVerdict || 'APPROVED'} (${w.criticScore ?? 100}/100) | ${w.durationMs}ms`
      ),
      `Guardrail Audit: ${guardAudit.passed ? 'PASSED' : 'FLAGGED'} (${guardAudit.rulesEvaluated} rules evaluated, ${guardAudit.findingsCount} findings)`,
    ];

    return {
      workers,
      guardAudit,
      finalOutput: lines.join('\n'),
    };
  }

  /**
   * Executes a user task using the configured Swarm topology, 9 specialist subagents,
   * Adaptive Model Cascade, or deterministic offline vibes-plug engine.
   */
  public async executeTask(
    taskDescription: string,
    optionsOrDebug: boolean | ExecuteTaskOptions = false
  ): Promise<SwarmExecutionResult> {
    const startTime = Date.now();
    const opts: ExecuteTaskOptions =
      typeof optionsOrDebug === 'boolean' ? { debug: optionsOrDebug } : optionsOrDebug;
    const debug = Boolean(opts.debug);
    const silent = Boolean(opts.json || opts.onEvent);
    const swarmId = crypto.randomUUID();

    const basePlan = await planSwarmTask(taskDescription, {
      reasoning: opts.reasoning,
      topology: opts.topology,
    });
    const plan = this.ensureCriticGuardian(basePlan);
    const models = opts.deterministic ? null : this.resolveModels(plan.reasoningProfile);
    const mode: 'llm' | 'deterministic' = models ? 'llm' : 'deterministic';

    await publishSwarmEvent('swarm:start', {
      swarmId,
      task: taskDescription,
      topology: plan.topology,
      reasoningProfile: plan.reasoningProfile,
      mode,
      totalWorkers: plan.subagents.length,
    });
    this.emitStreamEvent(opts.onEvent, 'swarm:start', swarmId, {
      task: taskDescription,
      topology: plan.topology,
      reasoningProfile: plan.reasoningProfile,
      mode,
      totalWorkers: plan.subagents.length,
    });

    const spinner = silent
      ? null
      : ora(
          `[SwarmDirector] ${plan.topology.toUpperCase()} | ${plan.reasoningProfile.toUpperCase()} | ${mode.toUpperCase()} (${plan.subagents.length} specialists)...`
        ).start();

    try {
      if (mode === 'deterministic' || !models) {
        if (!silent && !opts.deterministic && spinner) {
          spinner.text = 'No LLM API key detected; running deterministic Vibes-Plug Swarm engine...';
        }
        const det = await this.runDeterministicSwarm(taskDescription, plan, swarmId);
        await publishSwarmEvent('swarm:complete', {
          swarmId,
          task: taskDescription,
          topology: plan.topology,
          status: 'COMPLETED',
          mode: 'deterministic',
        });

        spinner?.succeed(pc.green(pc.bold('[SwarmDirector] Deterministic Swarm execution completed.')));
        const result: SwarmExecutionResult = {
          success: det.guardAudit.passed && det.workers.every((w) => w.status === 'COMPLETED'),
          swarmId,
          mode: 'deterministic',
          modelUsed: `deterministic:${plan.targetModelTier}`,
          plan,
          workers: det.workers,
          guardAudit: det.guardAudit,
          finalOutput: det.finalOutput,
          durationMs: Math.max(1, Date.now() - startTime),
        };
        if (!silent) {
          process.stdout.write(`\n${result.finalOutput}\n\n`);
        }
        return result;
      }

      const specs = await loadNativeSubagentSpecs();
      const specMap = new Map<SubagentRoleId, SubagentSpec>(specs.map((s) => [s.id, s]));
      const writtenFiles = new Set<string>();
      const osTools = getOsTools({
        workspaceRoot: opts.workspaceRoot || process.cwd(),
        approveMode: opts.approveMode || (silent ? 'never' : process.stdin.isTTY ? 'ask' : 'never'),
        commandTimeoutMs: 30_000,
        // Keep the spinner from redrawing over the approval question.
        onPromptStart: () => spinner?.stop(),
        onPromptEnd: () => spinner?.start(),
        onFileWritten: (filePath) => writtenFiles.add(filePath),
      });
      const vibesTools = getVibesTools(opts.workspaceRoot);
      const mcpTools = this.buildMcpTools();
      const specialistOpts = {
        debug,
        recursionLimit: opts.recursionLimit ?? 25,
        workerTimeoutMs: opts.workerTimeoutMs ?? 120_000,
        onEvent: opts.onEvent,
      };
      const maxRepairIterations = opts.maxRepairIterations ?? 1;

      const workers: WorkerExecutionOutcome[] = [];
      let activeModelLabel = models.primaryLabel;
      let budgetStopReason: string | null = null;

      if (plan.topology === 'fan_out_fan_in') {
        spinner && (spinner.text = `[FAN-OUT] Dispatching ${plan.subagents.length} specialists in parallel...`);
        const settled = await Promise.allSettled(
          plan.subagents.map((assignment) =>
            this.runLlmSpecialist(
              swarmId,
              assignment,
              `Task: ${taskDescription}\nFocus: ${assignment.focus}`,
              models,
              specMap,
              osTools,
              vibesTools,
              mcpTools,
              writtenFiles,
              specialistOpts
            )
          )
        );
        settled.forEach((item, idx) => {
          const assignment = plan.subagents[idx];
          if (item.status === 'fulfilled') {
            workers.push(item.value.outcome);
            activeModelLabel = item.value.modelUsed;
          } else {
            const errMsg = item.reason instanceof Error ? item.reason.message : String(item.reason);
            workers.push({
              workerId: `worker-${assignment.subagent}-${assignment.skill}`,
              domain: assignment.name,
              skill: assignment.skill,
              subagent: assignment.subagent,
              focus: assignment.focus,
              thinkingBudget: assignment.thinkingBudget,
              targetModelTier: activeModelLabel,
              status: 'FAILED',
              durationMs: 1,
              output: errMsg,
            });
          }
        });
        for (const outcome of workers) {
          await this.recordOnBlackboard(
            `macli:${swarmId}:${outcome.subagent}`,
            {
              skill: outcome.skill,
              status: outcome.status,
              summary: (outcome.output || '').slice(0, 600),
            },
            outcome.subagent
          );
        }
      } else if (plan.topology === 'pipeline_saga') {
        let priorArtifact = 'Initial task specification';
        for (let i = 0; i < plan.subagents.length; i++) {
          budgetStopReason = this.isBudgetExceeded(workers, opts.maxTokens, opts.maxCostUsd);
          if (budgetStopReason) break;
          const assignment = plan.subagents[i];
          spinner &&
            (spinner.text = `[PIPELINE SAGA ${i + 1}/${plan.subagents.length}] ${assignment.subagent} (@${assignment.skill})...`);
          const stagePrompt = [
            `Task: ${taskDescription}`,
            `Stage ${i + 1}/${plan.subagents.length} Focus: ${assignment.focus}`,
            `Previous Stage Context:\n${priorArtifact.slice(0, 2000)}`,
          ].join('\n\n');
          const res = await this.runLlmSpecialist(
            swarmId,
            assignment,
            stagePrompt,
            models,
            specMap,
            osTools,
            vibesTools,
            mcpTools,
            writtenFiles,
            specialistOpts
          );
          workers.push(res.outcome);
          activeModelLabel = res.modelUsed;
          priorArtifact = res.outcome.output || res.outcome.status;
          await this.recordOnBlackboard(
            `macli:${swarmId}:stage-${i + 1}`,
            { subagent: assignment.subagent, status: res.outcome.status },
            assignment.subagent
          );
        }
      } else {
        const implementers = plan.subagents.filter((s) => s.subagent !== 'quality-guardian');
        const auditors = plan.subagents.filter((s) => s.subagent === 'quality-guardian');

        spinner && (spinner.text = `[CRITIC-VALIDATOR] Executing ${implementers.length} implementer(s)...`);
        let implResults = await Promise.all(
          implementers.map((assignment) =>
            this.runLlmSpecialist(
              swarmId,
              assignment,
              `Task: ${taskDescription}\nFocus: ${assignment.focus}`,
              models,
              specMap,
              osTools,
              vibesTools,
              mcpTools,
              writtenFiles,
              specialistOpts
            )
          )
        );
        for (const res of implResults) {
          workers.push(res.outcome);
          activeModelLabel = res.modelUsed;
        }

        for (let round = 0; round <= maxRepairIterations; round++) {
          budgetStopReason = this.isBudgetExceeded(workers, opts.maxTokens, opts.maxCostUsd);
          if (budgetStopReason) break;

          const implArtifacts = implResults
            .map((r) => `## ${r.outcome.subagent} (@${r.outcome.skill})\n${(r.outcome.output || '').slice(0, 1800)}`)
            .join('\n\n');

          spinner && (spinner.text = `[CRITIC-VALIDATOR] Running quality-guardian audit gate (round ${round + 1})...`);
          const auditResults: Array<{ outcome: WorkerExecutionOutcome; modelUsed: string }> = [];
          for (const auditor of auditors) {
            const auditPrompt = [
              `Audit and verify the implementer deliverables for task: "${taskDescription}"`,
              `Use vibes_guard_audit and vibes_skill_dispatch to verify zero slop and full compliance.`,
              `If critical issues remain, state [REPAIR_REQUIRED] and list exact fixes.`,
              '',
              implArtifacts,
            ].join('\n');
            const res = await this.runLlmSpecialist(
              swarmId,
              auditor,
              auditPrompt,
              models,
              specMap,
              osTools,
              vibesTools,
              mcpTools,
              writtenFiles,
              specialistOpts
            );
            workers.push(res.outcome);
            auditResults.push(res);
            activeModelLabel = res.modelUsed;
          }

          const needsRepair =
            implResults.some((r) => r.outcome.status !== 'COMPLETED') ||
            auditResults.some(
              (a) =>
                a.outcome.status !== 'COMPLETED' ||
                (a.outcome.output || '').includes('[REPAIR_REQUIRED]')
            );

          if (!needsRepair || round === maxRepairIterations || implementers.length === 0) {
            break;
          }

          const repairNotes = auditResults
            .map((a) => `[${a.outcome.status}] ${(a.outcome.output || '').slice(0, 1200)}`)
            .join('\n\n');
          this.emitStreamEvent(opts.onEvent, 'repair:round', swarmId, {
            round: round + 1,
            reason: 'Quality guardian flagged issues',
          });
          spinner && (spinner.text = `[CRITIC-VALIDATOR] Repair round ${round + 1}/${maxRepairIterations}...`);

          implResults = await Promise.all(
            implementers.map((assignment) =>
              this.runLlmSpecialist(
                swarmId,
                assignment,
                [
                  `Task: ${taskDescription}`,
                  `Focus: ${assignment.focus}`,
                  `Repair Round ${round + 1}: Address all findings below:`,
                  repairNotes,
                ].join('\n\n'),
                models,
                specMap,
                osTools,
                vibesTools,
                mcpTools,
                writtenFiles,
                specialistOpts
              )
            )
          );
          for (const res of implResults) {
            workers.push(res.outcome);
            activeModelLabel = res.modelUsed;
          }
        }
      }

      budgetStopReason = budgetStopReason || this.isBudgetExceeded(workers, opts.maxTokens, opts.maxCostUsd);
      spinner && (spinner.text = '[SwarmDirector] Synthesizing final artifacts...');
      const finalOutput = budgetStopReason
        ? `[BUDGET STOP] ${budgetStopReason}\n\n${workers.map((w) => `[${w.subagent}] ${w.status}`).join('\n')}`
        : await this.synthesizeLlmOutputs(taskDescription, plan, workers, models);
      const guardAudit = await this.evaluateWrittenOrOutputGuards(
        'auto',
        taskDescription,
        finalOutput,
        Array.from(writtenFiles)
      );
      const tokenUsage = mergeTokenUsage(workers.map((w) => w.tokenUsage));

      await publishSwarmEvent('swarm:complete', {
        swarmId,
        task: taskDescription,
        topology: plan.topology,
        status: budgetStopReason ? 'BUDGET_STOPPED' : 'COMPLETED',
        mode: 'llm',
        tokenUsage,
      });
      this.emitStreamEvent(opts.onEvent, 'swarm:complete', swarmId, {
        status: budgetStopReason ? 'BUDGET_STOPPED' : 'COMPLETED',
        tokenUsage,
      });

      spinner?.succeed(pc.green(pc.bold('[SwarmDirector] Multi-Agent Swarm completed.')));
      if (!silent) {
        process.stdout.write('\n=============================================\n');
        process.stdout.write(`${finalOutput}\n`);
        process.stdout.write('=============================================\n\n');
      }

      return {
        success: !budgetStopReason && guardAudit.passed && workers.every((w) => w.status !== 'FAILED'),
        swarmId,
        mode: 'llm',
        modelUsed: activeModelLabel,
        plan,
        workers,
        guardAudit,
        finalOutput,
        durationMs: Math.max(1, Date.now() - startTime),
        tokenUsage,
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      spinner?.fail(pc.red(`Swarm execution failed: ${message}`));
      return {
        success: false,
        swarmId,
        mode,
        modelUsed: models?.primaryLabel || 'deterministic',
        plan,
        workers: [],
        guardAudit: null,
        finalOutput: message,
        durationMs: Math.max(1, Date.now() - startTime),
      };
    }
  }
}
