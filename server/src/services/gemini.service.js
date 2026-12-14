import {
  AI_MODELS,
  GEMINI_MODEL_IDS,
  normalizeModelId,
} from "../../../shared/aiModels.js";
import { geminiQuotaError } from "../utils/geminiQuota.js";
import { ServiceError } from "../utils/serviceError.js";
import { GoogleGenerativeAI } from "@google/generative-ai";
import dotenv from "dotenv";
import {
  runGeminiRequest,
  isDailyQuotaError,
} from "./geminiRequestPolicy.service.js";
import { currentAiJobBudget } from "./aiJobBudget.service.js";
import { isCollaborationLocalTest } from "../config/collaborationLocal.js";
import { geminiConfiguration } from "./geminiRouting.service.js";
import { buildAgentInstruction } from "../agents/registry.js";
import { chatThinkingConfig } from "./chatResponsePolicy.service.js";
import {
  withGeminiChannel,
  getCurrentGeminiChannel,
  recordGeminiTokenUsage,
  recordGeminiRateLimit,
} from "./geminiTokenTracker.service.js";
import {
  getGeminiPoolKeys,
  getGeminiPoolModels,
  hasGeminiPoolKeys,
  isRateLimitOrBusyError,
  markPoolSlotOverloaded,
  markPoolSlotUsed,
  markPoolModelAnswered,
  markPoolSlotRateLimited,
  notifyAiBusy,
  selectHealthyPoolSlots,
} from "./geminiPool.service.js";
import {
  getOpenAiBaseUrl,
  getOpenAiPoolKeys,
  getOpenAiPoolModels,
  invokeOpenAiModel,
  isOpenAiFailoverEligibleError,
  isOpenAiPrimaryActive,
  markOpenAiSlotFailed,
  notifyOpenAiFailover,
  selectHealthyOpenAiSlots,
} from "./openaiPool.service.js";

export { withGeminiChannel, getCurrentGeminiChannel };

if (process.env.NODE_ENV !== "test" && !process.env.JEST_WORKER_ID) {
  dotenv.config();
}

// Task-to-Environment-Variable mapping for independent quota separation
export const TASK_KEY_MAP = {
  unit: ["GEMINI_KEY_UNIT_TEST", "GEMINI_UNIT_TEST_API_KEY"],
  "unit-test": ["GEMINI_KEY_UNIT_TEST", "GEMINI_UNIT_TEST_API_KEY"],
  unit_test: ["GEMINI_KEY_UNIT_TEST", "GEMINI_UNIT_TEST_API_KEY"],
  integration: [
    "GEMINI_KEY_INTEGRATION_TEST",
    "GEMINI_INTEGRATION_TEST_API_KEY",
  ],
  "integration-test": [
    "GEMINI_KEY_INTEGRATION_TEST",
    "GEMINI_INTEGRATION_TEST_API_KEY",
  ],
  integration_test: [
    "GEMINI_KEY_INTEGRATION_TEST",
    "GEMINI_INTEGRATION_TEST_API_KEY",
  ],
  supertest: ["GEMINI_KEY_INTEGRATION_TEST", "GEMINI_INTEGRATION_TEST_API_KEY"],
  e2e: ["GEMINI_KEY_E2E_TEST", "GEMINI_SYSTEM_TEST_API_KEY"],
  "e2e-test": ["GEMINI_KEY_E2E_TEST", "GEMINI_SYSTEM_TEST_API_KEY"],
  e2e_test: ["GEMINI_KEY_E2E_TEST", "GEMINI_SYSTEM_TEST_API_KEY"],
  system: ["GEMINI_KEY_E2E_TEST", "GEMINI_SYSTEM_TEST_API_KEY"],
  "system-test": ["GEMINI_KEY_E2E_TEST", "GEMINI_SYSTEM_TEST_API_KEY"],
  system_test: ["GEMINI_KEY_E2E_TEST", "GEMINI_SYSTEM_TEST_API_KEY"],
  chatbox: ["GEMINI_KEY_CHATBOX", "GEMINI_CHATBOX_API_KEY", "GEMINI_API_KEY"],
  chat: ["GEMINI_KEY_CHATBOX", "GEMINI_CHATBOX_API_KEY", "GEMINI_API_KEY"],
  chat_box: ["GEMINI_KEY_CHATBOX", "GEMINI_CHATBOX_API_KEY", "GEMINI_API_KEY"],
};

/**
 * Validates availability of task-specific environment keys on service startup.
 */
export function validateGeminiKeys() {
  if (isOpenAiPrimaryActive()) {
    const oaiKeys = getOpenAiPoolKeys();
    const oaiModels = getOpenAiPoolModels();
    console.log(
      `[AI Provider] Primary OpenAI pool active (${oaiKeys.length} key(s) x ${oaiModels.length} model(s): ${oaiModels.join(", ")}).`,
    );
  }
  if (hasGeminiPoolKeys()) {
    const keys = getGeminiPoolKeys();
    const models = getGeminiPoolModels();
    console.log(
      `[Gemini API] Shared pool active (${keys.length} key(s) x ${models.length} model(s): ${models.join(", ")}).`,
    );
    return;
  }
  if (isOpenAiPrimaryActive()) return;
  const REQUIRED = [
    {
      label: "GEMINI_KEY_UNIT_TEST",
      vars: ["GEMINI_KEY_UNIT_TEST", "GEMINI_UNIT_TEST_API_KEY"],
    },
    {
      label: "GEMINI_KEY_INTEGRATION_TEST",
      vars: ["GEMINI_KEY_INTEGRATION_TEST", "GEMINI_INTEGRATION_TEST_API_KEY"],
    },
    {
      label: "GEMINI_KEY_E2E_TEST",
      vars: ["GEMINI_KEY_E2E_TEST", "GEMINI_SYSTEM_TEST_API_KEY"],
    },
    {
      label: "GEMINI_KEY_CHATBOX",
      vars: ["GEMINI_KEY_CHATBOX", "GEMINI_CHATBOX_API_KEY", "GEMINI_API_KEY"],
    },
  ];
  for (const req of REQUIRED) {
    const hasKey = req.vars.some((v) => Boolean(process.env[v]?.trim()));
    if (!hasKey) {
      console.warn(
        `[Gemini API] WARNING: Dedicated environment variable ${req.label} is not defined. Falling back to GEMINI_API_KEY.`,
      );
    }
  }
  if (
    !process.env.GEMINI_API_KEY &&
    !process.env.GEMINI_KEY_INTEGRATION_TEST &&
    !process.env.GEMINI_INTEGRATION_TEST_API_KEY
  ) {
    console.warn(
      "[Gemini API] CRITICAL: Neither GEMINI_KEY_INTEGRATION_TEST nor GEMINI_API_KEY is configured in environment.",
    );
  }
}
if (process.env.NODE_ENV !== "test") {
  validateGeminiKeys();
}

/**
 * Resolves the appropriate Gemini API key for a given task type.
 * Priority: Dedicated Task Key -> Legacy GEMINI_API_KEY.
 *
 * @param {'unit' | 'integration' | 'e2e' | 'system' | 'chatbox' | 'chat'} taskType
 * @returns {string} The resolved API key
 */
export function getGeminiApiKey(taskType = "integration") {
  const normalizedTask = String(taskType || "integration").toLowerCase();
  const envVars = TASK_KEY_MAP[normalizedTask] || [
    "GEMINI_KEY_INTEGRATION_TEST",
    "GEMINI_INTEGRATION_TEST_API_KEY",
  ];
  const list = Array.isArray(envVars) ? envVars : [envVars];
  for (const v of list) {
    if (process.env[v]?.trim()) return process.env[v].trim();
  }
  return process.env.GEMINI_API_KEY?.trim() || getGeminiPoolKeys()[0] || "";
}

// Client cache to avoid reinstantiating GoogleGenerativeAI on every request
const clientCache = new Map();

/**
 * Factory provider returning a cached GoogleGenerativeAI client instance for the specified task.
 *
 * @param {'unit' | 'integration' | 'e2e' | 'chatbox'} taskType
 * @param {string|null} explicitApiKey
 * @returns {GoogleGenerativeAI}
 */
export function getGeminiClient(
  taskType = "integration",
  explicitApiKey = null,
) {
  const key = explicitApiKey || getGeminiApiKey(taskType);
  if (!key) {
    throw new Error(
      `Gemini API key is not configured for task '${taskType}'. Please set ${
        TASK_KEY_MAP[taskType?.toLowerCase()] || "GEMINI_KEY_INTEGRATION_TEST"
      } or GEMINI_API_KEY in your environment.`,
    );
  }
  if (!clientCache.has(key)) {
    clientCache.set(key, new GoogleGenerativeAI(key));
  }
  return clientCache.get(key);
}

// Manage API keys & Configure Gemini SDK
const clients = new Map();

const VALID_MODELS = GEMINI_MODEL_IDS;
const exhaustedModels = new Map();
const overloadedModels = new Map();
const OVERLOADED_MODEL_COOLDOWN_MS = 60_000;

function sleepAbortable(ms, signals = []) {
  const activeSignals = (signals || []).filter(Boolean);
  if (activeSignals.some((s) => s.aborted)) {
    return Promise.reject(
      activeSignals.find((s) => s.aborted)?.reason ||
        new Error("AI request canceled"),
    );
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(
        activeSignals.find((s) => s.aborted)?.reason ||
          new Error("AI request canceled"),
      );
    };
    const cleanup = () => {
      for (const sig of activeSignals)
        sig.removeEventListener("abort", onAbort);
    };
    for (const sig of activeSignals)
      sig.addEventListener("abort", onAbort, { once: true });
  });
}

function markModelOverloaded(modelName, configuration) {
  if (!modelName) return;
  const key = `${configuration?.credentialId || "default"}:${modelName}`;
  overloadedModels.set(key, Date.now() + OVERLOADED_MODEL_COOLDOWN_MS);
}

function isModelOverloaded(modelName, configuration) {
  const key = `${configuration?.credentialId || "default"}:${modelName}`;
  const until = overloadedModels.get(key);
  if (!until) return false;
  if (until > Date.now()) return true;
  overloadedModels.delete(key);
  return false;
}

const ALLOWED_GENERATION_CONFIG_KEYS = new Set([
  "candidateCount",
  "stopSequences",
  "maxOutputTokens",
  "temperature",
  "topP",
  "topK",
  "responseMimeType",
  "responseSchema",
  "presencePenalty",
  "frequencyPenalty",
  "responseLogprobs",
  "logprobs",
  "thinkingConfig",
  "speechConfig",
  "audioTimestamp",
  "seed",
  "responseModalities",
]);

/**
 * Checks if a model is currently exhausted and cleans up expired entries.
 */
export function markModelExhausted(
  modelName,
  error = { message: "daily quota" },
  configuration = geminiConfiguration(),
) {
  if (modelName)
    exhaustedModels.set(
      `${configuration.credentialId}:${modelName}`,
      geminiQuotaError(error, modelName),
    );
}

function getModelQuotaError(modelName, configuration) {
  const quotaKey = `${configuration?.credentialId || "default"}:${modelName}`;
  const blocked = exhaustedModels.get(quotaKey);
  if (blocked?.resetAt && Date.parse(blocked.resetAt) > Date.now())
    return blocked;
  exhaustedModels.delete(quotaKey);
}

/**
 * Normalizes model names, replacing deprecated or quota-exhausted models
 * with the currently active and verified models.
 */
function resolveModelName(
  requestedModel,
  configuration,
  { strictModel = false } = {},
) {
  const preferred =
    (requestedModel && requestedModel.trim()) ||
    configuration?.model ||
    process.env.GEMINI_MODEL ||
    AI_MODELS[0].id;
  const normalized = normalizeModelId(preferred);
  if (!VALID_MODELS.includes(normalized)) {
    const fallback = normalizeModelId(
      configuration?.model || process.env.GEMINI_MODEL || AI_MODELS[0].id,
    );
    if (VALID_MODELS.includes(fallback)) {
      console.warn(
        `[Gemini API] Model '${preferred}' is not in catalog. Falling back to '${fallback}'.`,
      );
      return fallback;
    }
    throw new ServiceError("Select one of the supported Gemini models.", 400);
  }
  const blocked = getModelQuotaError(normalized, configuration);
  if (blocked) throw blocked;
  if (!strictModel && isModelOverloaded(normalized, configuration)) {
    const healthy = AI_MODELS.find(
      ({ id }) =>
        id !== normalized &&
        !getModelQuotaError(id, configuration) &&
        !isModelOverloaded(id, configuration),
    );
    if (healthy) {
      console.warn(
        `[Gemini API] Skipping overloaded model ${normalized} during cooldown; using ${healthy.id}`,
      );
      return healthy.id;
    }
  }
  return normalized;
}

/**
 * Send prompts & Receive responses
 * @param {string} prompt - The prompt to send to the Gemini model
 * @param {string|null} modelOrInstruction - Optional model name (e.g., 'gemini-2.5-flash') or system instruction
 * @param {string|null} maybeInstruction - Optional system instruction if model name was provided as 2nd arg
 * @returns {Promise<string>} The generated text response
 */
export const generateText = async (
  prompt,
  modelOrInstruction = null,
  maybeInstructionOrConfig = null,
  maybeConfig = {},
) => {
  let modelName = null;
  let systemInstruction = null;
  let generationConfig = {};

  const isModelName =
    typeof modelOrInstruction === "string" &&
    !modelOrInstruction.includes(" ") &&
    !modelOrInstruction.includes("\n") &&
    (modelOrInstruction.startsWith("gemini-") ||
      modelOrInstruction.startsWith("models/"));

  if (isModelName) {
    modelName = modelOrInstruction;
    if (
      typeof maybeInstructionOrConfig === "object" &&
      maybeInstructionOrConfig !== null
    ) {
      generationConfig = maybeInstructionOrConfig;
      systemInstruction = null;
    } else {
      systemInstruction = maybeInstructionOrConfig;
      generationConfig = maybeConfig || {};
    }
  } else if (
    typeof modelOrInstruction === "object" &&
    modelOrInstruction !== null
  ) {
    generationConfig = modelOrInstruction;
  } else {
    systemInstruction = modelOrInstruction;
    if (
      maybeInstructionOrConfig &&
      typeof maybeInstructionOrConfig === "object"
    ) {
      generationConfig = maybeInstructionOrConfig;
    } else {
      generationConfig = maybeConfig || {};
    }
  }

  return withProviderFallback(generationConfig, (config) =>
    generateMultimodalText(prompt, [], systemInstruction, modelName, config),
  );
};

// Answers of the shared Gemini keys normally take five to fifteen seconds. A request without an answer after that is
// mostly stuck, so it is sent again with another key. OpenAI needs about fifty seconds for a whole test file, so it is
// asked only when the caller can wait that long; otherwise its answer would be paid for and thrown away.
const SECOND_REQUEST_AFTER_MS = 16_000;
const OTHER_PROVIDER_AFTER_MS = 18_000;
const OTHER_PROVIDER_NEEDS_MS = 40_000;

/**
 * `preferGeminiPool` sends a burst of requests to the shared Gemini keys. One stuck or refused request must not cost
 * a file of the batch its tests, so further requests follow when the first one stalls or fails. The first answer
 * counts and the other requests are cancelled.
 */
async function withProviderFallback(generationConfig, send) {
  if (
    !generationConfig?.preferGeminiPool ||
    generationConfig.apiKey ||
    !hasGeminiPoolKeys()
  ) {
    return send(generationConfig);
  }
  const callerSignal = generationConfig.signal;
  const started = Date.now();
  const plan = [
    { after: 0, config: generationConfig },
    { after: SECOND_REQUEST_AFTER_MS, config: generationConfig },
  ];
  const canWaitForOtherProvider =
    generationConfig.allowOpenAiFallback !== false &&
    (generationConfig.totalTimeoutMs ?? Infinity) >=
    OTHER_PROVIDER_AFTER_MS + OTHER_PROVIDER_NEEDS_MS;
  if (canWaitForOtherProvider && isOpenAiPrimaryActive()) {
    plan.push({
      after: OTHER_PROVIDER_AFTER_MS,
      config: {
        ...generationConfig,
        preferGeminiPool: false,
        openAiRequestsPerKey: 5,
      },
    });
  }
  const controllers = [];
  let timer = null;
  try {
    return await new Promise((resolve, reject) => {
      let running = 0;
      let firstError = null;
      const startNext = () => {
        clearTimeout(timer);
        const step = plan.shift();
        if (!step) return;
        const controller = new AbortController();
        controllers.push(controller);
        running++;
        send({
          ...step.config,
          signal: callerSignal
            ? AbortSignal.any([controller.signal, callerSignal])
            : controller.signal,
        }).then(resolve, (error) => {
          running--;
          firstError ||= error;
          const final =
            callerSignal?.aborted || error?.code === "AI_JOB_BUDGET_EXCEEDED";
          if (final || (!plan.length && !running)) reject(final ? error : firstError);
          else if (plan.length) startNext();
        });
        if (plan.length) {
          timer = setTimeout(
            startNext,
            Math.max(0, plan[0].after - (Date.now() - started)),
          );
        }
      };
      startNext();
    });
  } finally {
    clearTimeout(timer);
    for (const controller of controllers) controller.abort();
  }
}

export const generateTextWithTelemetry = async (
  prompt,
  modelOrInstruction = null,
  maybeInstructionOrConfig = null,
  maybeConfig = {},
) => {
  let modelName = null;
  let systemInstruction = null;
  let generationConfig = {};

  if (
    typeof modelOrInstruction === "string" &&
    (modelOrInstruction.startsWith("gemini-") ||
      modelOrInstruction.includes("/"))
  ) {
    modelName = modelOrInstruction;
    if (
      typeof maybeInstructionOrConfig === "object" &&
      maybeInstructionOrConfig !== null
    ) {
      generationConfig = { ...maybeInstructionOrConfig, returnTelemetry: true };
      systemInstruction = null;
    } else {
      systemInstruction = maybeInstructionOrConfig;
      generationConfig = { ...(maybeConfig || {}), returnTelemetry: true };
    }
  } else if (
    typeof modelOrInstruction === "object" &&
    modelOrInstruction !== null
  ) {
    generationConfig = { ...modelOrInstruction, returnTelemetry: true };
  } else {
    systemInstruction = modelOrInstruction;
    if (
      maybeInstructionOrConfig &&
      typeof maybeInstructionOrConfig === "object"
    ) {
      generationConfig = { ...maybeInstructionOrConfig, returnTelemetry: true };
    } else {
      generationConfig = { ...(maybeConfig || {}), returnTelemetry: true };
    }
  }

  return generateMultimodalText(
    prompt,
    [],
    systemInstruction,
    modelName,
    generationConfig,
  );
};

/**
 * Send prompts & attachments (images) & Receive responses
 * @param {string} prompt - The prompt to send to the Gemini model
 * @param {Array<{ data: string, mimeType: string }>} images - Optional array of images in base64
 * @param {string|null} systemInstruction - Optional system instruction for the model
 * @param {string|object|null} modelNameOrConfig - Optional specific model name or generationConfig
 * @param {object} maybeConfig - Optional generationConfig
 * @returns {Promise<string>} The generated text response
 */
// Track in-flight requests per OpenAI pool slot so parallel bursts (e.g. chunked
// system test generation) overflow immediately to the Gemini pool instead of
// queuing behind 2 OpenAI keys until hitting request timeouts.
const inFlightOpenAiBySlot = new Map();

export const generateMultimodalText = async (
  prompt,
  images = [],
  systemInstruction = null,
  modelNameOrConfig = null,
  maybeConfig = {},
) => {
  if (process.env.AI_PROVIDER_MODE === "fixture") {
    if (!isCollaborationLocalTest()) {
      throw new ServiceError(
        "Fixture AI is restricted to the isolated collaboration test environment",
        503,
      );
    }
    if (
      String(prompt).startsWith(
        "Extract only explicit durable USER requirements",
      )
    )
      return '{"notes":[]}';
    if (String(prompt).startsWith("Summarize stored chat DATA"))
      return "[LOCAL AI FIXTURE] Shared conversation context retained for the collaboration test.";
    return "[LOCAL AI FIXTURE] Shared project chat response. This deterministic response verifies collaboration; no live Gemini request was made.";
  }
  const openAiPrimary =
    !modelNameOrConfig?.apiKey &&
    !maybeConfig?.apiKey &&
    isOpenAiPrimaryActive();
  const configuration = geminiConfiguration(undefined, {
    required: !openAiPrimary,
  });
  let genAI = configuration.apiKey
    ? clients.get(configuration.credentialId)
    : null;
  if (configuration.apiKey && !genAI) {
    genAI = new GoogleGenerativeAI(configuration.apiKey);
    clients.set(configuration.credentialId, genAI);
  }

  let modelName = null;
  let generationConfig = {};

  if (typeof modelNameOrConfig === "string") {
    modelName = modelNameOrConfig;
    generationConfig = maybeConfig || {};
  } else if (modelNameOrConfig && typeof modelNameOrConfig === "object") {
    generationConfig = modelNameOrConfig;
  } else {
    generationConfig = maybeConfig || {};
  }

  const taskType =
    generationConfig.taskType ||
    getCurrentGeminiChannel() ||
    configuration.feature ||
    "integration";
  const resolvedApiKey =
    generationConfig.apiKey ||
    configuration.apiKey ||
    getGeminiApiKey(taskType);
  if (generationConfig.apiKey) {
    genAI = getGeminiClient(taskType, generationConfig.apiKey);
  }

  const {
    requestTimeoutMs,
    totalTimeoutMs,
    maxAttempts,
    requestProfile,
    providerSlotBudget,
    maxOpenAiSlots,
    onRetry,
    onWait,
    retryBaseDelayMs,
    strictModel,
    allowModelFallback,
    taskType: _taskType,
    apiKey: _apiKey,
    returnTelemetry: _returnTelemetry,
    userId: _userId,
    model: _model,
    signal: callerSignal,
    timeout: _timeout,
    preferGeminiPool: _preferGeminiPool,
    openAiRequestsPerKey: _openAiRequestsPerKey,
    ...providerConfig
  } = generationConfig;

  const hasProviderSlotBudget = Number.isFinite(Number(providerSlotBudget));
  let remainingProviderSlots = hasProviderSlotBudget
    ? Math.max(1, Number(providerSlotBudget))
    : Number.POSITIVE_INFINITY;
  const isUnitRequest =
    requestProfile === "unit-fast" || requestProfile === "unit-full";
  // System Test draft generation is intentionally bounded. It is a browser-test
  // draft and must not inherit the longer primary-provider timeout used by
  // verification/full-stack jobs.
  const isFastSystemRequest = requestProfile === "system-fast";
  const configuredRequestTimeout = Number.parseInt(
    process.env.OPENAI_PRIMARY_REQUEST_TIMEOUT_MS || "",
    10,
  );
  const configuredTotalTimeout = Number.parseInt(
    process.env.OPENAI_PRIMARY_TOTAL_TIMEOUT_MS || "",
    10,
  );
  // Requests sent straight to the Gemini pool are short steps inside a longer job, so their own limits apply as well.
  const usesOwnTimeouts =
    isUnitRequest || isFastSystemRequest || _preferGeminiPool === true;
  const providerRequestTimeoutMs = usesOwnTimeouts
    ? requestTimeoutMs ?? 120000
    : Number.isFinite(configuredRequestTimeout) && configuredRequestTimeout > 0
      ? configuredRequestTimeout
      : requestTimeoutMs ?? 120000;
  const providerTotalTimeoutMs = usesOwnTimeouts
    ? totalTimeoutMs ?? 300000
    : Number.isFinite(configuredTotalTimeout) && configuredTotalTimeout > 0
      ? configuredTotalTimeout
      : totalTimeoutMs ?? 300000;

  const logProviderFailure = ({
    provider,
    keyLabel,
    model,
    error,
    elapsedMs,
    fallbackReason,
  }) => {
    console.warn(
      `[AI provider] provider=${provider} key=${keyLabel || "unknown"} model=${model || "unknown"} ` +
        `status=${error?.status ?? error?.statusCode ?? "none"} ` +
        `requestId=${error?.requestId || "none"} elapsedMs=${elapsedMs ?? "unknown"} ` +
        `fallbackReason=${fallbackReason || "none"}`,
    );
  };

  const cleanProviderConfig = {};
  for (const [key, value] of Object.entries(providerConfig)) {
    if (ALLOWED_GENERATION_CONFIG_KEYS.has(key) && value !== undefined) {
      cleanProviderConfig[key] = value;
    }
  }

  const poolKeys =
    !generationConfig.apiKey && hasGeminiPoolKeys() ? getGeminiPoolKeys() : [];
  const usePool = poolKeys.length > 0;
  const primaryModelName = usePool
    ? getGeminiPoolModels(
        modelName || configuration.model || process.env.GEMINI_MODEL || null,
        { strictModel: strictModel === true || allowModelFallback === false },
      )[0]
    : resolveModelName(modelName, configuration, {
        strictModel: strictModel === true,
      });
  const triedModels = new Set([primaryModelName]);
  let currentModelName = primaryModelName;
  const budget = currentAiJobBudget();
  const callerSignals = [callerSignal, budget?.signal].filter(Boolean);

  const createModelInstance = (mName, client = genAI) => {
    const modelOptions = { model: mName };
    const specialist = ["general", "chatbox"].includes(configuration.feature)
      ? ""
      : buildAgentInstruction(configuration.feature);
    if (specialist || systemInstruction) {
      modelOptions.systemInstruction = [specialist, systemInstruction]
        .filter(Boolean)
        .join("\n");
    }
    return client.getGenerativeModel(modelOptions);
  };

  const parts = [];

  if (Array.isArray(images) && images.length > 0) {
    for (const img of images) {
      if (!img?.data) continue;
      const base64Data = img.data.includes(";base64,")
        ? img.data.split(";base64,")[1]
        : img.data;
      parts.push({
        inlineData: {
          data: base64Data,
          mimeType: img.mimeType || "image/png",
        },
      });
    }
  }

  parts.push({ text: prompt });

  const apiCall = async (
    { signal },
    activeModel = primaryModelName,
    activeClient = genAI,
    activeKey = resolvedApiKey,
    credentialLabel = configuration.keyEnv,
  ) => {
    const requestSignal = callerSignals.length
      ? AbortSignal.any([signal, ...callerSignals])
      : signal;
    const providerCallStartedAt = Date.now();
    requestSignal.throwIfAborted();
    if (!usePool) {
      const blocked = getModelQuotaError(activeModel, configuration);
      if (blocked) throw blocked;
    }
    await budget?.beforeRequest();
    requestSignal.throwIfAborted();
    try {
      const model = createModelInstance(activeModel, activeClient);
      const callStartTime = Date.now();
      const result = await model.generateContent(
        {
          contents: [{ role: "user", parts }],
          generationConfig: {
            maxOutputTokens: 65536,
            ...cleanProviderConfig,
            ...(configuration.feature === "chatbox" &&
            chatThinkingConfig(activeModel)
              ? { thinkingConfig: chatThinkingConfig(activeModel) }
              : {}),
          },
        },
        { signal: requestSignal },
      );
      if (requestSignal.aborted)
        throw requestSignal.reason || new Error("AI request canceled");
      const durationMs = Date.now() - callStartTime;
      await budget?.record(result.response?.usageMetadata);
      console.log(
        `[AI provider] provider=gemini key=${credentialLabel || "unknown"} model=${activeModel} ` +
          `status=200 requestId=none elapsedMs=${durationMs} fallbackReason=none`,
      );
      if (
        result.response &&
        result.response.candidates &&
        result.response.candidates.length > 0
      ) {
        console.log(
          `[Gemini API] Provider returned version info (if any):`,
          result.response.modelVersion || "N/A",
        );
      }
      let rawText = "";
      try {
        rawText =
          typeof result.response?.text === "function"
            ? result.response.text()
            : result.response?.text || "";
      } catch (_) {
        rawText = "";
      }

      const usageMetadata = result.response?.usageMetadata;
      const promptTokens =
        usageMetadata?.promptTokenCount ||
        Math.max(1, Math.round(prompt.length / 4));
      const completionTokens =
        usageMetadata?.candidatesTokenCount ||
        Math.max(1, Math.round((rawText || "").length / 4));
      const totalTokens =
        usageMetadata?.totalTokenCount || promptTokens + completionTokens;

      try {
        recordGeminiTokenUsage({
          taskType,
          apiKey: activeKey,
          modelName: activeModel,
          usageMetadata: result.response?.usageMetadata,
          promptText: prompt,
          responseText: rawText,
        });
      } catch (trackingErr) {
        console.warn(
          "[geminiTokenTracker] Error recording usage:",
          trackingErr.message,
        );
      }

      const telemetry = {
        durationMs,
        durationSeconds: Number((durationMs / 1000).toFixed(2)),
        tokens: {
          prompt: promptTokens,
          completion: completionTokens,
          total: totalTokens,
        },
        model: activeModel,
      };

      if (generationConfig?.userId) {
        import("./aiQuota.service.js")
          .then(({ incrementTokenUsage }) => {
            incrementTokenUsage(generationConfig.userId, totalTokens).catch(
              () => {},
            );
          })
          .catch(() => {});
      }

      if (generationConfig?.returnTelemetry) {
        return {
          text: rawText,
          telemetry,
        };
      }

      return rawText;
    } catch (primaryErr) {
      logProviderFailure({
        provider: "gemini",
        keyLabel: credentialLabel,
        model: activeModel,
        error: primaryErr,
        elapsedMs: primaryErr?.elapsedMs || Date.now() - providerCallStartedAt,
        fallbackReason: requestSignal.aborted ? "request_aborted_or_timeout" : "retry_or_fallback",
      });
      if (requestSignal.aborted) throw primaryErr;
      if (
        primaryErr.status === 429 ||
        /429|quota exceeded|RESOURCE_EXHAUSTED/i.test(primaryErr.message || "")
      ) {
        try {
          recordGeminiRateLimit({
            taskType,
            apiKey: activeKey,
            modelName: activeModel,
            error: primaryErr,
          });
        } catch (rateLimitErr) {
          console.warn(
            "[geminiTokenTracker] Error recording rate limit:",
            rateLimitErr.message,
          );
        }
        if (!usePool && isDailyQuotaError(primaryErr))
          markModelExhausted(activeModel, primaryErr, configuration);
        throw geminiQuotaError(primaryErr, activeModel);
      }
      throw primaryErr;
    }
  };

  const resolvedOpenAiPrimary =
    !generationConfig.apiKey &&
    !(generationConfig.preferGeminiPool && usePool) &&
    openAiPrimary;
  if (resolvedOpenAiPrimary) {
    const oaiKeys = getOpenAiPoolKeys();
    const oaiModels = getOpenAiPoolModels(modelName);
    const oaiBaseUrl = getOpenAiBaseUrl();
    const deadline = Date.now() + (
      providerTotalTimeoutMs
    );
    const perRequestTimeout = providerRequestTimeoutMs;
    const configuredOpenAiSlotLimit = Number.isFinite(Number(maxOpenAiSlots))
      ? Math.max(1, Number(maxOpenAiSlots))
      : 6;
    const maxSlots = Math.min(
      oaiKeys.length * oaiModels.length,
      configuredOpenAiSlotLimit,
      remainingProviderSlots,
    );
    const triedOpenAiSlots = new Set();
    const specialist = ["general", "chatbox"].includes(configuration.feature)
      ? ""
      : buildAgentInstruction(configuration.feature);
    const fullSystemInstruction =
      [specialist, systemInstruction].filter(Boolean).join("\n") || null;
    const hasGeminiFallback = usePool || Boolean(resolvedApiKey);
    let lastOpenAiError = null;

    for (let attemptIdx = 0; attemptIdx < maxSlots; attemptIdx++) {
      if (callerSignals.some((s) => s.aborted)) {
        throw (
          callerSignals.find((s) => s.aborted)?.reason ||
          new Error("AI request canceled")
        );
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        lastOpenAiError ||= new Error("OpenAI request deadline exceeded.");
        break;
      }
      const { healthy } = selectHealthyOpenAiSlots({
        keys: oaiKeys,
        models: oaiModels,
        excludeSlotKeys: triedOpenAiSlots,
      });
      if (healthy.length === 0) break;

      const availableSlots = hasGeminiFallback
        ? healthy.filter(
            (s) =>
              (inFlightOpenAiBySlot.get(s.id) || 0) <
              (generationConfig.openAiRequestsPerKey || 1),
          )
        : healthy;
      if (availableSlots.length === 0 && hasGeminiFallback) {
        // All healthy OpenAI slots are currently serving an active request;
        // overflow immediately to the Gemini key pool instead of queuing/timing out.
        break;
      }
      const slot = availableSlots[0] || healthy[0];
      triedOpenAiSlots.add(slot.id);
      inFlightOpenAiBySlot.set(slot.id, (inFlightOpenAiBySlot.get(slot.id) || 0) + 1);
      remainingProviderSlots -= 1;
      const slotStartedAt = Date.now();

      try {
        return await runGeminiRequest(
          async ({ signal }) => {
            const requestSignal = callerSignals.length
              ? AbortSignal.any([signal, ...callerSignals])
              : signal;
            requestSignal.throwIfAborted();
            await budget?.beforeRequest();
            requestSignal.throwIfAborted();

            const callStartTime = Date.now();
            const oaiResult = await invokeOpenAiModel({
              apiKey: slot.apiKey,
              model: slot.model,
              baseUrl: oaiBaseUrl,
              prompt,
              images,
              systemInstruction: fullSystemInstruction,
              maxOutputTokens: cleanProviderConfig.maxOutputTokens || 16384,
              temperature: cleanProviderConfig.temperature,
              responseMimeType: cleanProviderConfig.responseMimeType,
              responseSchema: cleanProviderConfig.responseSchema,
              signal: requestSignal,
            });
            if (requestSignal.aborted)
              throw requestSignal.reason || new Error("AI request canceled");
            const durationMs = Date.now() - callStartTime;
            const rawText = oaiResult.text || "";
            const promptTokens =
              oaiResult.usage?.promptTokenCount ||
              Math.max(1, Math.round(prompt.length / 4));
            const completionTokens =
              oaiResult.usage?.candidatesTokenCount ||
              Math.max(1, Math.round(rawText.length / 4));
            const totalTokens =
              oaiResult.usage?.totalTokenCount ||
              promptTokens + completionTokens;

            await budget?.record(
              oaiResult.usage || {
                promptTokenCount: promptTokens,
                candidatesTokenCount: completionTokens,
                totalTokenCount: totalTokens,
              },
            );
            console.log(
              `[AI provider] provider=openai key=${slot.keyLabel} model=${slot.model} status=200 ` +
                `requestId=${oaiResult.requestId || "none"} elapsedMs=${durationMs} fallbackReason=none`,
            );
            try {
              recordGeminiTokenUsage({
                taskType:
                  configuration.feature ||
                  getCurrentGeminiChannel() ||
                  "INTEGRATION_TEST",
                apiKey: slot.apiKey,
                modelName: `openai/${slot.model}`,
                usageMetadata: {
                  promptTokenCount: promptTokens,
                  candidatesTokenCount: completionTokens,
                  totalTokenCount: totalTokens,
                },
                promptText: prompt,
                responseText: rawText,
              });
            } catch (trackErr) {
              console.warn(
                `[OpenAI Primary] Token tracking skipped: ${trackErr?.message || "unknown"}`,
              );
            }

            if (generationConfig?.userId) {
              import("./aiQuota.service.js")
                .then(({ incrementTokenUsage }) => {
                  incrementTokenUsage(
                    generationConfig.userId,
                    totalTokens,
                  ).catch(() => {});
                })
                .catch(() => {});
            }

            if (generationConfig?.returnTelemetry) {
              return {
                text: rawText,
                telemetry: {
                  durationMs,
                  durationSeconds: Number((durationMs / 1000).toFixed(2)),
                  tokens: {
                    prompt: promptTokens,
                    completion: completionTokens,
                    total: totalTokens,
                  },
                  model: oaiResult.actualModel || `openai/${slot.model}`,
                },
              };
            }
            return rawText;
          },
          {
            requestTimeoutMs: Math.min(perRequestTimeout, remaining),
            totalTimeoutMs: remaining,
            maxAttempts: 1,
            onWait,
            onTimeout: ({ elapsedMs }) => {
              console.warn(
                `[AI provider] provider=openai key=${slot.keyLabel} model=${slot.model} ` +
                  `status=none requestId=none elapsedMs=${elapsedMs} fallbackReason=request_timeout`,
              );
            },
            retryBaseDelayMs: 0,
          },
        );
      } catch (oaiErr) {
        lastOpenAiError = oaiErr;
        if (
          oaiErr?.code === "AI_JOB_BUDGET_EXCEEDED" ||
          callerSignals.some((s) => s.aborted)
        ) {
          throw oaiErr;
        }
        console.warn(
          `[OpenAI Primary] ${slot.keyLabel}:${slot.model} failed after ${oaiErr?.elapsedMs || (Date.now() - slotStartedAt)}ms ` +
          `(status=${oaiErr?.status || 'none'}, code=${oaiErr?.code || 'none'}, ` +
          `requestId=${oaiErr?.requestId || 'none'}, promptChars=${String(prompt || '').length}, ` +
          `systemChars=${String(fullSystemInstruction || '').length}): ${String(oaiErr?.message || 'Unknown error').slice(0, 300)}`,
        );
        if (isOpenAiFailoverEligibleError(oaiErr)) {
          markOpenAiSlotFailed(slot.apiKey, slot.model, oaiErr);
          const nextPreview = selectHealthyOpenAiSlots({
            keys: oaiKeys,
            models: oaiModels,
            excludeSlotKeys: triedOpenAiSlots,
          });
          const nextSlot = nextPreview.healthy[0];
          if (nextSlot) {
            logProviderFailure({
              provider: "openai",
              keyLabel: slot.keyLabel,
              model: slot.model,
              error: oaiErr,
              elapsedMs: oaiErr?.elapsedMs || Date.now() - slotStartedAt,
              fallbackReason: `next_openai_slot:${nextSlot.keyLabel}`,
            });
            await notifyOpenAiFailover({
              fromSlot: slot,
              nextSlot,
              error: oaiErr,
            });
            continue;
          }
          if (hasGeminiFallback) {
            logProviderFailure({
              provider: "openai",
              keyLabel: slot.keyLabel,
              model: slot.model,
              error: oaiErr,
              elapsedMs: oaiErr?.elapsedMs || Date.now() - slotStartedAt,
              fallbackReason: "gemini_pool",
            });
            await notifyOpenAiFailover({
              fromSlot: slot,
              error: oaiErr,
              fallbackToGemini: true,
            });
            break;
          }
          throw oaiErr;
        }
        throw oaiErr;
      } finally {
        const remainingInFlight = (inFlightOpenAiBySlot.get(slot.id) || 1) - 1;
        if (remainingInFlight <= 0) inFlightOpenAiBySlot.delete(slot.id);
        else inFlightOpenAiBySlot.set(slot.id, remainingInFlight);
      }
    }

    if (!hasGeminiFallback) {
      throw (
        lastOpenAiError || new Error("OpenAI primary pool attempts exhausted")
      );
    }
    if (lastOpenAiError && triedOpenAiSlots.size === 0) {
      await notifyOpenAiFailover({
        fromSlot: null,
        error: lastOpenAiError,
        fallbackToGemini: true,
      });
    }
  }

  if (usePool) {
    const poolModels = getGeminiPoolModels(
      modelName || configuration.model || process.env.GEMINI_MODEL || null,
      {
        strictModel: strictModel === true || allowModelFallback === false,
      },
    );
    // A burst may outgrow the two usual models, so it can also use the remaining one when both are overloaded.
    const isBatchRequest =
      _preferGeminiPool === true &&
      strictModel !== true &&
      allowModelFallback !== false;
    if (isBatchRequest) {
      for (const { id } of AI_MODELS) {
        if (!poolModels.includes(id)) poolModels.push(id);
      }
    }
    const deadline = Date.now() + providerTotalTimeoutMs;
    const perRequestTimeout = providerRequestTimeoutMs;
    const maxSlotsPerRound = Math.min(
      poolKeys.length * poolModels.length,
      6,
      remainingProviderSlots,
    );
    const maxWaitRounds = isBatchRequest ? 6 : 2;
    let lastPoolError = null;

    for (
      let round = 0;
      round <= maxWaitRounds && remainingProviderSlots > 0;
      round++
    ) {
      const triedInRound = new Set();
      // An overloaded model is overloaded for every key, so the next attempt moves to another model first.
      const overloadedModels = new Set();
      let roundAttempts = 0;

      while (roundAttempts < maxSlotsPerRound && remainingProviderSlots > 0) {
        if (callerSignals.some((s) => s.aborted)) {
          throw (
            callerSignals.find((s) => s.aborted)?.reason ||
            new Error("AI request canceled")
          );
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw (
            lastPoolError ||
            new Error("Gemini request deadline exceeded. Retry this job later.")
          );
        }

        const { healthy, minWaitMs, allDailyExhausted } =
          selectHealthyPoolSlots({
            keys: poolKeys,
            models: poolModels,
            excludeSlotKeys: triedInRound,
            avoidModels: [...overloadedModels],
          });

        if (healthy.length === 0) {
          if (allDailyExhausted) {
            throw (
              lastPoolError ||
              geminiQuotaError(
                {
                  message: "Daily quota exhausted across all shared pool keys",
                },
                poolModels[0],
              )
            );
          }
          if (round < maxWaitRounds && minWaitMs > 0) {
            const waitMs = Math.min(minWaitMs, 65_000);
            if (Date.now() + waitMs < deadline) {
              const waitSec = Math.ceil(waitMs / 1000);
              const busyMsg = `AI rate limit reached across keys. Waiting ~${waitSec}s before continuing — this may take extra time.`;
              await notifyAiBusy({
                type: "rate_limit_wait",
                waitMs,
                retryAt: new Date(Date.now() + waitMs).toISOString(),
                message: busyMsg,
              });
              await onRetry?.({
                attempt: round + 1,
                maxAttempts: maxWaitRounds + 1,
                waitMs,
                reason: "rate limit (429)",
              });
              await sleepAbortable(waitMs, callerSignals);
              break;
            }
          }
          throw (
            lastPoolError ||
            new Error(
              "All shared Gemini keys are currently rate-limited. Retry shortly.",
            )
          );
        }

        const slot = healthy[0];
        triedInRound.add(slot.id);
        roundAttempts++;
        markPoolSlotUsed(slot.apiKey, slot.model);
        remainingProviderSlots -= 1;
        const slotClient = getGeminiClient(taskType, slot.apiKey);

        try {
          const answer = await runGeminiRequest(
            (opts) =>
              apiCall(opts, slot.model, slotClient, slot.apiKey, slot.keyLabel),
            {
              requestTimeoutMs: Math.min(perRequestTimeout, remaining),
              totalTimeoutMs: remaining,
              maxAttempts: 1,
              onWait,
              onTimeout: ({ elapsedMs }) => {
                logProviderFailure({
                  provider: "gemini",
                  keyLabel: slot.keyLabel,
                  model: slot.model,
                  error: { code: "AI_REQUEST_TIMEOUT" },
                  elapsedMs,
                  fallbackReason: "request_timeout",
                });
              },
              retryBaseDelayMs: 0,
            },
          );
          markPoolModelAnswered(slot.model);
          return answer;
        } catch (slotErr) {
          lastPoolError = slotErr;
          if (
            slotErr?.code === "AI_JOB_BUDGET_EXCEEDED" ||
            callerSignals.some((s) => s.aborted)
          ) {
            throw slotErr;
          }
          const isTimeout = slotErr?.code === "AI_REQUEST_TIMEOUT";
          const isDropped = /fetch failed|ECONNRESET|ETIMEDOUT|socket hang up/i.test(
            String(slotErr?.message || ""),
          );
          if (isTimeout || isDropped || isRateLimitOrBusyError(slotErr)) {
            const is429 =
              slotErr?.status === 429 ||
              slotErr?.statusCode === 429 ||
              /429|quota exceeded|RESOURCE_EXHAUSTED/i.test(
                String(slotErr?.message || ""),
              );
            if (is429) {
              markPoolSlotRateLimited(slot.apiKey, slot.model, slotErr);
            } else {
              markPoolSlotOverloaded(slot.apiKey, slot.model);
              // Once a second model is overloaded too, asking again at once only uses up the keys.
              if (overloadedModels.size && Date.now() + 5000 < deadline) {
                await sleepAbortable(1000 + Math.random() * 2000, callerSignals);
              }
              overloadedModels.add(slot.model);
            }
            const nextPreview = selectHealthyPoolSlots({
              keys: poolKeys,
              models: poolModels,
              excludeSlotKeys: triedInRound,
              avoidModels: [...overloadedModels],
            });
            const nextSlot = nextPreview.healthy[0];
            logProviderFailure({
              provider: "gemini",
              keyLabel: slot.keyLabel,
              model: slot.model,
              error: slotErr,
              elapsedMs: slotErr?.elapsedMs,
              fallbackReason: nextSlot
                ? `next_gemini_slot:${nextSlot.keyLabel}`
                : remainingProviderSlots > 0
                  ? "next_gemini_round"
                  : "provider_slot_budget_exhausted",
            });
            if (nextSlot) {
              const reasonLabel = is429
                ? "rate limit reached"
                : isTimeout
                  ? "request timeout"
                  : "AI overloaded";
              const switchMsg = `AI is busy (${reasonLabel}). Switching to ${nextSlot.keyLabel} (${nextSlot.model}) — this may take extra time.`;
              console.warn(
                `[GeminiPool] ${slot.keyLabel}:${slot.model} ${reasonLabel}; switching to ${nextSlot.keyLabel}:${nextSlot.model}`,
              );
              await notifyAiBusy({
                type: is429 ? "rate_limit_switch" : "overload_switch",
                from: `${slot.keyLabel}:${slot.model}`,
                to: `${nextSlot.keyLabel}:${nextSlot.model}`,
                message: switchMsg,
              });
            }
            continue;
          }
          throw slotErr;
        }
      }
    }

    throw lastPoolError || new Error("Gemini pool attempts exhausted");
  }

  const getFallbackRequest = (error) => {
    if (
      strictModel === true ||
      allowModelFallback === false ||
      error.name === "AbortError" ||
      callerSignals.some((signal) => signal.aborted)
    )
      return;
    const status = Number(error.status ?? error.statusCode);
    const message = String(error.message || "");
    if (
      (status >= 400 && status < 500) ||
      /(?:^|\[|\bHTTP\s+|\bstatus(?:\s+code)?\s*[:=]?\s*)4\d{2}\b/i.test(
        message,
      )
    )
      return;
    if (
      status !== 503 &&
      !/503|Service Unavailable|high demand|overloaded|UNAVAILABLE/i.test(
        message,
      )
    )
      return;

    const fallback =
      AI_MODELS.find(
        ({ id }) =>
          !triedModels.has(id) &&
          !getModelQuotaError(id, configuration) &&
          !isModelOverloaded(id, configuration),
      ) ||
      AI_MODELS.find(
        ({ id }) =>
          !triedModels.has(id) && !getModelQuotaError(id, configuration),
      );
    if (!fallback) return;
    const previousModel = currentModelName;
    markModelOverloaded(previousModel, configuration);
    triedModels.add(fallback.id);
    currentModelName = fallback.id;
    console.warn(
      `[Gemini API] ${previousModel} is overloaded; retrying once with ${fallback.id}`,
    );
    return (options) => apiCall(options, fallback.id);
  };

  const effectiveOnRetry =
    onRetry ||
    (({ attempt, maxAttempts, waitMs, reason }) =>
      notifyAiBusy({
        type: "rate_limit_wait",
        waitMs,
        attempt,
        maxAttempts,
        reason,
        message: `AI is busy (${reason}). Waiting ${Math.ceil(waitMs / 1000)}s to retry (${attempt}/${maxAttempts}) — this may take extra time.`,
      }));

  if (!genAI) {
    throw new ServiceError(
      "No Gemini fallback key configured after primary AI failure",
      503,
      "AI_KEY_NOT_CONFIGURED",
    );
  }

  return runGeminiRequest(apiCall, {
    requestTimeoutMs,
    totalTimeoutMs,
    maxAttempts,
    onRetry: effectiveOnRetry,
    onWait,
    onTimeout: ({ elapsedMs }) => {
      logProviderFailure({
        provider: "gemini",
        keyLabel: configuration.keyEnv,
        model: currentModelName,
        error: { code: "AI_REQUEST_TIMEOUT" },
        elapsedMs,
        fallbackReason: "request_timeout",
      });
    },
    retryBaseDelayMs,
    getFallbackRequest,
  });
};
