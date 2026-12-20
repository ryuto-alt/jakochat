/*
 * JaKoChat for Discord Phoenix (Sunbird plugin).
 * Japanese -> Korean on send, Korean -> Japanese on demand / automatically, via the Anthropic API.
 * Mirrors plugin/jaKoChat/index.tsx (Vencord); prompts and pure helpers are shared with it.
 */

import {
    buildExplainSystem, buildJaToKoSystem, buildKoToJaSystem, buildUserMessage,
    type ContextLine, type Gender, type Relation, type SlangLevel, type SpeechLevel
} from "../../plugin/jaKoChat/prompts";
import {
    applyGlossaryJa, buildFeedbackLine, buildResultLine, countTextLength, feedbackKey, fixGlossaryJa, fixGlossaryKo,
    type GlossaryEntry, hasHangul, hasLaughter, hashText, logFileName, looksContaminated, modelLabel, parseGlossary,
    pickReceiveModel, replaceChoseongReplies, shouldLog, shouldTranslateOutgoing, splitForSend, stripAddedLaughter, stripAddedTilde,
    translateInChunks
} from "../../plugin/jaKoChat/utils";
import { translate, type TranslateResult } from "./api";
import { clearContext, deleteMessage, getContext, latestOtherAuthorName, type CachedMessage, updateMessageContent, upsertMessage } from "./context";
import { flush, read, remove, save } from "./persist";
import { channelLabelFromStore, clearStoreCache, forgetMessage, meFromStore, messageFromCache, peekMessage, selectedChannel } from "./store";

declare const __VERSION__: string;

const SEND_BUDGET_MS = 55_000; // phoenix.discord.onRequest drops a request after 60s
const TINT_ON = 0xff5865f2;
const TINT_ERROR = 0xffed4245;

// ---------- settings ----------

const settings = phoenix.settings.define({
    apiKey: {
        type: "secret",
        title: "Anthropic APIキー",
        description: "翻訳に使う Anthropic API キー（sk-ant-…）。この PC の Sunbird 設定にだけ保存されます",
        default: ""
    },
    sendModel: {
        type: "select",
        title: "送信（日本語→韓国語）のモデル",
        options: [
            { value: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
            { value: "claude-opus-5-5", label: "Claude Opus 5.5" },
            { value: "claude-haiku-5-5", label: "Claude Haiku 5.5" }
        ]
    },
    receiveModel: {
        type: "select",
        title: "受信（韓国語→日本語）のモデル",
        description: "自動: 長さが longMin 文字未満なら Sonnet、以上なら Opus",
        options: [
            { value: "auto", label: "自動（長さで Sonnet / Opus）" },
            { value: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
            { value: "claude-opus-5-5", label: "Claude Opus 5.5" }
        ]
    },
    longMin: {
        type: "number",
        title: "受信モデル自動選択の文字数",
        description: "URL・メンション・絵文字・コードを除いた文字数がこれ未満なら Sonnet、以上なら Opus",
        default: 40
    },
    speechLevel: {
        type: "select",
        title: "話し方",
        options: [
            { value: "banmal", label: "반말（タメ口）" },
            { value: "jondaetmal", label: "존댓말（です・ます調、砕けた感じ）" }
        ]
    },
    slangLevel: {
        type: "select",
        title: "スラング度",
        options: [
            { value: "low", label: "低" },
            { value: "medium", label: "中" },
            { value: "high", label: "高（ネットコミュニティ風）" }
        ],
        default: "medium"
    },
    contextMessages: {
        type: "number",
        title: "文脈メッセージ数",
        description: "翻訳時に文脈として渡す直近メッセージ数（0で無効）",
        default: 5
    },
    customInstructions: {
        type: "text",
        title: "追加指示",
        description: "やっているゲーム名、友達の呼び名など",
        multiline: true,
        default: ""
    },
    nameGlossary: {
        type: "text",
        title: "名前の辞書",
        description: "1 行に 日本語=韓国語（例: ウォニ=워니）。翻訳で必ずこの表記を使います",
        multiline: true,
        default: ""
    },
    bypassPrefix: {
        type: "text",
        title: "翻訳しないプレフィックス",
        description: "このプレフィックスで始まるメッセージは翻訳せずそのまま送信します（プレフィックスは除去）",
        default: "!!"
    },
    showOriginalOnOwn: {
        type: "switch",
        title: "自分の翻訳メッセージの下に元の日本語を表示",
        description: "自分にだけ見えます",
        default: true,
        onChange: () => refreshAll()
    },
    defaultRelation: {
        type: "select",
        title: "相手との関係の既定値",
        description: "チャンネルごとに KO ボタンのメニューで変更できます",
        options: [
            { value: "friend", label: "友達" },
            { value: "partner", label: "恋人" }
        ]
    },
    logConversations: {
        type: "switch",
        title: "会話ログを記録",
        description: "受信した韓国語と日本語訳を、翻訳改善のためにこの PC に記録する（外部には送信しません）",
        default: false,
        onChange: () => refreshAll()
    },
    viewLog: {
        type: "button",
        title: "会話ログを見る",
        onPress: () => void showLog()
    }
});

// ---------- per-channel state (enabledChannels / autoChannels / relations / genders) ----------

interface ChannelState {
    enabled: string[];
    auto: string[];
    relations: Record<string, Relation>;
    genders: Record<string, "female" | "male">;
}

const STATE_KEY = "state";
const channelState: ChannelState = (() => {
    const s = read<Partial<ChannelState>>(STATE_KEY) ?? {};
    return {
        enabled: Array.isArray(s.enabled) ? s.enabled : [],
        auto: Array.isArray(s.auto) ? s.auto : [],
        relations: s.relations && typeof s.relations === "object" ? s.relations : {},
        genders: s.genders && typeof s.genders === "object" ? s.genders : {}
    };
})();

function saveState() {
    save(STATE_KEY, () => channelState);
    flush(); // toggles are rare and should survive a crash
}

const isChannelEnabled = (id: string) => channelState.enabled.includes(id);
const isAutoOn = (id: string) => channelState.auto.includes(id);

function toggleList(list: string[], id: string) {
    const i = list.indexOf(id);
    if (i === -1) list.push(id);
    else list.splice(i, 1);
}

function toggleChannel(id: string) {
    toggleList(channelState.enabled, id);
    saveState();
}

function toggleAuto(id: string) {
    toggleList(channelState.auto, id);
    saveState();
    trAcc?.update?.();
}

const RELATION_LABELS: Record<Relation, string> = { friend: "友達", partner: "恋人" };
const GENDER_LABELS: Record<Gender, string> = { female: "女性", male: "男性", unknown: "指定なし" };

function getRelation(id: string): Relation {
    return channelState.relations[id] ?? (settings.defaultRelation as Relation);
}

function setRelation(id: string, relation: Relation) {
    channelState.relations[id] = relation;
    saveState();
}

function getGender(id: string): Gender {
    return channelState.genders[id] ?? "unknown";
}

function setGender(id: string, gender: Gender) {
    if (gender === "unknown") delete channelState.genders[id];
    else channelState.genders[id] = gender;
    saveState();
}

// ---------- translation requests ----------

type Result = TranslateResult;

function getGlossary(): GlossaryEntry[] {
    return parseGlossary(settings.nameGlossary);
}

async function callTranslate(system: string, user: string, model: string, quality: "fast" | "accurate", deadline?: number): Promise<Result> {
    try {
        return await translate({
            apiKey: settings.apiKey,
            model,
            system,
            user,
            quality,
            budgetMs: deadline === undefined ? undefined : Math.max(0, deadline - Date.now())
        });
    } catch (e) {
        return { ok: false, error: `翻訳呼び出しに失敗: ${e instanceof Error ? e.message : String(e)}` };
    }
}

/** Like callTranslate, but a long `text` is split and translated in parallel chunks (each with the same system prompt and context). */
function callTranslateText(system: string, text: string, context: ContextLine[], model: string, quality: "fast" | "accurate", deadline?: number): Promise<Result> {
    return translateInChunks(text, chunk => callTranslate(system, buildUserMessage(chunk, context), model, quality, deadline));
}

async function buildJaToKoRequest(text: string, channelId: string) {
    const glossary = getGlossary();
    const system = buildJaToKoSystem({
        speechLevel: settings.speechLevel as SpeechLevel,
        slangLevel: settings.slangLevel as SlangLevel,
        relation: getRelation(channelId),
        gender: getGender(channelId),
        customInstructions: settings.customInstructions,
        glossary
    });
    const context = (await getContext(channelId, settings.contextMessages))
        .map(c => ({ ...c, text: applyGlossaryJa(c.text, glossary) }));
    const source = applyGlossaryJa(text, glossary);
    const model: string = settings.sendModel ?? "claude-sonnet-5-5";
    return { system, source, context, model, original: text, glossary };
}

async function translateJaToKo(req: Awaited<ReturnType<typeof buildJaToKoRequest>>, deadline: number): Promise<Result> {
    const res = await callTranslateText(req.system, req.source, req.context, req.model, "fast", deadline);
    if (!res.ok || !req.glossary.length) return res;
    const fixed = fixGlossaryKo(req.original, res.text, req.glossary);
    if (!fixed.missing.length) return { ...res, text: fixed.text };
    // one retry with an explicit requirement; never block sending
    if (deadline - Date.now() < 5000) return { ...res, text: fixed.text };
    const system = `${req.system}\n\nThe translation must contain: ${fixed.missing.join(", ")}`;
    const retry = await callTranslateText(system, req.source, req.context, req.model, "fast", deadline);
    if (!retry.ok) return { ...res, text: fixed.text };
    return { ...retry, text: fixGlossaryKo(req.original, retry.text, req.glossary).text };
}

async function translateKoToJa(message: CachedMessage, model: string, context: ContextLine[]): Promise<Result> {
    const glossary = getGlossary();
    const system = buildKoToJaSystem({
        relation: getRelation(message.channel_id),
        gender: getGender(message.channel_id),
        customInstructions: settings.customInstructions,
        glossary
    });
    const res = await callTranslateText(system, message.content, context, model, "accurate");
    if (!res.ok || !glossary.length) return res;
    return { ...res, text: fixGlossaryJa(message.content, res.text, glossary) };
}

function explainKo(message: CachedMessage, model: string, context: ContextLine[]): Promise<Result> {
    const system = buildExplainSystem({
        relation: getRelation(message.channel_id),
        gender: getGender(message.channel_id),
        customInstructions: settings.customInstructions,
        glossary: getGlossary()
    });
    return callTranslate(system, buildUserMessage(message.content, context), model, "accurate");
}

// ---------- local conversation log (opt-in, stored in phoenix.storage as log:YYYY-MM) ----------

const MAX_LOG_LINES = 3000;
const LOG_PREFIX = "log:";
const logs = new Map<string, string[]>(); // month key -> lines, oldest first

function loadLogs() {
    try {
        for (const key of phoenix.storage.keys().filter(k => k.startsWith(LOG_PREFIX)).sort()) {
            const lines = read<string[]>(key);
            if (Array.isArray(lines)) logs.set(key, lines.filter(l => typeof l === "string"));
        }
    } catch { }
}

function writeLog(line: string) {
    const key = LOG_PREFIX + logFileName(undefined).replace(/\.jsonl$/, "");
    let lines = logs.get(key);
    if (!lines) logs.set(key, lines = []);
    lines.push(line.replace(/[\r\n]+/g, " "));
    save(key, () => logs.get(key) ?? []);

    let total = 0;
    for (const l of logs.values()) total += l.length;
    for (const k of [...logs.keys()].sort()) {
        if (total <= MAX_LOG_LINES) break;
        const arr = logs.get(k)!;
        const drop = Math.min(arr.length, total - MAX_LOG_LINES);
        arr.splice(0, drop);
        total -= drop;
        if (arr.length === 0 && k !== key) {
            logs.delete(k);
            remove(k);
        } else {
            save(k, () => logs.get(k) ?? []);
        }
    }
}

function allLogLines() {
    return [...logs.keys()].sort().flatMap(k => logs.get(k)!);
}

const isLogOn = () => shouldLog(settings.logConversations);

type Kind = "tr" | "ex";
type LogTrigger = "manual" | "auto" | "retranslate" | "popover";

function authorName(m: CachedMessage) {
    return m.author?.global_name || m.author?.username;
}

function logResult(kind: Kind, trigger: LogTrigger, message: CachedMessage, content: string, context: ContextLine[], model: string, relation: Relation, gender: Gender, result: Result) {
    if (!isLogOn()) return;
    try {
        writeLog(buildResultLine({
            kind,
            trigger,
            channelId: message.channel_id,
            messageId: message.id,
            messageTimestamp: message.timestamp ? new Date(message.timestamp).toISOString() : undefined,
            sender: authorName(message),
            original: content,
            context,
            relation,
            gender,
            model,
            buildVersion: `phoenix-${__VERSION__}`,
            result
        }));
    } catch { }
}

/** Fire-and-forget record of an outgoing JA -> KO translation; never affects sending. */
function logSend(channelId: string, original: string, output: string, context: ContextLine[], model: string) {
    if (!isLogOn()) return;
    try {
        writeLog(buildResultLine({
            kind: "send",
            trigger: "auto",
            channelId,
            messageId: "",
            original,
            context,
            relation: getRelation(channelId),
            gender: getGender(channelId),
            model,
            buildVersion: `phoenix-${__VERSION__}`,
            result: { ok: true, text: output }
        }));
    } catch { }
}

const reportedBad = new Set<string>();

function reportBadTranslation(message: CachedMessage, entry: CacheEntry) {
    if (!isLogOn()) return;
    const key = feedbackKey(message.id, entry.text, entry.model);
    if (reportedBad.has(key)) return;
    reportedBad.add(key);
    try {
        writeLog(buildFeedbackLine({
            channelId: message.channel_id,
            messageId: message.id,
            messageTimestamp: message.timestamp ? new Date(message.timestamp).toISOString() : undefined,
            text: entry.text,
            model: entry.model
        }));
    } catch { }
    phoenix.ui.toast("変な訳として記録しました");
}

const SHOWN_LOG_LINES = 100;

async function showLog() {
    const lines = allLogLines();
    if (!lines.length) {
        phoenix.ui.toast(isLogOn() ? "ログはまだありません" : "会話ログは OFF です（設定で有効にできます）");
        return;
    }
    const shown = lines.slice(-SHOWN_LOG_LINES).join("\n");
    const picked = await phoenix.ui.showSheet({
        title: `JaKoChat 会話ログ（新しい ${Math.min(lines.length, SHOWN_LOG_LINES)} / 全 ${lines.length} 件）`,
        text: shown,
        monospace: true,
        options: ["表示中のログをコピー", `全 ${lines.length} 件をコピー`, "閉じる"]
    });
    if (picked === 0) {
        phoenix.ui.copy(shown);
        phoenix.ui.toast("コピーしました");
    } else if (picked === 1) {
        phoenix.ui.copy(lines.join("\n"));
        phoenix.ui.toast("コピーしました");
    }
}

// ---------- original (ja) store for own translated messages ----------

const ORIGINALS_KEY = "originals";
const ORIGINALS_MAX = 1000;
/** `${channelId}:${normalize(translated)}` -> original Japanese. Insertion-ordered. */
const originals = new Map<string, string>(((): [string, string][] => {
    const saved = read<[string, string][]>(ORIGINALS_KEY);
    return Array.isArray(saved) ? saved.filter(e => Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "string") : [];
})());

function normalize(s: string) {
    return (s ?? "").split("\r\n").join("\n").split("\r").join("\n").trim();
}

function originalKey(channelId: string, content: string) {
    return `${channelId}:${normalize(content)}`;
}

function saveOriginal(channelId: string, translated: string, original: string) {
    const key = originalKey(channelId, translated);
    originals.delete(key);
    originals.set(key, original);
    while (originals.size > ORIGINALS_MAX) {
        const oldest = originals.keys().next().value;
        if (oldest === undefined) break;
        originals.delete(oldest);
    }
    save(ORIGINALS_KEY, () => [...originals.entries()]);
}

// ---------- receive: caches, view state, requests ----------

type ViewState = { status: "loading"; } | { status: "error"; error: string; };

interface CacheEntry {
    hash: string;
    text: string;
    model: string;
    relation?: Relation;
    gender?: Gender;
}

function createCache(key: string, max: number) {
    const map = new Map<string, CacheEntry>();
    const saved = read<[string, CacheEntry][]>(key);
    if (Array.isArray(saved)) {
        for (const e of saved) {
            if (!Array.isArray(e) || typeof e[0] !== "string" || typeof e[1]?.text !== "string") continue;
            if (looksContaminated(e[1].text)) continue;
            map.set(e[0], e[1]);
        }
    }
    const trim = () => {
        while (map.size > max) map.delete(map.keys().next().value!);
    };
    trim();
    return {
        get(message: CachedMessage) {
            const entry = map.get(message.id);
            if (!entry || entry.hash !== hashText(message.content ?? "")) return undefined;
            if (entry.model === "claude-haiku-5-5") return undefined;
            if (looksContaminated(entry.text)) return undefined;
            if ((entry.relation ?? "friend") !== getRelation(message.channel_id)) return undefined;
            if ((entry.gender ?? "unknown") !== getGender(message.channel_id)) return undefined;
            return entry;
        },
        save(messageId: string, entry: CacheEntry) {
            map.delete(messageId);
            map.set(messageId, entry);
            trim();
            save(key, () => [...map.entries()]);
        }
    };
}

// The Vencord caps are 5000 / 3000; storage here is rewritten whole on each flush, so keep it smaller.
const caches = {
    tr: createCache("cache:tr", 2000),
    ex: createCache("cache:ex", 500)
};
const hidden = new Set<string>();   // translations the user hid (memory only)
const exShown = new Set<string>();  // explanations currently expanded (memory only)
const inflight = new Map<string, Promise<void>>();
const viewStates = new Map<string, ViewState>();

let trAcc: Phoenix.Remover | undefined;
let exAcc: Phoenix.Remover | undefined;

function notify(messageId: string) {
    trAcc?.update?.(messageId);
    exAcc?.update?.(messageId);
}

function refreshAll() {
    trAcc?.update?.();
    exAcc?.update?.();
}

function setView(kind: Kind, messageId: string, state: ViewState | undefined) {
    if (state) viewStates.set(`${kind}:${messageId}`, state);
    else viewStates.delete(`${kind}:${messageId}`);
    notify(messageId);
}

function resolveReceiveModel(content: string): string {
    const chosen = settings.receiveModel as string | undefined;
    if (chosen && chosen !== "auto" && chosen !== "claude-haiku-5-5") return chosen;
    const longMin = Number(settings.longMin);
    return pickReceiveModel(countTextLength(content), Number.isFinite(longMin) ? longMin : 40);
}

function request(kind: Kind, message: CachedMessage, force = false, trigger: LogTrigger = "manual"): Promise<void> {
    const id = message.id;
    if (kind === "tr") hidden.delete(id);
    else exShown.add(id);

    if (!force && caches[kind].get(message)) {
        notify(id);
        return Promise.resolve();
    }

    const key = `${kind}:${id}`;
    const running = inflight.get(key);
    if (running) return running;

    setView(kind, id, { status: "loading" });
    const content = message.content;
    const model = resolveReceiveModel(content);
    const relation = getRelation(message.channel_id);
    const gender = getGender(message.channel_id);
    const p = (async () => {
        const context = await getContext(message.channel_id, settings.contextMessages, message.id);
        const res = await (kind === "tr" ? translateKoToJa : explainKo)(message, model, context);
        logResult(kind, trigger, message, content, context, model, relation, gender, res);
        if (res.ok) {
            caches[kind].save(id, { hash: hashText(content), text: res.text, model, relation, gender });
            setView(kind, id, undefined);
        } else {
            setView(kind, id, { status: "error", error: res.error });
        }
    })().catch(e => {
        setView(kind, id, { status: "error", error: `予期しないエラー: ${e instanceof Error ? e.message : String(e)}` });
    }).finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
}

const AUTO_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const AUTO_MAX_CONCURRENT = 3;
const autoRequested = new Set<string>();
const autoQueue: CachedMessage[] = [];
let autoRunning = 0;
let alive = true;

function pumpAuto() {
    while (alive && autoRunning < AUTO_MAX_CONCURRENT && autoQueue.length) {
        const message = autoQueue.shift()!;
        autoRunning++;
        void request("tr", message, false, "auto").finally(() => {
            autoRunning--;
            pumpAuto();
        });
    }
}

function enqueueAuto(message: CachedMessage) {
    autoRequested.add(message.id);
    // shown as "loading" until the queue gets to it
    viewStates.set(`tr:${message.id}`, { status: "loading" });
    autoQueue.push(message);
    pumpAuto();
}

function toggleExplanation(message: CachedMessage) {
    if (exShown.has(message.id) && caches.ex.get(message)) {
        exShown.delete(message.id);
        notify(message.id);
    } else {
        void request("ex", message);
    }
}

// ---------- message accessories ----------

/** Desktop Phoenix passes only messageId to accessory renders (channelId / currentUserId are null, no message),
 *  so the message comes from the gateway cache or Phoenix's own cache, and the user id from phoenix.discord.me(). */
let meId: string | null = null;
let meSettled = false;
let meReady: Promise<void> = Promise.resolve();

function loadMe() {
    meSettled = false;
    const me = phoenix.discord?.me;
    meReady = (async () => {
        try {
            if (typeof me === "function") {
                const u = await phoenix.discord.me();
                meId = u?.id ?? null;
            }
        } catch { }
        if (!meId) {
            try {
                meId = await meFromStore();
            } catch { }
        }
    })().finally(() => {
        meSettled = true;
        refreshAll();
    });
}

const currentUser = (ctx?: Phoenix.UiContext) => ctx?.currentUserId ?? meId;

function resolveMessage(ctx: Phoenix.MessageContext): CachedMessage | undefined {
    const m = ctx.message ?? peekMessage(ctx.messageId, ctx.channelId);
    if (!m) return undefined;
    return m.channel_id ? m : { ...m, channel_id: ctx.channelId ?? "" };
}

const isOwn = (m: CachedMessage, ctx: Phoenix.UiContext) => {
    const me = currentUser(ctx);
    return !!me && m.author?.id === me;
};

/** Draws synchronously when the message and the user id are known, otherwise loads them first (render may return a Promise). */
function renderWith(ctx: Phoenix.MessageContext, needsMe: boolean, draw: (m: CachedMessage, ctx: Phoenix.MessageContext) => Phoenix.Rendered): Phoenix.Rendered | Promise<Phoenix.Rendered> {
    const m = resolveMessage(ctx);
    if (m && (!needsMe || ctx.currentUserId || meSettled)) return draw(m, ctx);
    return (async () => {
        try {
            if (needsMe && !ctx.currentUserId) await meReady;
            const found = m ?? await messageFromCache(ctx.messageId, ctx.channelId);
            if (!found) return null;
            return draw(found.channel_id ? found : { ...found, channel_id: ctx.channelId ?? "" }, ctx);
        } catch {
            return null;
        }
    })();
}

const renderTranslation = (ctx: Phoenix.MessageContext) => renderWith(ctx, true, drawTranslation);
const renderExplanation = (ctx: Phoenix.MessageContext) => renderWith(ctx, false, drawExplanation);

function drawTranslation(message: CachedMessage, ctx: Phoenix.MessageContext): Phoenix.Rendered {
    noteOpenChannel(message.channel_id || ctx.channelId);

    const own = isOwn(message, ctx);
    const original = own && settings.showOriginalOnOwn && message.content
        ? originals.get(originalKey(message.channel_id, message.content))
        : undefined;
    const originalLine = original ? `（${original}）` : null;

    if (!message.content || !hasHangul(message.content)) return originalLine;
    const id = message.id;
    const state = viewStates.get(`tr:${id}`);
    // own messages: the stored original (if any) stays visible above whatever the on-demand translation shows
    const withOriginal = (text: string) => (originalLine ? `${originalLine}\n${text}` : text);
    if (state?.status === "error") return { text: withOriginal(`翻訳エラー: ${state.error}（メッセージのメニューの「訳す」で再試行できます）`), color: TINT_ERROR };

    const entry = caches.tr.get(message);
    if (entry && !hidden.has(id)) {
        return { text: withOriginal(`${entry.text}\n（日本語訳 · ${modelLabel(entry.model)}）`), markup: true };
    }
    if (state?.status === "loading") return withOriginal("翻訳中…");
    // own message with a stored Japanese original: that is the "translation"; never call the API for it
    if (own && originals.has(originalKey(message.channel_id, message.content))) return originalLine;

    if (isAutoOn(message.channel_id) && !entry && !hidden.has(id) && !autoRequested.has(id)) {
        const age = Date.now() - new Date(message.timestamp).getTime();
        if (!(age > AUTO_MAX_AGE_MS)) {
            enqueueAuto(message);
            return "翻訳中…";
        }
    }
    return null;
}

function drawExplanation(message: CachedMessage): Phoenix.Rendered {
    if (!message.content) return null;
    const id = message.id;
    const state = viewStates.get(`ex:${id}`);
    if (state?.status === "loading") return "解説中…";
    if (state?.status === "error") return { text: `解説エラー: ${state.error}`, color: TINT_ERROR };
    const entry = caches.ex.get(message);
    if (entry && exShown.has(id)) return { text: `${entry.text}\n（解説 · ${modelLabel(entry.model)}）`, markup: true };
    return null;
}

// ---------- composer button / menus ----------

const KO_ICON_SVG =
    "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\">" +
    "<path d=\"M3 6h2.2v12H3zM5.2 12l5-6h2.8l-5.2 6zM7.9 11.6l5.4 6.4h-2.8l-4.2-5z\"/>" +
    "<path fill-rule=\"evenodd\" d=\"M18.5 6.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 1 0 0-11zm0 2.2a3.3 3.3 0 1 1 0 6.6 3.3 3.3 0 1 1 0-6.6z\"/>" +
    "</svg>";

let composer: Phoenix.ButtonRemover | undefined;
let tintedFor: string | null | undefined;

/** The tint is global to the button, not per channel, and Sunbird has no channel-change event.
 *  It is refreshed when the button is pressed, and whenever a message of the open channel is drawn
 *  or a message is sent from it. */
function refreshTint(channelId: string | null | undefined, force = false) {
    if (!channelId || !composer) return;
    if (!force && tintedFor === channelId) return;
    tintedFor = channelId;
    try {
        composer.update({ tint: isChannelEnabled(channelId) ? TINT_ON : null });
    } catch { }
}

/** The most recently viewed channel. The composer button's context has no channelId in DMs on some builds,
 *  and there is no API for the open channel, so this is the best guess. Only fed by things that happen in
 *  the viewed channel (messages drawn, sends, message actions, UI contexts), never by the gateway. */
let lastViewed: { id: string; at: number; } | undefined;
/** Distinct channels seen as open, newest first. */
const RECENT_MAX = 8;
const recentChannels: { id: string; at: number; }[] = [];

function noteOpenChannel(channelId: string | null | undefined) {
    if (!channelId) return;
    lastViewed = { id: channelId, at: Date.now() };
    const i = recentChannels.findIndex(c => c.id === channelId);
    if (i !== -1) recentChannels.splice(i, 1);
    recentChannels.unshift(lastViewed);
    if (recentChannels.length > RECENT_MAX) recentChannels.length = RECENT_MAX;
    if (channelId !== tintedFor) refreshTint(channelId);
}

async function channelLabel(id: string, me?: string | null) {
    let label: string | undefined;
    try {
        label = await channelLabelFromStore(id, me);
    } catch { }
    return label ?? latestOtherAuthorName(id, me) ?? `…${id.slice(-4)}`;
}

function describeChannelState(id: string) {
    const gender = getGender(id);
    return [RELATION_LABELS[getRelation(id)], gender !== "unknown" && GENDER_LABELS[gender], isAutoOn(id) && "自動訳"].filter(Boolean).join("・");
}

function toastState(id: string) {
    phoenix.ui.toast(`韓国語翻訳: ${isChannelEnabled(id) ? "ON" : "OFF"}（${describeChannelState(id)}）`);
}

async function pickChannel(me: string | null): Promise<string | undefined> {
    const recent = recentChannels.map(c => c.id);
    if (!recent.length) return undefined;
    const names = await Promise.all(recent.map(id => channelLabel(id, me)));
    const i = await phoenix.ui.choose({ title: "どの会話の設定を開きますか？", options: names });
    return i >= 0 && i < recent.length ? recent[i] : undefined;
}

async function openMenu(ctx: Phoenix.UiContext) {
    noteOpenChannel(ctx.channelId);
    const me = currentUser(ctx);
    // on desktop the composer context has no channelId: Phoenix's own "selected" channel is the truth,
    // the channel last drawn / typed in / sent to is only the fallback
    let id = ctx.channelId ?? undefined;
    if (!id) {
        try {
            id = (await selectedChannel(true)) ?? undefined;
        } catch { }
        if (id) noteOpenChannel(id);
    }
    id ??= lastViewed?.id;
    if (!id) {
        if (!recentChannels.length) {
            phoenix.ui.toast("チャンネルを開いてから押してください");
            return;
        }
        const picked = await pickChannel(me);
        if (picked) await showMenu(picked, me);
        return;
    }
    await showMenu(id, me);
}

async function showMenu(id: string, me: string | null) {
    if (id === lastViewed?.id) refreshTint(id, true);
    const enabled = isChannelEnabled(id);
    const rows: { label: string; run(): void | Promise<void>; }[] = [
        { label: enabled ? "このチャンネルの翻訳を OFF にする" : "このチャンネルの翻訳を ON にする", run: () => { toggleChannel(id); } },
        { label: isAutoOn(id) ? "受信の自動翻訳を OFF にする" : "受信の自動翻訳を ON にする", run: () => { toggleAuto(id); } },
        {
            label: `相手との関係: ${RELATION_LABELS[getRelation(id)]}（変更）`,
            async run() {
                const keys = Object.keys(RELATION_LABELS) as Relation[];
                const cur = getRelation(id);
                const i = await phoenix.ui.choose({ title: "相手との関係", options: keys.map(k => `${k === cur ? "✓ " : ""}${RELATION_LABELS[k]}`) });
                if (i >= 0) setRelation(id, keys[i]);
            }
        },
        {
            label: `相手の性別: ${GENDER_LABELS[getGender(id)]}（変更）`,
            async run() {
                const keys = Object.keys(GENDER_LABELS) as Gender[];
                const cur = getGender(id);
                const i = await phoenix.ui.choose({ title: "相手の性別", options: keys.map(k => `${k === cur ? "✓ " : ""}${GENDER_LABELS[k]}`) });
                if (i >= 0) setGender(id, keys[i]);
            }
        }
    ];
    if (isLogOn()) rows.push({ label: "ログを見る", run: showLog });

    let other: string | undefined;
    rows.push({ label: "別の会話を選ぶ…", run: async () => { other = await pickChannel(me); } });

    const picked = await phoenix.ui.choose({
        title: `JaKoChat: ${enabled ? "ON" : "OFF"}（${describeChannelState(id)}）— ${await channelLabel(id, me)}`,
        options: rows.map(r => r.label)
    });
    if (picked < 0 || picked >= rows.length) return;
    await rows[picked].run();
    if (other) {
        await showMenu(other, me);
        return;
    }
    if (picked === rows.length - 1) return;
    if (id === lastViewed?.id) refreshTint(id, true);
    toastState(id);
}

interface MenuRow {
    label(id: string): string;
    run(id: string): void;
}

const MENU_ROWS: MenuRow[] = [
    { label: id => `韓国語翻訳: ${isChannelEnabled(id) ? "ON（押すとOFF）" : "OFF（押すとON）"}`, run: toggleChannel },
    { label: id => `受信の自動翻訳: ${isAutoOn(id) ? "ON（押すとOFF）" : "OFF（押すとON）"}`, run: toggleAuto },
    ...(Object.keys(RELATION_LABELS) as Relation[]).map<MenuRow>(r => ({
        label: id => `${getRelation(id) === r ? "✓ " : ""}関係: ${RELATION_LABELS[r]}`,
        run: id => setRelation(id, r)
    })),
    ...(Object.keys(GENDER_LABELS) as Gender[]).map<MenuRow>(g => ({
        label: id => `${getGender(id) === g ? "✓ " : ""}相手の性別: ${GENDER_LABELS[g]}`,
        run: id => setGender(id, g)
    }))
];

// ---------- outgoing: ja -> ko ----------

const MESSAGES_PATH = /^\/channels\/(\d+)\/messages$/;

interface SendBody {
    content?: unknown;
    [key: string]: unknown;
}

/** Exact `${channelId}\0${content}` of follow-up pieces we are posting right now; they must not be translated again. */
const pendingFollowUps = new Set<string>();
const followUpKey = (channelId: string, content: string) => `${channelId}\u0000${content}`;

/** Posts the remaining pieces of a long translation one after another (content only: no reply or other fields). */
async function sendFollowUps(channelId: string, pieces: string[]) {
    let sent = 0;
    try {
        await phoenix.sleep(400); // let the first piece go out first
        for (const piece of pieces) {
            const key = followUpKey(channelId, piece);
            pendingFollowUps.add(key);
            try {
                const res = await phoenix.discord.post(`/channels/${channelId}/messages`, { content: piece });
                if (!res.ok) break;
                sent++;
            } finally {
                pendingFollowUps.delete(key);
            }
        }
    } catch (e) {
        phoenix.log.warn("follow-up send failed", e instanceof Error ? e.message : String(e));
    }
    if (sent < pieces.length) {
        try {
            phoenix.ui.toast(`長文の続き${pieces.length - sent}件（全${pieces.length + 1}件中）を送信できませんでした。`);
        } catch { }
    }
}

async function onSendRequest(req: Phoenix.InterceptedRequest): Promise<Phoenix.RequestHookResult> {
    // Any unexpected exception here would let the Japanese original through, so never throw.
    try {
        const m = MESSAGES_PATH.exec(req.path.split("?")[0]);
        if (!m) return;
        const channelId = m[1];
        // multipart bodies (and anything else that is not JSON) pass through untouched
        const body = req.json<SendBody>();
        if (!body || typeof body !== "object" || typeof body.content !== "string") return;

        // follow-up pieces posted by sendFollowUps: already Korean, send as they are
        if (pendingFollowUps.delete(followUpKey(channelId, body.content))) return;

        noteOpenChannel(channelId);
        if (!isChannelEnabled(channelId)) return;

        const original = body.content;
        if (!original.trim()) return;

        const prefix = settings.bypassPrefix;
        if (prefix && original.startsWith(prefix)) {
            return { body: { ...body, content: original.slice(prefix.length).replace(/^\s+/, "") } };
        }

        if (!shouldTranslateOutgoing(original)) return;

        const deadline = Date.now() + SEND_BUDGET_MS;
        const tr = await buildJaToKoRequest(original, channelId);
        const res = await translateJaToKo(tr, deadline);

        if (!res.ok) {
            phoenix.ui.toast(`韓国語翻訳に失敗: ${res.error}`);
            return false;
        }
        let text = res.text;
        if (!hasLaughter(original)) text = stripAddedLaughter(text);
        text = stripAddedTilde(original, text);
        if (getRelation(channelId) === "partner" || settings.slangLevel !== "high") text = replaceChoseongReplies(text);
        if (!text.trim()) text = res.text;
        logSend(channelId, original, text, tr.context, tr.model);
        // over the Discord limit: the first piece replaces this message, the rest follow as separate messages
        const pieces = splitForSend(text);
        for (const piece of pieces) saveOriginal(channelId, piece, original);
        phoenix.log.info("send translated", { model: tr.model, pieces: pieces.length, ...(res.timing ?? {}) });
        if (pieces.length > 1) void sendFollowUps(channelId, pieces.slice(1));
        return { body: { ...body, content: pieces[0] } };
    } catch (e) {
        try {
            phoenix.ui.toast(`JaKoChat内部エラー: ${e instanceof Error ? e.message : String(e)}`);
        } catch { }
        return false;
    }
}

// ---------- setup ----------

const removers: (() => void)[] = [];

const isKoreanMessage = (m: CachedMessage) => !!m.content && hasHangul(m.content);

/** Shown when the message resolves and is Korean from someone else, and also when it cannot be resolved
 *  synchronously (old messages are not in our caches yet): onPress resolves it and says so if it does not fit. */
function visibleHangul(ctx: Phoenix.MessageContext) {
    const m = resolveMessage(ctx);
    return m ? isKoreanMessage(m) : true;
}

/** Like visibleHangul but needs a known Korean message (for rows that depend on a cached translation). */
function visibleKnownHangul(ctx: Phoenix.MessageContext) {
    const m = resolveMessage(ctx);
    return !!m && isKoreanMessage(m);
}

function withMessage(fn: (m: CachedMessage, ctx: Phoenix.MessageContext) => void) {
    return (ctx: Phoenix.MessageContext) => {
        const m = resolveMessage(ctx);
        noteOpenChannel(ctx.message?.channel_id ?? ctx.channelId);
        if (m) fn(m, ctx);
    };
}

/** Resolves the message asynchronously when needed; for anything but a Korean message from someone else, toasts and stops. */
function withKoreanMessage(fn: (m: CachedMessage, ctx: Phoenix.MessageContext) => void) {
    return async (ctx: Phoenix.MessageContext) => {
        noteOpenChannel(ctx.message?.channel_id ?? ctx.channelId);
        try {
            let m = resolveMessage(ctx);
            if (!m) {
                const found = await messageFromCache(ctx.messageId, ctx.channelId);
                if (found) m = found.channel_id ? found : { ...found, channel_id: ctx.channelId ?? "" };
            }
            if (!m || !isKoreanMessage(m)) {
                phoenix.ui.toast("韓国語のメッセージではありません");
                return;
            }
            noteOpenChannel(m.channel_id);
            fn(m, ctx);
        } catch { }
    };
}

loadLogs();

composer = phoenix.ui.addComposerButton({
    icon: KO_ICON_SVG,
    label: "JaKoChat（韓国語翻訳）",
    onPress: ctx => {
        void openMenu(ctx);
    }
});
removers.push(composer);

trAcc = phoenix.ui.addMessageAccessory({ placement: "content", priority: 0, render: renderTranslation });
exAcc = phoenix.ui.addMessageAccessory({ placement: "content", priority: 1, render: renderExplanation });
removers.push(trAcc, exAcc);

removers.push(phoenix.ui.addMessageAction({
    label: "訳す",
    visible: visibleHangul,
    onPress: withKoreanMessage(m => void request("tr", m, false, "popover"))
}));
removers.push(phoenix.ui.addMessageAction({
    label: "訳し直す",
    visible: ctx => {
        const m = resolveMessage(ctx);
        return visibleKnownHangul(ctx) && !!m && !!caches.tr.get(m);
    },
    onPress: withMessage(m => void request("tr", m, true, "retranslate"))
}));
removers.push(phoenix.ui.addMessageAction({
    label: "訳を隠す",
    visible: ctx => {
        const m = resolveMessage(ctx);
        return !!m && !hidden.has(m.id) && (!!caches.tr.get(m) || viewStates.get(`tr:${m.id}`)?.status === "error");
    },
    onPress: withMessage(m => {
        hidden.add(m.id);
        viewStates.delete(`tr:${m.id}`);
        notify(m.id);
    })
}));
removers.push(phoenix.ui.addMessageAction({
    label: "解説",
    visible: visibleHangul,
    onPress: withKoreanMessage(m => toggleExplanation(m))
}));
// Double-click a Korean message to toggle its explanation. Desktop Phoenix delivers `rowDoubleTap` to JS plugins
// without any permission and ignores the return value (the click only turns into a menu press when the handler
// calls ev.press, which we never do), so Discord's own double-click behaviour stays as it is. Elsewhere,
// returning false for non-Korean messages passes the event back to Phoenix.
const doubleTapRemover = phoenix.ui.onEvent?.("rowDoubleTap", ev => {
    try {
        const ctx = { messageId: ev.messageId ?? "", channelId: ev.channelId ?? null, currentUserId: ev.currentUserId ?? null, message: ev.message, reply: () => "" } as Phoenix.MessageContext;
        const m = ctx.messageId || ctx.message ? resolveMessage(ctx) : undefined;
        if (m) {
            if (!isKoreanMessage(m)) return false;
            noteOpenChannel(m.channel_id);
            toggleExplanation(m);
            return true;
        }
        if (!ctx.messageId) return false;
        void (async () => {
            try {
                const found = await messageFromCache(ctx.messageId, ctx.channelId);
                if (!found || !isKoreanMessage(found)) return;
                const full = found.channel_id ? found : { ...found, channel_id: ctx.channelId ?? "" };
                noteOpenChannel(full.channel_id);
                toggleExplanation(full);
            } catch { }
        })();
        return false;
    } catch {
        return false;
    }
}, { intercept: true });
if (doubleTapRemover) removers.push(doubleTapRemover);

removers.push(phoenix.ui.addMessageAction({
    label: "変な訳として記録",
    visible: ctx => {
        const m = resolveMessage(ctx);
        return isLogOn() && !!m && !!caches.tr.get(m);
    },
    onPress: withMessage(m => {
        const entry = caches.tr.get(m);
        if (entry) reportBadTranslation(m, entry);
    })
}));
removers.push(phoenix.ui.addMessageAction({
    label: "元の日本語を見る",
    visible: ctx => {
        const m = resolveMessage(ctx);
        if (!m) return true;
        return isOwn(m, ctx) && !!m.content && originals.has(originalKey(m.channel_id, m.content));
    },
    onPress: async ctx => {
        noteOpenChannel(ctx.message?.channel_id ?? ctx.channelId);
        try {
            let m = resolveMessage(ctx);
            if (!m) {
                const found = await messageFromCache(ctx.messageId, ctx.channelId);
                if (found) m = found.channel_id ? found : { ...found, channel_id: ctx.channelId ?? "" };
            }
            if (m && !ctx.currentUserId && !meSettled) await meReady;
            const original = m && isOwn(m, ctx) && m.content ? originals.get(originalKey(m.channel_id, m.content)) : undefined;
            phoenix.ui.toast(original ?? "元の日本語は見つかりません");
        } catch { }
    }
}));

const menuRemover = phoenix.ui.addMenuAction?.({
    target: "channel",
    label: "JaKoChat",
    children: MENU_ROWS.map(row => ({
        label: "…",
        onPress: (ctx: Phoenix.MenuContext) => {
            const id = ctx.channelId ?? ctx.id;
            row.run(id);
            refreshTint(id, true);
            toastState(id);
        }
    })),
    relabel: ctx => MENU_ROWS.map(row => row.label(ctx.channelId ?? ctx.id))
});
if (menuRemover) removers.push(menuRemover);

removers.push(phoenix.discord.onRequest({ method: "POST", pathPrefix: "/channels/", pathSuffix: "/messages" }, onSendRequest));

// Typing in the composer is the best "this channel is open" signal on desktop. Passes the request through.
const TYPING_PATH = /^\/channels\/(\d+)\/typing$/;
removers.push(phoenix.discord.onRequest({ method: "POST", pathPrefix: "/channels/", pathSuffix: "/typing" }, req => {
    try {
        const m = TYPING_PATH.exec(req.path.split("?")[0]);
        if (m) noteOpenChannel(m[1]);
    } catch { }
}));

/** Sunbird has no channel-change event, so poll Phoenix's own "selected" channel and keep the composer tint
 *  (and the recent list) in step with it. */
const SELECTED_POLL_MS = 1600; // distinct from the 1500 ms storage flush so tests can drive it
async function watchSelectedChannel() {
    let last: string | null = null;
    while (alive) {
        try {
            await phoenix.sleep(SELECTED_POLL_MS);
            if (!alive) break;
            const id = await selectedChannel(true);
            if (id && id !== last) {
                last = id;
                noteOpenChannel(id);
                refreshTint(id, true);
            }
        } catch { }
    }
}
void watchSelectedChannel();

loadMe();
phoenix.onAccountSwitch?.(userId => {
    meId = userId || null;
    loadMe();
});

// gateway: message cache for prompt context, and edits/deletes that invalidate accessories
const gw = phoenix.gateway;
if (gw?.messageCreate) {
    phoenix.on(gw.messageCreate, m => upsertMessage(m));
}
if (gw?.messageUpdate) {
    phoenix.on(gw.messageUpdate, m => {
        if (!m?.id || !m.channel_id) return;
        upsertMessage(m);
        updateMessageContent(m);
        forgetMessage(m.id);
        notify(m.id);
    });
}
if (gw?.messageDelete) {
    phoenix.on(gw.messageDelete, m => deleteMessage(m.channel_id, m.id));
}

phoenix.onUnload(() => {
    alive = false;
    autoQueue.length = 0;
    for (const r of removers) {
        try { r(); } catch { }
    }
    clearContext();
    clearStoreCache();
    flush();
});
