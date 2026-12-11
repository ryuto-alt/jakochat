/*
 * Reads Phoenix's own cache (phoenix.stores.sql over cache.sqlite) for what the desktop UI contexts do not give us.
 * Every table is (k TEXT PRIMARY KEY, v BLOB) with the ids zero-padded to 20 digits:
 *   messages  k = <channel>:<message>          v = JSON Discord message
 *   channels  k = <guild or 0>:<channel>       v = JSON channel (DMs: recipients is empty, recipient_ids holds the user ids)
 *   users     k = <user>                       v = JSON user
 */

import { findMessage, type CachedMessage } from "./context";

const MEMO_MAX = 500;
const MISS_RETRY_MS = 10_000;

export const pad20 = (id: string) => String(id).padStart(20, "0");

async function sql<Row>(query: string, ...args: unknown[]): Promise<Row[]> {
    try {
        const stores = phoenix.stores;
        if (!stores?.sql) return [];
        return (await stores.sql<Row>(query, ...args)) ?? [];
    } catch {
        return [];
    }
}

function parse<T>(v: unknown): T | undefined {
    if (typeof v !== "string" || !v) return undefined;
    try {
        return JSON.parse(v) as T;
    } catch {
        return undefined;
    }
}

// ---------- meta: the channel selected in the UI, the current user ----------

const SELECTED_TTL_MS = 500;
let selectedCache: { at: number; id: string | null; } | undefined;

/** The channel currently selected in Phoenix's UI (meta k='selected'), or null. Cached briefly unless `fresh`. */
export async function selectedChannel(fresh = false): Promise<string | null> {
    if (!fresh && selectedCache && Date.now() - selectedCache.at < SELECTED_TTL_MS) return selectedCache.id;
    const rows = await sql<{ v: string; }>("select cast(v as text) v from meta where k = ?", "selected");
    const id = parse<{ channel_id?: unknown; }>(rows[0]?.v)?.channel_id;
    const out = typeof id === "string" && id ? id : null;
    selectedCache = { at: Date.now(), id: out };
    return out;
}

/** The signed-in user's id from meta k='me'. */
export async function meFromStore(): Promise<string | null> {
    const rows = await sql<{ v: string; }>("select cast(v as text) v from meta where k = ?", "me");
    const id = parse<{ id?: unknown; }>(rows[0]?.v)?.id;
    return typeof id === "string" && id ? id : null;
}

// ---------- messages ----------

/** Messages read from the store. Insertion order doubles as LRU order. */
const memo = new Map<string, CachedMessage>();
const misses = new Map<string, number>();
const pending = new Map<string, Promise<CachedMessage | undefined>>();

function fromRow(m: Partial<CachedMessage> | undefined): CachedMessage | undefined {
    if (!m?.id || !m.channel_id) return undefined;
    return { id: m.id, channel_id: m.channel_id, content: m.content ?? "", author: m.author as CachedMessage["author"], timestamp: m.timestamp as string };
}

/** Synchronous part of messageFromCache: the gateway cache, then messages loaded from the store before. */
export function peekMessage(messageId: string, channelId?: string | null): CachedMessage | undefined {
    const g = findMessage(messageId, channelId);
    if (g) return g;
    const m = memo.get(messageId);
    if (m) {
        memo.delete(messageId);
        memo.set(messageId, m);
    }
    return m;
}

export async function messageFromCache(messageId: string, channelId?: string | null): Promise<CachedMessage | undefined> {
    const hit = peekMessage(messageId, channelId);
    if (hit) return hit;
    const missAt = misses.get(messageId);
    if (missAt !== undefined && Date.now() - missAt < MISS_RETRY_MS) return undefined;
    const running = pending.get(messageId);
    if (running) return running;

    const p = (async () => {
        const rows = await sql<{ v: string; }>("select cast(v as text) v from messages where k like ? limit 1", "%:" + pad20(messageId));
        const m = fromRow(parse<Partial<CachedMessage>>(rows[0]?.v));
        if (!m || m.id !== messageId) {
            misses.set(messageId, Date.now());
            return undefined;
        }
        misses.delete(messageId);
        memo.set(messageId, m);
        while (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value!);
        return m;
    })().finally(() => pending.delete(messageId));
    pending.set(messageId, p);
    return p;
}

/** An edit or delete arrived: forget what was read from the store. */
export function forgetMessage(messageId: string) {
    memo.delete(messageId);
    misses.delete(messageId);
}

export function clearStoreCache() {
    memo.clear();
    misses.clear();
    pending.clear();
    labels.clear();
    selectedCache = undefined;
}

// ---------- channel labels ----------

interface UserLike { id?: string; username?: string; global_name?: string | null; }
interface ChannelRow { id?: string; type?: number; name?: string | null; recipients?: UserLike[]; recipient_ids?: string[]; }

const userName = (u: UserLike | undefined) => u?.global_name || u?.username || undefined;

const labels = new Map<string, string>();

async function recipientNames(c: ChannelRow, meId?: string | null): Promise<string[]> {
    const names: string[] = [];
    const objs = Array.isArray(c.recipients) ? c.recipients : [];
    for (const u of objs) {
        if (meId && u?.id === meId) continue;
        const n = userName(u);
        if (n) names.push(n);
    }
    if (names.length) return names;
    for (const uid of (Array.isArray(c.recipient_ids) ? c.recipient_ids : []).slice(0, 5)) {
        if (!uid || (meId && uid === meId)) continue;
        const rows = await sql<{ v: string; }>("select cast(v as text) v from users where k = ?", pad20(uid));
        const n = userName(parse<UserLike>(rows[0]?.v));
        if (n) names.push(n);
    }
    return names;
}

async function latestOtherAuthor(channelId: string, meId?: string | null): Promise<string | undefined> {
    const rows = await sql<{ v: string; }>("select cast(v as text) v from messages where k like ? order by k desc limit 20", pad20(channelId) + ":%");
    for (const r of rows) {
        const a = parse<{ author?: UserLike; }>(r.v)?.author;
        if (!a || (meId && a.id === meId)) continue;
        const n = userName(a);
        if (n) return n;
    }
    return undefined;
}

/** DM -> the other recipient's name, group DM -> its name or the recipients, guild channel -> #name, else undefined. */
export async function channelLabelFromStore(channelId: string, meId?: string | null): Promise<string | undefined> {
    const key = `${channelId}:${meId ?? ""}`;
    const cached = labels.get(key);
    if (cached) return cached;
    let label: string | undefined;
    const rows = await sql<{ v: string; }>("select cast(v as text) v from channels where k like ? limit 1", "%:" + pad20(channelId));
    const c = parse<ChannelRow>(rows[0]?.v);
    if (c) {
        if (c.type === 1 || c.type === 3) {
            if (c.type === 3 && c.name) label = c.name;
            else {
                const names = await recipientNames(c, meId);
                if (names.length) label = names.slice(0, 3).join("、");
            }
        } else if (c.name) {
            label = `#${c.name}`;
        }
    }
    if (!label && (!c || c.type === 1 || c.type === 3)) label = await latestOtherAuthor(channelId, meId);
    if (label) labels.set(key, label);
    return label;
}
