/*
 * JaKoChat native (Electron main process)
 */

import Anthropic from "@anthropic-ai/sdk";
import { spawn } from "child_process";
import { DATA_DIR } from "@main/utils/constants";
import { IpcMainInvokeEvent, shell } from "electron";
import { appendFile, mkdir, readFile } from "fs/promises";
import { join } from "path";

import { logFileName, sanitizeOutput, scaledTimeoutMs } from "./utils";

export interface TranslateRequest {
    backend: "api" | "claudeCode";
    apiKey: string;
    model: string;
    system: string;
    user: string;
    quality: "fast" | "accurate";
    requestId?: string;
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

const API_BASE = "https://api.anthropic.com";

let shared: { apiKey: string; client: Anthropic; } | undefined;

function getClient(apiKey: string) {
    if (shared?.apiKey !== apiKey)
        shared = { apiKey, client: new Anthropic({ apiKey, timeout: 30_000, maxRetries: 1 }) };
    return shared.client;
}

const controllers = new Map<string, AbortController>();

const OPUS = "claude-opus-5-5";
const HAIKU = "claude-haiku-5-5";

function describeError(e: unknown): string {
    if (e instanceof Anthropic.APIUserAbortError) return "キャンセルされました。";
    if (e instanceof Anthropic.AuthenticationError) return "APIキーが無効です（認証エラー）。設定を確認してください。";
    if (e instanceof Anthropic.PermissionDeniedError) return "このAPIキーには権限がありません。";
    if (e instanceof Anthropic.NotFoundError) return "モデルが見つかりません。モデル設定を確認してください。";
    if (e instanceof Anthropic.RateLimitError) return "レート制限に達しました。少し待ってから再試行してください。";
    if (e instanceof Anthropic.APIConnectionTimeoutError) return "API接続がタイムアウトしました。";
    if (e instanceof Anthropic.APIConnectionError) return "Anthropic APIに接続できません。ネットワークを確認してください。";
    if (e instanceof Anthropic.BadRequestError) return `リクエストが不正です: ${e.message}`;
    if (e instanceof Anthropic.InternalServerError) return `Anthropic側のサーバーエラーです (${e.status})。`;
    if (e instanceof Anthropic.APIError) return `APIエラー (${e.status}): ${e.message}`;
    return `予期しないエラー: ${e instanceof Error ? e.message : String(e)}`;
}

async function translateViaApi(req: TranslateRequest): Promise<TranslateResult> {
    if (!req.apiKey.trim()) return { ok: false, error: "Anthropic APIキーが未設定です。プラグイン設定で入力してください。" };

    const client = getClient(req.apiKey.trim());
    const controller = new AbortController();
    if (req.requestId) controllers.set(req.requestId, controller);
    // 30s + 40ms per input character, at most 120s (the client default of 30s still applies to short inputs)
    const opts = { signal: controller.signal, timeout: scaledTimeoutMs(req.user.length, 30_000, 120_000) };
    const startedAt = Date.now();

    const accurate = req.quality === "accurate";
    const common = {
        model: req.model,
        max_tokens: accurate ? 16384 : 8192,
        system: [{ type: "text" as const, text: req.system, cache_control: { type: "ephemeral" as const } }],
        messages: [{ role: "user" as const, content: req.user }],
        output_config: {
            effort: accurate ? "medium" as const : "low" as const,
            format: {
                type: "json_schema" as const,
                schema: {
                    type: "object",
                    properties: { text: { type: "string", description: "the final output only" } },
                    required: ["text"],
                    additionalProperties: false
                }
            }
        }
    };
    const fallbackOpts = {
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default" as const
    };

    try {
        let response;
        if (accurate) {
            // thinking omitted -> adaptive default; thinking blocks are dropped below
            response = await client.beta.messages.create({
                ...common,
                ...fallbackOpts
            }, opts);
        } else if (req.model === HAIKU) {
            response = await client.beta.messages.create({
                ...common,
                thinking: { type: "disabled" }
            }, opts);
        } else if (req.model === OPUS) {
            response = await client.beta.messages.create({
                ...common,
                ...fallbackOpts
            }, opts);
        } else {
            response = await client.beta.messages.create({
                ...common,
                thinking: { type: "between_tools" },
                ...fallbackOpts
            }, opts);
        }

        if (response.stop_reason === "refusal")
            return { ok: false, error: "Claudeが翻訳を拒否しました（refusal）。" };

        if (response.stop_reason === "max_tokens")
            return { ok: false, error: "翻訳が長すぎて途中で切れました。" };

        const rawText = response.content
            .filter((b): b is Extract<typeof b, { type: "text"; }> => b.type === "text")
            .map(b => b.text)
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
        return {
            ok: true,
            text,
            timing: {
                totalMs: Date.now() - startedAt,
                inputTokens: response.usage.input_tokens,
                cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
                cacheCreationTokens: response.usage.cache_creation_input_tokens ?? 0,
                outputTokens: response.usage.output_tokens
            }
        };
    } catch (e) {
        return { ok: false, error: describeError(e) };
    } finally {
        if (req.requestId) controllers.delete(req.requestId);
    }
}

function translateViaClaudeCode(req: TranslateRequest): Promise<TranslateResult> {
    return new Promise(resolve => {
        const args = [
            "-p",
            "--model", req.model,
            "--system-prompt", req.system,
            "--tools", "",
            "--no-session-persistence",
            "--output-format", "text",
            "--effort", req.quality === "accurate" ? "medium" : "low",
            "--setting-sources", "",
            "--strict-mcp-config",
            "--disable-slash-commands"
        ];

        let done = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (r: TranslateResult) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(r);
        };

        let child: ReturnType<typeof spawn>;
        try {
            child = spawn("claude", args, { windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"] });
        } catch (e) {
            return resolve({ ok: false, error: `claude CLIを起動できません: ${String(e)}` });
        }

        const timeoutMs = scaledTimeoutMs(req.user.length, 60_000, 180_000);
        timer = setTimeout(() => {
            child.kill();
            finish({ ok: false, error: `Claude Code CLIが${Math.round(timeoutMs / 1000)}秒でタイムアウトしました。` });
        }, timeoutMs);

        let out = "";
        let err = "";
        child.stdout!.on("data", d => out += d);
        child.stderr!.on("data", d => err += d);
        child.on("error", e => finish({
            ok: false,
            error: (e as NodeJS.ErrnoException).code === "ENOENT"
                ? "claude CLIが見つかりません。PATHに claude があるか確認してください。"
                : `claude CLIの起動に失敗: ${e.message}`
        }));
        child.on("close", code => {
            const text = sanitizeOutput(out);
            if (code !== 0 || !text)
                return finish({ ok: false, error: `Claude Code CLIエラー (code ${code}): ${(err || out).trim().slice(0, 300)}` });
            finish({ ok: true, text });
        });

        child.stdin!.on("error", () => { /* surfaced via close */ });
        child.stdin!.end(req.user);
    });
}

// patcher.js (which this file is bundled into) lives in the dist folder, and so does jakochat-version.txt.
export async function getInstalledVersion(_: IpcMainInvokeEvent): Promise<string | null> {
    try {
        const v = (await readFile(join(__dirname, "jakochat-version.txt"), "utf-8")).trim();
        return v || null;
    } catch {
        return null;
    }
}

// ---------- local conversation log ----------

const LOG_DIR = join(DATA_DIR, "JaKoChat-logs");
let logChain: Promise<void> = Promise.resolve();

/** Appends one JSONL line to <DATA_DIR>/JaKoChat-logs/YYYY-MM.jsonl. Writes are serialized; failures are swallowed. */
export function appendLog(_: IpcMainInvokeEvent, line: string): Promise<void> {
    if (typeof line !== "string" || !line) return Promise.resolve();
    logChain = logChain.then(async () => {
        try {
            let ts: string | undefined;
            try { ts = JSON.parse(line)?.ts; } catch { }
            await mkdir(LOG_DIR, { recursive: true });
            await appendFile(join(LOG_DIR, logFileName(ts)), line.replace(/[\r\n]+/g, " ") + "\n", "utf-8");
        } catch { }
    });
    return logChain;
}

export async function openLogFolder(_: IpcMainInvokeEvent): Promise<void> {
    try {
        await mkdir(LOG_DIR, { recursive: true });
        await shell.openPath(LOG_DIR);
    } catch { }
}

export function cancel(_: IpcMainInvokeEvent, requestId: string) {
    // chunks of one long translation are registered as `${requestId}#${index}`
    for (const [id, controller] of [...controllers]) {
        if (id === requestId || id.startsWith(`${requestId}#`)) {
            controller.abort();
            controllers.delete(id);
        }
    }
}

// Opens the TLS connection only; no API call is made and no credentials are sent.
export async function warmup(_: IpcMainInvokeEvent, apiKey: string) {
    try {
        const key = (apiKey ?? "").trim();
        if (!key) return;
        getClient(key);
        const res = await fetch(API_BASE, { method: "HEAD", signal: AbortSignal.timeout(5000) });
        await res.body?.cancel();
    } catch { }
}

export async function translate(_: IpcMainInvokeEvent, req: TranslateRequest): Promise<TranslateResult> {
    try {
        return req.backend === "claudeCode" ? await translateViaClaudeCode(req) : await translateViaApi(req);
    } catch (e) {
        return { ok: false, error: describeError(e) };
    }
}
