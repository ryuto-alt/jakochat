/*
 * Recent-message context for the prompts.
 * A per-channel cache fed by the gateway (MESSAGE_CREATE / UPDATE / DELETE), topped up with
 * GET /channels/<id>/messages when it holds too few messages.
 */

import type { ContextLine } from "../../plugin/jaKoChat/prompts";
import { withTimeout } from "./api";

const MAX_PER_CHANNEL = 100;
const MAX_CHANNELS = 30;
const FETCH_TIMEOUT_MS = 5000;
const FETCH_RETRY_AFTER_FAIL_MS = 30_000;

/** Phoenix.Message plus the bits of the gateway message we use. */
export type CachedMessage = Pick<Phoenix.Message, "id" | "channel_id" | "content" | "author" | "timestamp">;

/** channelId -> messages, oldest first. Map insertion order doubles as LRU order for channels. */
const channels = new Map<string, CachedMessage[]>();
const fetched = new Map<string, { ok: boolean; at: number; promise?: Promise<void>; }>();

/** Snowflake order without BigInt. */
export function compareIds(a: string, b: string) {
    if (a.length !== b.length) return a.length - b.length;
    return a < b ? -1 : a > b ? 1 : 0;
}

function slim(m: CachedMessage): CachedMessage {
    return { id: m.id, channel_id: m.channel_id, content: m.content ?? "", author: m.author, timestamp: m.timestamp };
}

function list(channelId: string, create: boolean): CachedMessage[] | undefined {
    let l = channels.get(channelId);
    if (l) {
        channels.delete(channelId);
        channels.set(channelId, l);
        return l;
    }
    if (!create) return undefined;
    l = [];
    channels.set(channelId, l);
    while (channels.size > MAX_CHANNELS) channels.delete(channels.keys().next().value!);
    return l;
}

export function upsertMessage(message: CachedMessage) {
    if (!message?.id || !message.channel_id) return;
    const l = list(message.channel_id, true)!;
    const entry = slim(message);
    const i = l.findIndex(m => m.id === message.id);
    if (i !== -1) {
        l[i] = entry;
        return;
    }
    // usually the newest; fetched pages can interleave
    let at = l.length;
    while (at > 0 && compareIds(l[at - 1].id, entry.id) > 0) at--;
    l.splice(at, 0, entry);
    if (l.length > MAX_PER_CHANNEL) l.splice(0, l.length - MAX_PER_CHANNEL);
}

export function updateMessageContent(message: Partial<CachedMessage> & { id: string; channel_id: string; }) {
    const l = channels.get(message.channel_id);
    const cur = l?.find(m => m.id === message.id);
    if (cur && typeof message.content === "string") cur.content = message.content;
}

export function deleteMessage(channelId: string, id: string) {
    const l = channels.get(channelId);
    if (!l) return;
    const i = l.findIndex(m => m.id === id);
    if (i !== -1) l.splice(i, 1);
}

export function findMessage(id: string, channelId?: string | null): CachedMessage | undefined {
    if (channelId) return channels.get(channelId)?.find(m => m.id === id);
    for (const l of channels.values()) {
        const m = l.find(x => x.id === id);
        if (m) return m;
    }
    return undefined;
}

/** Display name of the newest cached author in the channel who is not `meId` (the DM partner, in a DM). */
export function latestOtherAuthorName(channelId: string, meId?: string | null): string | undefined {
    const l = channels.get(channelId);
    if (!l) return undefined;
    for (let i = l.length - 1; i >= 0; i--) {
        const a = l[i].author;
        if (!a || (meId && a.id === meId)) continue;
        const name = a.global_name || a.username;
        if (name) return name;
    }
    return undefined;
}

export function clearContext() {
    channels.clear();
    fetched.clear();
}

function before(channelId: string, beforeId?: string): CachedMessage[] {
    const l = channels.get(channelId) ?? [];
    if (!beforeId) return l;
    return l.filter(m => compareIds(m.id, beforeId) < 0);
}

function usable(l: CachedMessage[]) {
    return l.filter(m => !!m.content?.trim());
}

async function fetchPage(channelId: string, beforeId: string | undefined, limit: number) {
    const key = `${channelId}:${beforeId ?? "latest"}`;
    const prev = fetched.get(key);
    if (prev?.promise) return prev.promise;
    if (prev?.ok) return;
    if (prev && Date.now() - prev.at < FETCH_RETRY_AFTER_FAIL_MS) return;

    const p = (async () => {
        let ok = false;
        try {
            const query = `limit=${limit}${beforeId ? `&before=${beforeId}` : ""}`;
            const res = await withTimeout(phoenix.discord.get(`/channels/${channelId}/messages?${query}`), FETCH_TIMEOUT_MS);
            if (res.ok) {
                const page = res.json<Phoenix.Message[]>();
                if (Array.isArray(page)) {
                    for (const m of page) upsertMessage({ ...m, channel_id: m.channel_id ?? channelId });
                    ok = true;
                }
            }
        } catch { }
        fetched.set(key, { ok, at: Date.now() });
    })();
    fetched.set(key, { ok: false, at: Date.now(), promise: p });
    return p;
}

/** The `n` most recent text messages before `beforeId` (or the latest ones), oldest first. */
export async function getContext(channelId: string, n: number, beforeId?: string): Promise<ContextLine[]> {
    n = Math.max(0, Math.floor(Number(n) || 0));
    if (n === 0) return [];
    try {
        let l = usable(before(channelId, beforeId));
        if (l.length < n) {
            await fetchPage(channelId, beforeId, Math.min(100, n * 2));
            l = usable(before(channelId, beforeId));
        }
        return l.slice(-n).map(m => ({
            name: m.author?.global_name || m.author?.username || "?",
            text: m.content.length > 300 ? m.content.slice(0, 300) + "…" : m.content
        }));
    } catch {
        return [];
    }
}
