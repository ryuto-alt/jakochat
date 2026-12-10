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
