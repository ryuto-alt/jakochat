// Pure helpers (no Vencord imports) so they can be tested with plain node.

export type Model = "claude-sonnet-5-5" | "claude-opus-5-5";

/** Strip things that must not influence language detection / length counting. */
export function stripNonText(s: string) {
    return s
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/`[^`]*`/g, " ")
        .replace(/https?:\/\/\S+/g, " ")
        .replace(/<a?:\w+:\d+>/g, " ")
        .replace(/<[@#][!&]?\d+>/g, " ")
        .replace(/<@&\d+>/g, " ")
        .replace(/:\w+:/g, " ");
}

/** Code point count of the body without URLs, mentions, custom emoji, emoji and code. */
export function countTextLength(content: string) {
    const t = stripNonText(content ?? "")
        .replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}‍️⃣]/gu, "")
        .replace(/\p{Regional_Indicator}/gu, "")
        .replace(/\s+/g, " ")
        .trim();
    return [...t].length;
}

const JAPANESE_RE = /[぀-ゟ゠-ヿ一-鿿ｦ-ﾟ]/g;
const HANGUL_RE = /[ᄀ-ᇿ㄰-㆏가-힯]/g;
const HANGUL_TEST_RE = /[ᄀ-ᇿ㄰-㆏가-힯]/;

/** True when an outgoing message is mostly Japanese (has Japanese, and not more Hangul than Japanese). */
export function shouldTranslateOutgoing(content: string) {
    const t = stripNonText(content);
    const ja = t.match(JAPANESE_RE)?.length ?? 0;
    if (ja === 0) return false;
    const ko = t.match(HANGUL_RE)?.length ?? 0;
    return ja >= ko;
}

export function hasHangul(content: string) {
    return HANGUL_TEST_RE.test(stripNonText(content));
}

export function pickReceiveModel(length: number, longMin: number): Model {
    if (length >= longMin) return "claude-opus-5-5";
    return "claude-sonnet-5-5";
}

/** FNV-1a 32-bit over UTF-16 code units, plus length, as a short string. */
export function hashText(s: string) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return `${(h >>> 0).toString(16)}-${s.length}`;
}

export interface PrefetchKey {
    hash: string;
    full: string;
}

/** Exact-match key of everything that determines a translation request. */
export function makePrefetchKey(model: string, system: string, user: string): PrefetchKey {
    const full = `${model}\u0000${system}\u0000${user}`;
    return { hash: hashText(full), full };
}

export function prefetchKeyMatches(a: PrefetchKey | undefined, b: PrefetchKey | undefined) {
    return !!a && !!b && a.hash === b.hash && a.full === b.full;
}

/** True when at least `intervalMs` has passed since `last` (or there was no previous call). */
export function throttleReady(now: number, last: number | undefined, intervalMs: number) {
    return last === undefined || now - last >= intervalMs;
}

export function modelLabel(model: string) {
    if (model.includes("haiku")) return "Haiku";
    if (model.includes("opus")) return "Opus";
    if (model.includes("sonnet")) return "Sonnet";
    return model;
}

const LAUGH_RE = /(?<![A-Za-z])[wWｗＷ]+(?![A-Za-z])|草|笑|ワロ|わろ|ﾜﾛ|ははは|ふふ|へへ|😂|🤣|lol/i;

export function hasLaughter(ja: string) {
    return LAUGH_RE.test(stripNonText(ja ?? ""));
}

export function stripAddedLaughter(ko: string) {
    const stripped = ko.replace(/[ \t]*(?<![ㄱ-ㅊㅌㅍ])[ㅋㅎ]+(?![ㄱ-ㅊㅌㅍ])/g, "");
    if (stripped === ko) return ko;
    return stripped
        .replace(/[ \t]{2,}/g, " ")
        .replace(/[ \t]+$/gm, "")
        .trim();
}

const JA_STRETCH_RE = /[~～〜]|[\u3041-\u3096]ー|[ぁぃぅぇぉ](?=$|[\s、。！？!?,.…）)」』])/m;

/** Safety net: the Japanese has no lengthening mark, so a Korean ~ right after Hangul was added by the model; remove it. */
export function stripAddedTilde(ja: string, ko: string) {
    if (JA_STRETCH_RE.test(ja ?? "")) return ko;
    const stripped = ko.replace(new RegExp(`(?<=[\\u1100-\\u11FF\\u3131-\\u318E\\uAC00-\\uD7A3])[~～〜]+`, "g"), "");
    if (stripped === ko) return ko;
    return stripped
        .replace(/[ \t]{2,}/g, " ")
        .replace(/[ \t]+$/gm, "")
        .trim();
}

const HANGUL_CHAR = "\u1100-\u11FF\u3131-\u318E\uAC00-\uD7A3";
const CHOSEONG_REPLIES: Record<string, string> = {
    "ㅇㅇ": "응",
    "ㅇㅋ": "알겠어",
    "ㅅㄱ": "수고했어",
    "ㄴㄴ": "아니",
    "ㄱㄱ": "가자",
    "ㄹㅇ": "진짜",
    "ㅈㅅ": "미안",
    "ㅇㅈ": "인정"
};
const CHOSEONG_RE = new RegExp(`(?<![${HANGUL_CHAR}])(${Object.keys(CHOSEONG_REPLIES).join("|")})(?![${HANGUL_CHAR}])`, "g");

export function replaceChoseongReplies(ko: string) {
    return ko.replace(CHOSEONG_RE, m => CHOSEONG_REPLIES[m]);
}

const META_LINE_RE = /^\s*(?:Wait|Actually|Let me|Hmm)\b|output only|only the (?:Japanese|Korean) translation/i;
const JSON_FRAGMENT_RE = /\{\s*"(?:translation|text)"\s*:/;
const JSON_VALUE_RE = /"(?:translation|text)"\s*:\s*("(?:[^"\\]|\\.)*")/;

/** True when a stored/returned text contains model drafting or JSON leftovers. */
export function looksContaminated(text: string) {
    return /\{\s*"(?:translation|text)"/.test(text ?? "") || /output only/i.test(text ?? "");
}

function singleStringValue(raw: string): string | undefined {
    try {
        const obj = JSON.parse(raw);
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            const values = Object.values(obj);
            if (values.length === 1 && typeof values[0] === "string") return values[0];
        }
    } catch { }
    return undefined;
}

/** Remove model meta commentary and JSON fragments mixed into an output. Clean text is returned unchanged. */
export function sanitizeOutput(raw: string): string {
    const text = (raw ?? "").trim();
    const whole = singleStringValue(text);
    if (whole !== undefined) return whole.trim();

    const lines = text.split("\n");
    if (!lines.some(l => META_LINE_RE.test(l) || JSON_FRAGMENT_RE.test(l))) return text;

    const paragraphs = text.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
    const isDirty = (p: string) => p.split("\n").some(l => META_LINE_RE.test(l) || JSON_FRAGMENT_RE.test(l));
    for (let i = paragraphs.length - 1; i >= 0; i--) {
        if (!isDirty(paragraphs[i])) return paragraphs[i];
    }

    // only JSON fragments / meta: pull out the last string value
    for (let i = paragraphs.length - 1; i >= 0; i--) {
        const m = paragraphs[i].match(JSON_VALUE_RE);
        if (m) {
            try { return (JSON.parse(m[1]) as string).trim(); } catch { }
        }
    }
    return text;
}

// ---------- local conversation log (JSONL) ----------

/** The log is written only when the setting is explicitly true. */
export function shouldLog(enabled: unknown): boolean {
    return enabled === true;
}

function pad2(n: number) {
    return String(n).padStart(2, "0");
}

/** `YYYY-MM.jsonl` using the local time of `ts` (ISO string or Date). Falls back to the current time when `ts` is invalid. */
export function logFileName(ts: string | Date | undefined): string {
    let d = ts instanceof Date ? ts : new Date(ts ?? NaN);
    if (Number.isNaN(d.getTime())) d = new Date();
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}.jsonl`;
}

export interface LogContextLine {
    name: string;
    text: string;
}

export interface ResultLogInput {
    ts?: Date;
    kind: "tr" | "ex" | "send";
    trigger: "manual" | "auto" | "retranslate" | "popover";
    channelId: string;
    channelName?: string;
    messageId: string;
    messageTimestamp?: string;
    sender?: string;
    original: string;
    context: LogContextLine[];
    relation: string;
    gender: string;
    model: string;
    buildVersion: string;
    result: { ok: true; text: string; timing?: unknown; } | { ok: false; error: string; };
}

export interface FeedbackLogInput {
    ts?: Date;
    channelId: string;
    channelName?: string;
    messageId: string;
    messageTimestamp?: string;
    text: string;
    model: string;
}

/** One JSONL line (no trailing newline) for a finished translation / explanation. */
export function buildResultLine(i: ResultLogInput): string {
    const r = i.result;
    return JSON.stringify({
        ts: (i.ts ?? new Date()).toISOString(),
        type: "result",
        channelId: i.channelId,
        channelName: i.channelName || undefined,
        messageId: i.messageId,
        messageTimestamp: i.messageTimestamp,
        kind: i.kind,
        trigger: i.trigger,
        sender: i.sender || undefined,
        original: i.original,
        context: i.context,
        relation: i.relation,
        gender: i.gender,
        model: i.model,
        ok: r.ok,
        output: r.ok ? r.text : undefined,
        error: r.ok ? undefined : r.error,
        timing: r.ok ? r.timing : undefined,
        buildVersion: i.buildVersion
    });
}

/** One JSONL line (no trailing newline) for a "bad translation" report. */
export function buildFeedbackLine(i: FeedbackLogInput): string {
    return JSON.stringify({
        ts: (i.ts ?? new Date()).toISOString(),
        type: "feedback",
        channelId: i.channelId,
        channelName: i.channelName || undefined,
        messageId: i.messageId,
        messageTimestamp: i.messageTimestamp,
        verdict: "bad",
        text: i.text,
        model: i.model
    });
}

/** Key identifying "this translation of this message", so a report is recorded only once. */
export function feedbackKey(messageId: string, text: string, model: string) {
    return `${messageId}:${model}:${hashText(text)}`;
}

// ---------- names glossary (ja <-> ko) ----------

export interface GlossaryEntry {
    ja: string;
    ko: string;
}

/** Parse "日本語=韓国語" entries separated by newline / comma / 、 / ; . Longest ja first. */
export function parseGlossary(text: string | undefined | null): GlossaryEntry[] {
    const out: GlossaryEntry[] = [];
    for (const part of (text ?? "").split(/[\r\n,、，;；]+/)) {
        const m = part.match(/^(.*?)(?:=|＝|→)(.*)$/);
        if (!m) continue;
        const ja = m[1].trim();
        const ko = m[2].trim();
        if (ja && ko) out.push({ ja, ko });
    }
    return out.sort((a, b) => [...b.ja].length - [...a.ja].length);
}

/** Katakana -> hiragana, 1:1 per UTF-16 unit so indices stay aligned with the original. */
function foldKana(s: string) {
    return s.replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

function replaceEntries(text: string, entries: GlossaryEntry[]): string {
    const folded = foldKana(text);
    const keys = entries.map(e => foldKana(e.ja));
    let out = "";
    let i = 0;
    while (i < text.length) {
        let hit = -1;
        for (let k = 0; k < entries.length; k++) {
            if (keys[k] && folded.startsWith(keys[k], i)) { hit = k; break; }
        }
        if (hit === -1) {
            out += text[i++];
        } else {
            out += entries[hit].ko;
            i += keys[hit].length;
        }
    }
    return out;
}

function hasJa(text: string, ja: string) {
    return foldKana(text).includes(foldKana(ja));
}

// ---------- long text: splitting, parallel chunks, timeouts ----------

/** Discord's message length limit. */
export const MESSAGE_LIMIT = 2000;
/** Source texts longer than this are translated in chunks of at most this many characters. */
export const LONG_SPLIT_CHARS = 600;
/** Chunks translated at the same time. */
export const MAX_PARALLEL_CHUNKS = 4;

export interface TextChunk {
    /** Never empty. */
    text: string;
    /** The whitespace that followed `text` in the original (empty after the last chunk and after a hard cut). */
    sep: string;
}

const isWs = (c: string | undefined) => c !== undefined && /\s/.test(c);
const isHigh = (c: string | undefined) => c !== undefined && c >= "\ud800" && c <= "\udbff";
const isLow = (c: string | undefined) => c !== undefined && c >= "\udc00" && c <= "\udfff";
const SENTENCE_CLOSERS = "。！？!?」』）)”’\"'…";

/** True when a sentence ends right before index `e` (text[e - 1] is its last character). */
function endsSentence(text: string, e: number): boolean {
    const prev = text[e - 1];
    const next = text[e];
    if (next === undefined) return true;
    if ("。！？．".includes(prev)) return !SENTENCE_CLOSERS.includes(next);
    if ("」』）)".includes(prev) && "。！？!?".includes(text[e - 2] ?? "x") && !SENTENCE_CLOSERS.includes(next)) return true;
    if ("!?.".includes(prev)) return isWs(next);
    if ("다요죠까".includes(prev)) return next === " ";
    return false;
}

function findBoundary(text: string, pos: number, limit: number, fences: number[] | undefined): number {
    const min = Math.max(1, Math.floor(limit * 0.25));
    const hi = pos + limit;
    const insideFence = (e: number) => {
        let n = 0;
        for (const f of fences!) if (f < e) n++;
        return n % 2 === 1;
    };

    // keeping a code block whole is worth a short chunk (second pass); otherwise tiny chunks are avoided
    const passes = fences ? [[true, false], [true, true], [false, false]] : [[false, false]];
    for (const [guarded, relaxed] of passes) {
        const lo = relaxed ? pos + 1 : pos + min;
        const ok = (e: number) => e >= lo && e <= hi && !(isHigh(text[e - 1]) && isLow(text[e])) && !(guarded && insideFence(e));
        const settle = (e: number) => {
            while (e > pos + 1 && isWs(text[e - 1])) e--;
            return e;
        };
        const blank = /\r?\n[ \t]*\r?\n/y;
        const finders: ((e: number) => boolean)[] = [
            e => {
                if (text[e] !== "\n" && !(text[e] === "\r" && text[e + 1] === "\n")) return false;
                blank.lastIndex = e;
                return blank.test(text);
            },
            e => (text[e] === "\n" && text[e - 1] !== "\r") || (text[e] === "\r" && text[e + 1] === "\n"),
            e => endsSentence(text, e),
            e => text[e] === " " || text[e] === "\t" || text[e] === "　"
        ];
        for (const found of finders) {
            for (let e = hi; e >= lo; e--) {
                if (ok(e) && found(e)) {
                    const settled = settle(e);
                    if (settled > pos) return settled;
                }
            }
        }
    }

    let e = hi;
    if (isHigh(text[e - 1]) && isLow(text[e])) e--;
    return Math.max(e, pos + 1);
}

/**
 * Splits `text` into chunks of at most `limit` UTF-16 units (separators not counted), preferring a blank line,
 * then a newline, a sentence end, a space and finally a hard cut. `chunks.map(c => c.text + c.sep).join("")`
 * is always `text`. With `avoidCodeBlocks`, a split inside a ``` block is made only when nothing else fits.
 */
export function splitText(text: string, limit: number, opts: { avoidCodeBlocks?: boolean; } = {}): TextChunk[] {
    limit = Math.max(2, Math.floor(limit));
    if (!text) return [];
    if (text.length <= limit) return [{ text, sep: "" }];

    const fences = opts.avoidCodeBlocks ? [...text.matchAll(/```/g)].map(m => m.index!) : undefined;
    const chunks: TextChunk[] = [];
    let pos = 0;
    while (text.length - pos > limit) {
        const e = findBoundary(text, pos, limit, fences);
        let s = e;
        while (s < text.length && isWs(text[s])) s++;
        chunks.push({ text: text.slice(pos, e), sep: text.slice(e, s) });
        pos = s;
    }
    if (pos < text.length) chunks.push({ text: text.slice(pos), sep: "" });
    return chunks;
}

/** The pieces to send as separate Discord messages (each at most MESSAGE_LIMIT). A short text is returned as is. */
export function splitForSend(text: string): string[] {
    if (text.length <= MESSAGE_LIMIT) return [text];
    return splitText(text, MESSAGE_LIMIT, { avoidCodeBlocks: true }).map(c => c.text);
}

/** Runs `fn` over `items` with at most `limit` in flight; results keep the order of `items`. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
    const out = new Array<R>(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i], i);
        }
    };
    await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
    return out;
}

type ChunkOk = { ok: true; text: string; };
type ChunkErr = { ok: false; error: string; };

/**
 * Translates `text` with `translateOne`. A text of at most LONG_SPLIT_CHARS makes one call, exactly as before.
 * A longer one is split with splitText and the chunks run in parallel (at most MAX_PARALLEL_CHUNKS); the results
 * are joined with the original separators. The first failure fails the whole translation.
 */
export async function translateInChunks<R extends ChunkOk | ChunkErr>(
    text: string,
    translateOne: (chunk: string, index: number, total: number) => Promise<R>
): Promise<R> {
    if (text.length <= LONG_SPLIT_CHARS) return translateOne(text, 0, 1);

    const chunks = splitText(text, LONG_SPLIT_CHARS);
    const parts = new Array<string>(chunks.length).fill("");
    let first: (R & ChunkOk) | undefined;
    let failure: (R & ChunkErr) | undefined;
    await mapLimit(chunks, MAX_PARALLEL_CHUNKS, async (c, i) => {
        if (failure) return;
        if (!c.text.trim()) return;
        const r = await translateOne(c.text, i, chunks.length);
        if (!r.ok) {
            failure ??= r as R & ChunkErr;
            return;
        }
        parts[i] = r.text.trim();
        first ??= r as R & ChunkOk;
    });
    if (failure) return failure;
    if (!first) return { ok: false, error: "翻訳結果が空でした。" } as R;
    const joined = chunks.map((c, i) => parts[i] + (i < chunks.length - 1 ? (c.sep || " ") : "")).join("");
    return { ...first, text: joined };
}

/** clamp(base + 40 ms per character, base, max): how long one translation call may take. */
export function scaledTimeoutMs(chars: number, baseMs: number, maxMs: number): number {
    return Math.min(maxMs, Math.max(baseMs, baseMs + 40 * Math.max(0, chars)));
}

/** Replace glossary Japanese names in a Japanese text with their Korean form. */
export function applyGlossaryJa(text: string, entries: GlossaryEntry[]): string {
    if (!entries.length || !text) return text;
    return replaceEntries(text, entries);
}

/** Post-process a ja->ko translation. `missing` lists Korean names that are still absent from the result. */
export function fixGlossaryKo(input: string, output: string, entries: GlossaryEntry[]): { text: string; missing: string[]; } {
    let text = output;
    const missing: string[] = [];
    for (const e of entries) {
        if (!hasJa(input, e.ja) && !input.includes(e.ko)) continue;
        if (text.includes(e.ko)) continue;
        text = replaceEntries(text, [e]);
        if (!text.includes(e.ko)) missing.push(e.ko);
    }
    return { text, missing };
}

/** Post-process a ko->ja translation: put the Japanese name back where the Korean spelling was left. */
export function fixGlossaryJa(input: string, output: string, entries: GlossaryEntry[]): string {
    let text = output;
    for (const e of entries) {
        if (!input.includes(e.ko)) continue;
        if (hasJa(text, e.ja)) continue;
        text = text.split(e.ko).join(e.ja);
    }
    return text;
}
