/*
 * JaKoChat (Phoenix) - Anthropic Messages API call.
 * Mirrors translateViaApi in plugin/jaKoChat/native.ts, but over phoenix.fetch (QuickJS has no SDK).
 */

import { sanitizeOutput, scaledTimeoutMs } from "../../plugin/jaKoChat/utils";

export interface TranslateRequest {
    apiKey: string;
    model: string;
    system: string;
    user: string;
    quality: "fast" | "accurate";
    /** Overall budget for all attempts, in ms. */
    budgetMs?: number;
}

export interface TranslateTiming {
    totalMs: number;
    firstByteMs?: number;
    inputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    outputTokens: number;
}

export type TranslateResult = { ok: true; text: string; timing?: TranslateTiming; } | { ok: false; error: string; };

export const API_URL = "https://api.anthropic.com/v1/messages";
const OPUS = "claude-opus-5-5";
const HAIKU = "claude-haiku-5-5";
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
/** Same as the SDK client in native.ts: 30s per attempt (+40ms per input character, at most 120s), maxRetries 1. */
const ATTEMPT_TIMEOUT_MS = 30_000;
const MAX_ATTEMPT_TIMEOUT_MS = 120_000;
const RETRY_DELAY_MS = 500;

class TimeoutError extends Error { }

/** Rejects with TimeoutError when `p` takes longer than `ms`. The timer cannot be cancelled (QuickJS has only phoenix.sleep). */
export async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
    return Promise.race([
        p,
        phoenix.sleep(ms).then((): never => { throw new TimeoutError("timeout"); })
    ]);
}

export function buildRequest(req: TranslateRequest): { headers: Record<string, string>; body: Record<string, unknown>; } {
    const accurate = req.quality === "accurate";
    const common: Record<string, unknown> = {
        model: req.model,
        max_tokens: accurate ? 16384 : 8192,
        system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: req.user }],
        output_config: {
            effort: accurate ? "medium" : "low",
            format: {
                type: "json_schema",
                schema: {
                    type: "object",
                    properties: { text: { type: "string", description: "the final output only" } },
                    required: ["text"],
                    additionalProperties: false
                }
            }
        }
    };

    const headers: Record<string, string> = {
        "x-api-key": req.apiKey.trim(),
        "anthropic-version": "2023-06-01",
        "content-type": "application/json"
    };

    let body: Record<string, unknown>;
    let useFallback = true;
    if (accurate) {
        // thinking omitted -> adaptive default; thinking blocks are dropped from the response below
        body = { ...common };
    } else if (req.model === HAIKU) {
        body = { ...common, thinking: { type: "disabled" } };
        useFallback = false;
    } else if (req.model === OPUS) {
        body = { ...common };
    } else {
        body = { ...common, thinking: { type: "between_tools" } };
    }
    if (useFallback) {
        body.fallbacks = "default";
        headers["anthropic-beta"] = FALLBACK_BETA;
    }
    return { headers, body };
}

function describeHttp(status: number, message: string): string {
    if (status === 401) return "APIキーが無効です（認証エラー）。設定を確認してください。";
    if (status === 403) return "このAPIキーには権限がありません。";
    if (status === 404) return "モデルが見つかりません。モデル設定を確認してください。";
    if (status === 429) return "レート制限に達しました。少し待ってから再試行してください。";
    if (status === 400) return `リクエストが不正です: ${message}`;
    if (status >= 500) return `Anthropic側のサーバーエラーです (${status})。`;
    return `APIエラー (${status}): ${message}`;
}

function describeThrown(e: unknown): string {
    if (e instanceof TimeoutError) return "API接続がタイムアウトしました。";
    const msg = e instanceof Error ? e.message : String(e);
    if (/permission|denied|not allowed|without .?http/i.test(msg)) return `予期しないエラー: ${msg}`;
    return "Anthropic APIに接続できません。ネットワークを確認してください。";
}

function errorMessageOf(res: Phoenix.FetchResponse): string {
    try {
        const j = res.json<{ error?: { message?: string; }; }>();
        if (j?.error?.message) return String(j.error.message);
    } catch { }
    try {
        return res.text().slice(0, 300);
    } catch {
        return "";
    }
}

function retryable(status: number) {
    return status === 408 || status === 409 || status === 429 || status >= 500;
}

interface ApiResponse {
    stop_reason?: string;
    content?: { type: string; text?: string; }[];
    usage?: { input_tokens?: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null; output_tokens?: number; };
}

async function post(req: TranslateRequest, startedAt: number): Promise<{ ok: true; data: ApiResponse; } | { ok: false; error: string; }> {
    const attemptMs = scaledTimeoutMs(req.user.length, ATTEMPT_TIMEOUT_MS, MAX_ATTEMPT_TIMEOUT_MS);
    // no explicit budget (receive side, no hook limit): room for two attempts
    const budget = req.budgetMs ?? attemptMs * 2 + RETRY_DELAY_MS;
    const { headers, body } = buildRequest(req);
    const payload = JSON.stringify(body);
    let lastError = "予期しないエラー: 応答がありません";
    for (let attempt = 0; attempt < 2; attempt++) {
        const remaining = budget - (Date.now() - startedAt);
        if (remaining <= 1000) break;
        try {
            const res = await withTimeout(
                phoenix.fetch(API_URL, { method: "POST", headers, body: payload }),
                Math.min(attemptMs, remaining)
            );
            if (res.ok) {
                try {
                    return { ok: true, data: res.json<ApiResponse>() };
                } catch (e) {
                    return { ok: false, error: `予期しないエラー: ${e instanceof Error ? e.message : String(e)}` };
                }
            }
            lastError = describeHttp(res.status, errorMessageOf(res));
            if (!retryable(res.status)) break;
        } catch (e) {
            lastError = describeThrown(e);
        }
        if (attempt === 0) await phoenix.sleep(RETRY_DELAY_MS);
    }
    return { ok: false, error: lastError };
}

export async function translate(req: TranslateRequest): Promise<TranslateResult> {
    try {
        if (!req.apiKey.trim()) return { ok: false, error: "Anthropic APIキーが未設定です。プラグイン設定で入力してください。" };

        const startedAt = Date.now();
        const r = await post(req, startedAt);
        if (!r.ok) return r;
        const response = r.data;

        if (response.stop_reason === "refusal")
            return { ok: false, error: "Claudeが翻訳を拒否しました（refusal）。" };

        if (response.stop_reason === "max_tokens")
            return { ok: false, error: "翻訳が長すぎて途中で切れました。" };

        const rawText = (response.content ?? [])
            .filter(b => b.type === "text")
            .map(b => b.text ?? "")
            .join("")
            .trim();
        let text: string;
        try {
            const parsed = JSON.parse(rawText);
            text = typeof parsed?.text === "string" ? sanitizeOutput(parsed.text) : sanitizeOutput(rawText);
        } catch {
            text = sanitizeOutput(rawText);
        }
        if (!text) return { ok: false, error: "翻訳結果が空でした。" };
        const usage = response.usage ?? {};
        return {
            ok: true,
            text,
            timing: {
                totalMs: Date.now() - startedAt,
                inputTokens: usage.input_tokens ?? 0,
                cacheReadTokens: usage.cache_read_input_tokens ?? 0,
                cacheCreationTokens: usage.cache_creation_input_tokens ?? 0,
                outputTokens: usage.output_tokens ?? 0
            }
        };
    } catch (e) {
        return { ok: false, error: `予期しないエラー: ${e instanceof Error ? e.message : String(e)}` };
    }
}
