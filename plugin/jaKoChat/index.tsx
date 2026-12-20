/*
 * JaKoChat - Japanese -> Korean gamer-style outgoing translation, Korean -> Japanese on demand.
 */

import "./styles.css";

import { ChatBarButton, ChatBarButtonFactory } from "@api/ChatButtons";
import * as DataStore from "@api/DataStore";
import { showNotification } from "@api/Notifications";
import { definePluginSettings } from "@api/Settings";
import { classNameFactory } from "@utils/css";
import { insertTextIntoChatInputBox, sendMessage } from "@utils/discord";
import { classes } from "@utils/misc";
import { relaunch } from "@utils/native";
import definePlugin, { IconComponent, OptionType, PluginNative } from "@utils/types";
import { Message } from "@vencord/discord-types";
import { ChannelStore, ContextMenuApi, DraftType, GuildStore, Menu, MessageStore, Parser, showToast, UserStore, useEffect, useState } from "@webpack/common";

import { BUILD_VERSION } from "./buildVersion";
import { buildExplainSystem, buildJaToKoSystem, buildKoToJaSystem, buildUserMessage, ContextLine, Gender, Relation } from "./prompts";
import { applyGlossaryJa, fixGlossaryJa, fixGlossaryKo, GlossaryEntry, parseGlossary, buildFeedbackLine, buildResultLine, countTextLength, feedbackKey, hasLaughter, shouldLog, hashText, looksContaminated, makePrefetchKey, modelLabel, pickReceiveModel, PrefetchKey, prefetchKeyMatches, replaceChoseongReplies, shouldTranslateOutgoing, hasHangul, stripAddedLaughter, stripAddedTilde,throttleReady, splitForSend, translateInChunks } from "./utils";

const Native = VencordNative.pluginHelpers.JaKoChat as PluginNative<typeof import("./native")>;

const cl = classNameFactory("vc-jakochat-");

const MODEL_OPTIONS = [
    { label: "Claude Sonnet 5.5", value: "claude-sonnet-5-5", default: true },
    { label: "Claude Opus 5.5", value: "claude-opus-5-5" },
    { label: "Claude Haiku 5.5", value: "claude-haiku-5-5" }
] as const;

const settings = definePluginSettings({
    backend: {
        type: OptionType.SELECT,
        description: "翻訳バックエンド",
        options: [
            { label: "Anthropic API（APIキー）", value: "api", default: true },
            { label: "Claude Code CLI（ローカル・サブスク枠）", value: "claudeCode" }
        ]
    },
    apiKey: {
        type: OptionType.STRING,
        description: "Anthropic APIキー（バックエンドがAPIのとき使用）",
        default: ""
    },
    sendModel: {
        type: OptionType.SELECT,
        description: "送信（日本語→韓国語）のモデル",
        options: MODEL_OPTIONS
    },
    receiveModel: {
        type: OptionType.SELECT,
        description: "受信（韓国語→日本語）のモデル（自動: 長さが longMin 文字未満なら Sonnet、以上なら Opus）",
        options: [
            { label: "自動（長さで Sonnet / Opus）", value: "auto", default: true },
            { label: "Claude Sonnet 5.5", value: "claude-sonnet-5-5" },
            { label: "Claude Opus 5.5", value: "claude-opus-5-5" }
        ]
    },
    longMin: {
        type: OptionType.NUMBER,
        description: "受信モデル自動選択: URL・メンション・絵文字・コードを除いた文字数がこれ未満（39 以下）なら Sonnet、以上（40 以上）なら Opus",
        default: 40
    },
    speechLevel: {
        type: OptionType.SELECT,
        description: "話し方",
        options: [
            { label: "반말（タメ口）", value: "banmal", default: true },
            { label: "존댓말（です・ます調、砕けた感じ）", value: "jondaetmal" }
        ]
    },
    slangLevel: {
        type: OptionType.SELECT,
        description: "スラング度",
        options: [
            { label: "低", value: "low" },
            { label: "中", value: "medium", default: true },
            { label: "高（ネットコミュニティ風）", value: "high" }
        ]
    },
    contextMessages: {
        type: OptionType.NUMBER,
        description: "翻訳時に文脈として渡す直近メッセージ数（0で無効）",
        default: 5
    },
    customInstructions: {
        type: OptionType.STRING,
        description: "追加指示（やっているゲーム名、友達の呼び名など）",
        default: ""
    },
    nameGlossary: {
        type: OptionType.STRING,
        description: "名前の辞書。1 行に 日本語=韓国語（例: ウォニ=워니）。翻訳で必ずこの表記を使います",
        multiline: true,
        default: ""
    },
    bypassPrefix: {
        type: OptionType.STRING,
        description: "このプレフィックスで始まるメッセージは翻訳せずそのまま送信（プレフィックスは除去）",
        default: "!!"
    },
    showOriginalOnOwn: {
        type: OptionType.BOOLEAN,
        description: "自分が送った翻訳メッセージの下に元の日本語を表示（自分にだけ見える）",
        default: true
    },
    defaultRelation: {
        type: OptionType.SELECT,
        description: "相手との関係の既定値（チャンネルごとにKOボタンの右クリックで変更可）",
        options: [
            { label: "友達", value: "friend", default: true },
            { label: "恋人", value: "partner" }
        ]
    },
    logConversations: {
        type: OptionType.BOOLEAN,
        description: "受信した韓国語と日本語訳を、翻訳改善のためにこのPCに記録する（外部には送信しない）",
        default: false
    },
    enabledChannels: {
        type: OptionType.CUSTOM,
        default: [] as string[],
        hidden: true
    },
    relations: {
        type: OptionType.CUSTOM,
        default: {} as Record<string, Relation>,
        hidden: true
    },
    autoChannels: {
        type: OptionType.CUSTOM,
        default: [] as string[],
        hidden: true
    },
    genders: {
        type: OptionType.CUSTOM,
        default: {} as Record<string, "female" | "male">,
        hidden: true
    }
});

// ---------- helpers ----------

/** Exact `${channelId}\0${content}` of follow-up pieces being sent by us right now; they must not be translated again. */
const pendingFollowUps = new Set<string>();
const followUpKey = (channelId: string, content: string) => `${channelId}\u0000${content}`;

function isChannelEnabled(channelId: string) {
    return (settings.store.enabledChannels as string[]).includes(channelId);
}

function isAutoOn(channelId: string) {
    return (settings.store.autoChannels as string[]).includes(channelId);
}

function toggleAuto(channelId: string) {
    const cur = settings.store.autoChannels as string[];
    settings.store.autoChannels = cur.includes(channelId)
        ? cur.filter(id => id !== channelId)
        : [...cur, channelId];
}

function toggleChannel(channelId: string) {
    const cur = settings.store.enabledChannels as string[];
    settings.store.enabledChannels = cur.includes(channelId)
        ? cur.filter(id => id !== channelId)
        : [...cur, channelId];
}

const RELATION_LABELS: Record<Relation, string> = { friend: "友達", partner: "恋人" };

function getRelation(channelId: string): Relation {
    return (settings.store.relations as Record<string, Relation>)[channelId] ?? (settings.store.defaultRelation as Relation);
}

function setRelation(channelId: string, relation: Relation) {
    settings.store.relations = { ...(settings.store.relations as Record<string, Relation>), [channelId]: relation };
}

const GENDER_LABELS: Record<Gender, string> = { female: "女性", male: "男性", unknown: "指定なし" };

function getGender(channelId: string): Gender {
    return (settings.store.genders as Record<string, Gender>)[channelId] ?? "unknown";
}

function setGender(channelId: string, gender: Gender) {
    const { [channelId]: _, ...rest } = settings.store.genders as Record<string, "female" | "male">;
    settings.store.genders = gender === "unknown" ? rest : { ...rest, [channelId]: gender };
}

function getContext(channelId: string, beforeMessageId?: string): ContextLine[] {
    const n = Math.max(0, Math.floor(Number(settings.store.contextMessages) || 0));
    if (n === 0) return [];
    try {
        const all: Message[] = (MessageStore.getMessages(channelId) as any)?.toArray?.() ?? [];
        let list = all;
        if (beforeMessageId) {
            const idx = all.findIndex(m => m.id === beforeMessageId);
            list = idx === -1 ? all.filter(m => m.id !== beforeMessageId) : all.slice(0, idx);
        }
        return list
            .filter(m => !!m.content?.trim())
            .slice(-n)
            .map(m => ({
                name: (m.author as any)?.globalName || m.author?.username || "?",
                text: m.content.length > 300 ? m.content.slice(0, 300) + "…" : m.content
            }));
    } catch {
        return [];
    }
}

type Timing = { totalMs: number; firstByteMs?: number; inputTokens: number; cacheReadTokens: number; cacheCreationTokens: number; outputTokens: number; };
type Result = { ok: true; text: string; timing?: Timing; } | { ok: false; error: string; };

async function callTranslate(system: string, user: string, model: string, quality: "fast" | "accurate", requestId?: string): Promise<Result> {
    try {
        return await Native.translate({
            backend: settings.store.backend as "api" | "claudeCode",
            apiKey: settings.store.apiKey,
            model,
            system,
            user,
            quality,
            requestId
        });
    } catch (e) {
        return { ok: false, error: `翻訳呼び出しに失敗: ${e instanceof Error ? e.message : String(e)}` };
    }
}

/** Like callTranslate, but a long `text` is split and translated in parallel chunks (each with the same system prompt and context). */
function callTranslateText(system: string, text: string, context: ContextLine[], model: string, quality: "fast" | "accurate", requestId?: string): Promise<Result> {
    return translateInChunks(text, (chunk, i, total) =>
        callTranslate(system, buildUserMessage(chunk, context), model, quality, requestId && total > 1 ? `${requestId}#${i}` : requestId));
}

function getGlossary(): GlossaryEntry[] {
    return parseGlossary(settings.store.nameGlossary);
}

function buildJaToKoRequest(text: string, channelId: string) {
    const glossary = getGlossary();
    const system = buildJaToKoSystem({
        speechLevel: settings.store.speechLevel as any,
        slangLevel: settings.store.slangLevel as any,
        relation: getRelation(channelId),
        gender: getGender(channelId),
        customInstructions: settings.store.customInstructions,
        glossary
    });
    const context = getContext(channelId).map(c => ({ ...c, text: applyGlossaryJa(c.text, glossary) }));
    const source = applyGlossaryJa(text, glossary);
    const user = buildUserMessage(source, context);
    const model: string = settings.store.sendModel ?? "claude-sonnet-5-5";
    return { system, user, source, context, model, key: makePrefetchKey(model, system, user), original: text, glossary };
}

async function translateJaToKo(req: ReturnType<typeof buildJaToKoRequest>, requestId?: string): Promise<Result> {
    const res = await callTranslateText(req.system, req.source, req.context, req.model, "fast", requestId);
    if (!res.ok || !req.glossary.length) return res;
    const fixed = fixGlossaryKo(req.original, res.text, req.glossary);
    if (!fixed.missing.length) return { ...res, text: fixed.text };
    // one retry with an explicit requirement; never block sending
    const system = `${req.system}\n\nThe translation must contain: ${fixed.missing.join(", ")}`;
    const retry = await callTranslateText(system, req.source, req.context, req.model, "fast");
    if (!retry.ok) return { ...res, text: fixed.text };
    return { ...retry, text: fixGlossaryKo(req.original, retry.text, req.glossary).text };
}

// ---------- prefetch while typing ----------

const PREFETCH_DELAY_MS = 700;
const WARMUP_INTERVAL_MS = 20_000;

interface Prefetch {
    key: PrefetchKey;
    requestId: string;
    promise: Promise<Result>;
    settled: boolean;
    cancelled: boolean;
}

const prefetches = new Map<string, Prefetch>();
const prefetchTimers = new Map<string, ReturnType<typeof setTimeout>>();
let lastWarmup: number | undefined;
let requestSeq = 0;

function canPrefetch() {
    return settings.store.backend === "api" && !!settings.store.apiKey?.trim();
}

function discardPrefetch(pf: Prefetch) {
    pf.cancelled = true;
    Native.cancel(pf.requestId).catch(() => { });
}

function clearPrefetch(channelId: string) {
    clearTimeout(prefetchTimers.get(channelId));
    prefetchTimers.delete(channelId);
    const pf = prefetches.get(channelId);
    if (pf) {
        prefetches.delete(channelId);
        discardPrefetch(pf);
    }
}

function clearAllPrefetches() {
    for (const id of new Set([...prefetchTimers.keys(), ...prefetches.keys()])) clearPrefetch(id);
}

function isPrefetchable(channelId: string, draft: string) {
    if (!draft.trim() || !isChannelEnabled(channelId) || !canPrefetch()) return false;
    const prefix = settings.store.bypassPrefix;
    if (prefix && draft.startsWith(prefix)) return false;
    return shouldTranslateOutgoing(draft);
}

function startPrefetch(channelId: string, draft: string) {
    prefetchTimers.delete(channelId);
    if (!isPrefetchable(channelId, draft)) return;

    const req = buildJaToKoRequest(draft, channelId);
    const current = prefetches.get(channelId);
    if (current && !current.cancelled && prefetchKeyMatches(current.key, req.key)) return;
    clearPrefetch(channelId);

    const requestId = `pf-${Date.now()}-${requestSeq++}`;
    const pf: Prefetch = { key: req.key, requestId, settled: false, cancelled: false, promise: undefined as any };
    pf.promise = translateJaToKo(req, requestId).then(res => {
        pf.settled = true;
        if (res.ok && !pf.cancelled && res.timing) console.log("[JaKoChat] prefetch", res.timing);
        return res;
    });
    prefetches.set(channelId, pf);
}

function onDraftChange(e: { channelId?: string; draft?: string; draftType?: number; }) {
    const { channelId, draft } = e;
    if (!channelId || e.draftType !== DraftType.ChannelMessage) return;
    if (typeof draft !== "string") return;
    const trimmed = draft.trim();
    if (!isPrefetchable(channelId, trimmed)) {
        clearTimeout(prefetchTimers.get(channelId));
        prefetchTimers.delete(channelId);
        if (trimmed) clearPrefetch(channelId);
        return;
    }

    if (throttleReady(Date.now(), lastWarmup, WARMUP_INTERVAL_MS)) {
        lastWarmup = Date.now();
        Native.warmup(settings.store.apiKey).catch(() => { });
    }

    clearTimeout(prefetchTimers.get(channelId));
    prefetchTimers.set(channelId, setTimeout(() => startPrefetch(channelId, trimmed),PREFETCH_DELAY_MS));
}

async function translateKoToJa(message: Message, model: string, context: ContextLine[]): Promise<Result> {
    const glossary = getGlossary();
    const system = buildKoToJaSystem({ relation: getRelation(message.channel_id), gender: getGender(message.channel_id), customInstructions: settings.store.customInstructions, glossary });
    const res = await callTranslateText(system, message.content, context, model, "accurate");
    if (!res.ok || !glossary.length) return res;
    return { ...res, text: fixGlossaryJa(message.content, res.text, glossary) };
}

function explainKo(message: Message, model: string, context: ContextLine[]) {
    const system = buildExplainSystem({ relation: getRelation(message.channel_id), gender: getGender(message.channel_id), customInstructions: settings.store.customInstructions, glossary: getGlossary() });
    return callTranslate(
        system,
        buildUserMessage(message.content, context),
        model,
        "accurate"
    );
}

// ---------- local conversation log (opt-in) ----------

function isLogOn() {
    return shouldLog(settings.store.logConversations);
}

function describeChannel(channelId: string): string | undefined {
    try {
        const ch: any = ChannelStore.getChannel(channelId);
        if (!ch) return undefined;
        if (ch.guild_id) {
            const guild = (GuildStore as any).getGuild?.(ch.guild_id)?.name;
            return [guild, ch.name && `#${ch.name}`].filter(Boolean).join(" ") || undefined;
        }
        if (ch.name) return ch.name;
        const names = ((ch.recipients as string[] | undefined) ?? [])
            .map(id => UserStore.getUser(id))
            .filter(Boolean)
            .map((u: any) => u.globalName || u.username);
        return names.join(", ") || undefined;
    } catch {
        return undefined;
    }
}

function writeLog(line: string) {
    Native.appendLog(line).catch(() => { });
}

function logResult(kind: Kind, trigger: LogTrigger, message: Message, content: string, context: ContextLine[], model: string, relation: Relation, gender: Gender, result: Result) {
    if (!isLogOn()) return;
    try {
        writeLog(buildResultLine({
            kind,
            trigger,
            channelId: message.channel_id,
            channelName: describeChannel(message.channel_id),
            messageId: message.id,
            messageTimestamp: message.timestamp ? new Date(message.timestamp as any).toISOString() : undefined,
            sender: (message.author as any)?.globalName || message.author?.username,
            original: content,
            context,
            relation,
            gender,
            model,
            buildVersion: BUILD_VERSION,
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
            channelName: describeChannel(channelId),
            messageId: "",
            sender: undefined,
            original,
            context,
            relation: getRelation(channelId),
            gender: getGender(channelId),
            model,
            buildVersion: BUILD_VERSION,
            result: { ok: true, text: output }
        }));
    } catch { }
}

const reportedBad = new Set<string>();

function reportBadTranslation(message: Message, entry: CacheEntry) {
    if (!isLogOn()) return;
    const key = feedbackKey(message.id, entry.text, entry.model);
    if (reportedBad.has(key)) return;
    reportedBad.add(key);
    try {
        writeLog(buildFeedbackLine({
            channelId: message.channel_id,
            channelName: describeChannel(message.channel_id),
            messageId: message.id,
            messageTimestamp: message.timestamp ? new Date(message.timestamp as any).toISOString() : undefined,
            text: entry.text,
            model: entry.model
        }));
    } catch { }
    showToast({ text: "変な訳として記録しました", variant: "default" });
    notify(message.id);
}

/** The failed cancel keeps the draft in the box (shouldClear:false); only re-insert if it is actually gone. */
function restoreDraft(original: string) {
    setTimeout(() => {
        try {
            const box = document.querySelector<HTMLElement>('[role="textbox"][data-slate-editor="true"]');
            const probe = original.slice(0, 4);
            if (!box || !(box.textContent ?? "").includes(probe))
                insertTextIntoChatInputBox(original);
        } catch {
            insertTextIntoChatInputBox(original);
        }
    }, 150);
}

/** Sends the remaining pieces of a long translation one after another (only content, no reply or other fields). */
async function sendFollowUps(channelId: string, pieces: string[]) {
    let sent = 0;
    try {
        await new Promise(r => setTimeout(r, 400)); // let the first piece go out first
        for (const piece of pieces) {
            const key = followUpKey(channelId, piece);
            pendingFollowUps.add(key);
            try {
                const res: any = await sendMessage(channelId, { content: piece });
                if (res && res.ok === false) break;
                sent++;
            } finally {
                pendingFollowUps.delete(key);
            }
        }
    } catch (e) {
        console.error("[JaKoChat] follow-up send failed", e);
    }
    if (sent < pieces.length)
        showToast({ text: `長文の続き${pieces.length - sent}件（全${pieces.length + 1}件中）を送信できませんでした。`, variant: "critical" });
}

// ---------- original (ja) store for own translated messages ----------

const ORIGINALS_DS_KEY = "JaKoChat_originals";
const ORIGINALS_MAX = 3000;
/** key: `${channelId}:${normalize(translated)}` -> original Japanese. Insertion-ordered. */
const originals = new Map<string, string>();

function normalize(s: string) {
    return (s ?? "").split(String.fromCharCode(13, 10)).join("\n").split("\r").join("\n").trim();
}

function originalKey(channelId: string, content: string) {
    return `${channelId}:${normalize(content)}`;
}

function persistOriginals() {
    DataStore.set(ORIGINALS_DS_KEY, [...originals.entries()]).catch(() => { });
}

/** `translated` may be several pieces of one long message; each maps to the same original. */
function saveOriginal(channelId: string, translated: string | string[], original: string) {
    for (const piece of Array.isArray(translated) ? translated : [translated]) {
        const key = originalKey(channelId, piece);
        originals.delete(key);
        originals.set(key, original);
    }
    while (originals.size > ORIGINALS_MAX) {
        const oldest = originals.keys().next().value;
        if (oldest === undefined) break;
        originals.delete(oldest);
    }
    persistOriginals();
}

async function loadOriginals() {
    try {
        const saved = await DataStore.get<[string, string][]>(ORIGINALS_DS_KEY);
        if (!Array.isArray(saved)) return;
        // keep anything saved during this session after the loaded (older) entries
        const current = [...originals.entries()];
        originals.clear();
        for (const [k, v] of saved) originals.set(k, v);
        for (const [k, v] of current) {
            originals.delete(k);
            originals.set(k, v);
        }
        while (originals.size > ORIGINALS_MAX) originals.delete(originals.keys().next().value!);
    } catch { }
}

function OriginalAccessory({ message }: { message: Message; }) {
    if (!settings.store.showOriginalOnOwn) return null;
    if (!message.content || (message as any).vencordEmbeddedBy) return null;
    if (message.author?.id !== UserStore.getCurrentUser()?.id) return null;
    const original = originals.get(originalKey(message.channel_id, message.content));
    if (!original) return null;
    return <span className={cl("original")}>（{original}）</span>;
}

// ---------- icons ----------

const KoIcon: IconComponent = ({ height = 20, width = 20, className }) => (
    <svg viewBox="0 0 24 24" height={height} width={width} className={className}>
        <text x="12" y="16.5" textAnchor="middle" fontSize="12" fontWeight="800" fontFamily="sans-serif" fill="currentColor">KO</text>
        <rect x="2.5" y="4.5" width="19" height="15" rx="3.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
    </svg>
);

const TranslateIcon: IconComponent = ({ height = 20, width = 20, className }) => (
    <svg viewBox="0 96 960 960" height={height} width={width} className={className}>
        <path fill="currentColor" d="m475 976 181-480h82l186 480h-87l-41-126H604l-47 126h-82Zm151-196h142l-70-194h-2l-70 194Zm-466 76-55-55 204-204q-38-44-67.5-88.5T190 416h87q17 33 37.5 62.5T361 539q45-47 75-97.5T487 336H40v-80h280v-80h80v80h280v80H567q-22 69-58.5 135.5T419 598l98 99-30 81-127-122-200 200Z" />
    </svg>
);

// ---------- chat bar ----------

const JaKoChatBarButton: ChatBarButtonFactory = ({ channel, isMainChat }) => {
    settings.use(["enabledChannels", "relations", "defaultRelation", "genders", "autoChannels", "logConversations"]);
    if (!isMainChat) return null;

    const enabled = isChannelEnabled(channel.id);
    const relation = getRelation(channel.id);
    const gender = getGender(channel.id);
    const auto = isAutoOn(channel.id);
    const detail = [RELATION_LABELS[relation], gender !== "unknown" && GENDER_LABELS[gender], auto && "自動訳"].filter(Boolean).join("・");

    return (
        <ChatBarButton
            tooltip={`韓国語翻訳: ${enabled ? "ON" : "OFF"}（${detail}）`}
            onClick={() => toggleChannel(channel.id)}
            onContextMenu={e => ContextMenuApi.openContextMenu(e, () => (
                <Menu.Menu navId="vc-jakochat-relation" onClose={ContextMenuApi.closeContextMenu} aria-label="相手との関係">
                    <Menu.MenuGroup>
                        <Menu.MenuCheckboxItem
                            id="jakochat-auto"
                            label="受信メッセージを自動で日本語訳"
                            checked={auto}
                            action={() => toggleAuto(channel.id)}
                        />
                    </Menu.MenuGroup>
                    <Menu.MenuGroup label="相手との関係">
                        {(Object.keys(RELATION_LABELS) as Relation[]).map(r => (
                            <Menu.MenuRadioItem
                                key={r}
                                group="vc-jakochat-relation"
                                id={`vc-jakochat-relation-${r}`}
                                label={RELATION_LABELS[r]}
                                checked={r === relation}
                                action={() => setRelation(channel.id, r)}
                            />
                        ))}
                    </Menu.MenuGroup>
                    <Menu.MenuGroup label="相手の性別">
                        {(Object.keys(GENDER_LABELS) as Gender[]).map(g => (
                            <Menu.MenuRadioItem
                                key={g}
                                group="vc-jakochat-gender"
                                id={`vc-jakochat-gender-${g}`}
                                label={GENDER_LABELS[g]}
                                checked={g === gender}
                                action={() => setGender(channel.id, g)}
                            />
                        ))}
                    </Menu.MenuGroup>
                    {shouldLog(settings.store.logConversations) && (
                        <Menu.MenuGroup>
                            <Menu.MenuItem
                                id="jakochat-open-log-folder"
                                label="会話ログのフォルダを開く"
                                action={() => { Native.openLogFolder().catch(() => { }); }}
                            />
                        </Menu.MenuGroup>
                    )}
                </Menu.Menu>
            ))}
        >
            <KoIcon className={classes(cl("chat-button"), enabled ? cl("on") : cl("off"))} />
        </ChatBarButton>
    );
};

// ---------- receive: popover + accessory ----------

type ViewState =
    | { status: "loading"; }
    | { status: "error"; error: string; };

interface CacheEntry {
    hash: string;
    text: string;
    model: string;
    relation?: Relation;
    gender?: Gender;
}

type Kind = "tr" | "ex";
type LogTrigger = "manual" | "auto" | "retranslate" | "popover";

function createCache(dsKey: string, max: number) {
    // messageId -> entry. Insertion-ordered; oldest are evicted first.
    const map = new Map<string, CacheEntry>();
    const trim = () => {
        while (map.size > max) map.delete(map.keys().next().value!);
    };
    return {
        get(message: Message) {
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
            DataStore.set(dsKey, [...map.entries()]).catch(() => { });
        },
        async load() {
            try {
                const saved = await DataStore.get<[string, CacheEntry][]>(dsKey);
                if (!Array.isArray(saved)) return;
                const current = [...map.entries()];
                map.clear();
                for (const [k, v] of saved) {
                    if (typeof v?.text === "string" && looksContaminated(v.text)) continue;
                    map.set(k, v);
                }
                for (const [k, v] of current) {
                    map.delete(k);
                    map.set(k, v);
                }
                trim();
            } catch { }
        }
    };
}

const caches = {
    tr: createCache("JaKoChat_translations", 5000),
    ex: createCache("JaKoChat_explanations", 3000)
};
// translations the user closed (memory only)
const hidden = new Set<string>();
// explanations currently expanded (memory only)
const exShown = new Set<string>();
const inflight = new Map<string, Promise<void>>();
const viewStates = new Map<string, ViewState>();
const listeners = new Map<string, Set<() => void>>();

function notify(messageId: string) {
    listeners.get(messageId)?.forEach(fn => fn());
}

function setView(kind: Kind, messageId: string, state: ViewState | undefined) {
    if (state) viewStates.set(`${kind}:${messageId}`, state);
    else viewStates.delete(`${kind}:${messageId}`);
    notify(messageId);
}

let cachesLoaded = false;

async function loadCaches() {
    await Promise.all([caches.tr.load(), caches.ex.load()]);
    cachesLoaded = true;
    listeners.forEach(set => set.forEach(fn => fn()));
}

function resolveReceiveModel(content: string): string {
    const chosen = settings.store.receiveModel as string | undefined;
    if (chosen && chosen !== "auto" && chosen !== "claude-haiku-5-5") return chosen;
    const longMin = Number(settings.store.longMin);
    return pickReceiveModel(countTextLength(content), Number.isFinite(longMin) ? longMin : 40);
}

function request(kind: Kind, message: Message, force = false, trigger: LogTrigger = "manual"): Promise<void> {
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
        const context = getContext(message.channel_id, message.id);
        const res = await (kind === "tr" ? translateKoToJa : explainKo)(message, model, context);
        logResult(kind, trigger, message, content, context, model, relation, gender, res);
        if (res.ok) {
            caches[kind].save(id, { hash: hashText(content), text: res.text, model, relation, gender });
            setView(kind, id, undefined);
        } else {
            setView(kind, id, { status: "error", error: res.error });
        }
    })().finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
}

const AUTO_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const AUTO_MAX_CONCURRENT = 3;
const autoRequested = new Set<string>();
const autoQueue: Message[] = [];
let autoRunning = 0;

function pumpAuto() {
    while (autoRunning < AUTO_MAX_CONCURRENT && autoQueue.length) {
        const message = autoQueue.shift()!;
        autoRunning++;
        void request("tr", message, false, "auto").finally(() => {
            autoRunning--;
            pumpAuto();
        });
    }
}

function enqueueAuto(message: Message) {
    autoRequested.add(message.id);
    autoQueue.push(message);    pumpAuto();
}

function toggleExplanation(message: Message) {
    if (exShown.has(message.id) && caches.ex.get(message)) {
        exShown.delete(message.id);
        notify(message.id);
    } else {
        void request("ex", message);
    }
}

function JaKoAccessory({ message }: { message: Message; }) {
    const [, force] = useState(0);

    useEffect(() => {
        if ((message as any).vencordEmbeddedBy) return;
        const fn = () => force(n => n + 1);
        let set = listeners.get(message.id);
        if (!set) listeners.set(message.id, set = new Set());
        set.add(fn);
        return () => {
            set!.delete(fn);
            if (!set!.size) listeners.delete(message.id);
        };
    }, [message.id]);

    settings.use(["autoChannels", "relations", "genders", "defaultRelation", "logConversations"]);
    const autoOn = isAutoOn(message.channel_id) && cachesLoaded;

    useEffect(() => {
        if (!autoOn || (message as any).vencordEmbeddedBy) return;
        const id = message.id;
        if (message.author?.id === UserStore.getCurrentUser()?.id) return;
        if (!message.content || !hasHangul(message.content)) return;
        if (Date.now() - new Date(message.timestamp as any).getTime() > AUTO_MAX_AGE_MS) return;
        if (autoRequested.has(id) || hidden.has(id) || viewStates.has(`tr:${id}`) || caches.tr.get(message)) return;
        enqueueAuto(message);
    }, [message.id, message.content, autoOn]);

    if ((message as any).vencordEmbeddedBy) return null;

    const id = message.id;
    const trState = viewStates.get(`tr:${id}`);
    const exState = viewStates.get(`ex:${id}`);
    const trEntry = caches.tr.get(message);
    const exEntry = caches.ex.get(message);
    const isOwn = message.author?.id === UserStore.getCurrentUser()?.id;
    const eligible = !isOwn && !!message.content && hasHangul(message.content);

    const btn = (label: string, onClick: () => void, disabled = false) =>
        <button className={cl("dismiss")} disabled={disabled} onClick={onClick}>{label}</button>;
    const logOn = settings.store.logConversations === true;
    const alreadyBad = !!trEntry && reportedBad.has(feedbackKey(id, trEntry.text, trEntry.model));
    const badBtn = logOn && trEntry
        ? <>{btn(alreadyBad ? "記録済み" : "変な訳", () => reportBadTranslation(message, trEntry), alreadyBad)} </>
        : null;
    const explainBtn = btn(exShown.has(id) && exEntry ? "解説を隠す" : "解説", () => toggleExplanation(message), !!exState);

    let main: React.ReactNode = null;
    if (trState) {
        main = (
            <span className={classes(cl("accessory"), trState.status === "error" && cl("error"))}>
                <TranslateIcon width={16} height={16} className={cl("accessory-icon")} />
                {trState.status === "loading" && "翻訳中…"}
                {trState.status === "error" && <>翻訳エラー: {trState.error} - {btn("閉じる", () => setView("tr", id, undefined))}</>}
            </span>
        );
    } else if (trEntry && !hidden.has(id)) {
        main = (
            <span className={cl("accessory")}>
                <TranslateIcon width={16} height={16} className={cl("accessory-icon")} />
                {Parser.parse(trEntry.text)}<br />
                <span className={cl("meta")}>
                    （日本語訳 · {modelLabel(trEntry.model)} - {btn("訳し直す", () => void request("tr", message, true, "retranslate"))} {explainBtn} {badBtn}{btn("閉じる", () => { hidden.add(id); notify(id); })}）
                </span>
            </span>
        );
    } else if (eligible) {
        main = (
            <span className={cl("mark")}>
                <TranslateIcon width={14} height={14} className={cl("accessory-icon")} />
                {btn("訳す", () => void request("tr", message))}
                {" · "}
                {explainBtn}
            </span>
        );
    }

    let explain: React.ReactNode = null;
    if (exState) {
        explain = (
            <span className={classes(cl("accessory"), cl("explain"), exState.status === "error" && cl("error"))}>
                {exState.status === "loading" && "解説中…"}
                {exState.status === "error" && <>解説エラー: {exState.error} - {btn("閉じる", () => { exShown.delete(id); setView("ex", id, undefined); })}</>}
            </span>
        );
    } else if (exEntry && exShown.has(id)) {
        explain = (
            <span className={classes(cl("accessory"), cl("explain"))}>
                {exEntry.text}<br />
                <span className={cl("meta")}>（解説 · {modelLabel(exEntry.model)} - {btn("閉じる", () => { exShown.delete(id); notify(id); })}）</span>
            </span>
        );
    }

    if (!main && !explain) return null;
    return <>{main}{explain}</>;
}

// ---------- update notice ----------

const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
let updateTimer: ReturnType<typeof setInterval> | undefined;
let notifiedVersion: string | undefined;

async function checkInstalledVersion() {
    try {
        if (BUILD_VERSION === "dev") return;
        const installed = await Native.getInstalledVersion();
        if (!installed || installed === BUILD_VERSION || installed === notifiedVersion) return;
        notifiedVersion = installed;
        void showNotification({
            title: "JaKoChat",
            body: "JaKoChat の新しいバージョンが入りました。Discord を再起動すると反映されます",
            permanent: true,
            onClick: relaunch
        });
    } catch { }
}

// ---------- plugin ----------

export default definePlugin({
    name: "JaKoChat",
    description: "日本語で送信→相手（友達/恋人）に合わせた韓国語に翻訳して送信（チャンネルごとON/OFF）。受信した韓国語はボタンを押した時だけ日本語訳を表示。",
    authors: [{ name: "JaKoChat", id: 0n }],
    tags: ["Chat", "Utility"],
    settings,

    chatBarButton: {
        icon: KoIcon,
        render: JaKoChatBarButton
    },

    messagePopoverButton: {
        icon: TranslateIcon,
        render(message: Message) {
            if (!message.content || !hasHangul(message.content)) return null;
            return {
                label: "日本語訳",
                icon: TranslateIcon,
                onClick: () => void request("tr", message, false, "popover")
            };
        }
    },

    start() {
        void loadOriginals();
        void loadCaches();
        void checkInstalledVersion();
        clearInterval(updateTimer);
        updateTimer = setInterval(() => void checkInstalledVersion(), UPDATE_CHECK_INTERVAL_MS);
    },

    stop() {
        clearInterval(updateTimer);
        updateTimer = undefined;
        clearAllPrefetches();
    },

    flux: {
        DRAFT_CHANGE: onDraftChange,
        CHANNEL_SELECT: clearAllPrefetches
    },

    renderMessageAccessory: props =>
        !props.isMessageSnapshot ? (
            <>
                <OriginalAccessory message={props.message} />
                <JaKoAccessory message={props.message} />
            </>
        ) : null,

    async onBeforeMessageSend(channelId, msg) {
        // Any unexpected exception here would let the Japanese original through, so never throw.
        try {
            // follow-up pieces of a long translation sent by sendFollowUps: already Korean, send as they are
            if (pendingFollowUps.delete(followUpKey(channelId, msg.content))) return;

            if (!isChannelEnabled(channelId)) return;

            const original = msg.content;
            if (!original?.trim()) return;

            const prefix = settings.store.bypassPrefix;
            if (prefix && original.startsWith(prefix)) {
                msg.content = original.slice(prefix.length).replace(/^\s+/, "");
                return;
            }

            if (!shouldTranslateOutgoing(original)) return;

            const startedAt = performance.now();
            const req = buildJaToKoRequest(original, channelId);

            clearTimeout(prefetchTimers.get(channelId));
            prefetchTimers.delete(channelId);
            const pf = prefetches.get(channelId);
            prefetches.delete(channelId);

            let mode: "hit" | "hit-wait" | "miss" | "none" = pf ? "miss" : "none";
            let toasted = false;
            const toast = () => {
                if (toasted) return;
                toasted = true;
                showToast({ text: "翻訳中…", variant: "default" });
            };

            let res: Result | undefined;
            if (pf && !pf.cancelled && settings.store.backend === "api" && prefetchKeyMatches(pf.key, req.key)) {
                mode = pf.settled ? "hit" : "hit-wait";
                if (!pf.settled) toast();
                res = await pf.promise;
                if (!res.ok) {
                    mode = "miss";
                    res = undefined;
                }
            } else if (pf) {
                discardPrefetch(pf);
            }
            if (!res) {
                toast();
                res = await translateJaToKo(req);
            }

            console.log("[JaKoChat] send", { prefetch: mode, waitMs: Math.round(performance.now() - startedAt), ...(res.ok ? res.timing : undefined) });

            if (!res.ok) {
                showToast({ text: `韓国語翻訳に失敗: ${res.error}`, variant: "critical" });
                restoreDraft(original);
                return { cancel: true };
            }
            let text = res.text;
            if (!hasLaughter(original)) text = stripAddedLaughter(text);
            text = stripAddedTilde(original, text);
            if (getRelation(channelId) === "partner" || settings.store.slangLevel !== "high") text = replaceChoseongReplies(text);
            if (!text.trim()) text = res.text;
            logSend(channelId, original, text, req.context, req.model);
            // over the Discord limit: the first piece replaces this message, the rest follow as separate messages
            const pieces = splitForSend(text);
            msg.content = pieces[0];
            saveOriginal(channelId, pieces, original);
            if (pieces.length > 1) void sendFollowUps(channelId, pieces.slice(1));
        } catch (e) {
            showToast({ text: `JaKoChat内部エラー: ${e instanceof Error ? e.message : String(e)}`, variant: "critical" });
            return { cancel: true };
        }
    }
});
