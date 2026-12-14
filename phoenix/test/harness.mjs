// Loads the BUILT bundle (dist/jakochat.js) into a fake `phoenix` global.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
export const bundlePath = join(here, "..", "dist", "jakochat.js");

export const API_KEY = "sk-ant-test-FAKEKEY-0000";
export const CHANNEL = "1000000000000000001";
export const ME = "1000000000000000900";
export const OTHER = "1000000000000000777";

export const tick = (ms = 10) => new Promise(r => setTimeout(r, ms));
export const plain = x => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));

/** An Anthropic Messages response whose text block holds `{"text": ...}`. */
export function apiOk(text, extra = {}) {
    return {
        status: 200,
        body: {
            stop_reason: "end_turn",
            content: [{ type: "thinking", thinking: "..." }, { type: "text", text: typeof text === "string" ? JSON.stringify({ text }) : text.raw }],
            usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 5, output_tokens: 3 },
            ...extra
        }
    };
}

export function apiError(status, message = "boom") {
    return { status, body: { type: "error", error: { type: "x", message } } };
}

function fetchResponse({ status, body }) {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return { status, ok: status >= 200 && status < 300, text: () => text, json: () => JSON.parse(text) };
}

/**
 * @param {object} o
 * @param {Record<string, unknown>} [o.settings] setting overrides
 * @param {Record<string, unknown>} [o.storage] initial storage content
 * @param {(url: string, init: any, n: number) => any} [o.fetch] returns {status, body} or throws
 * @param {any[]} [o.page] what GET /channels/x/messages returns
 */
export function loadPlugin(o = {}) {
    const calls = { fetch: [], posts: [], logs: [], toasts: [], gets: [], copies: [], chooses: [], sheets: [], sql: [], me: 0 };
    const accountSwitch = [];
    const store = new Map(Object.entries(o.storage ?? {}).map(([k, v]) => [k, JSON.parse(JSON.stringify(v))]));
    const storageWrites = [];
    const registrations = { composer: undefined, accessories: [], actions: [], menuActions: [], requestHooks: [], events: [], onUnload: [], schema: undefined };
    const listeners = new Map();
    const tintWaiters = [];
    let settingsObj;

    const log = {};
    for (const level of ["debug", "info", "warn", "error"]) log[level] = (...args) => calls.logs.push({ level, args });

    const remover = extra => Object.assign(() => { }, { update: (...a) => (extra?.updates ?? []).push(a), ...extra });
    const sigs = { messageCreate: { sig: "messageCreate" }, messageUpdate: { sig: "messageUpdate" }, messageDelete: { sig: "messageDelete" } };

    const phoenix = {
        gateway: sigs,
        on(sig, fn) {
            const list = listeners.get(sig.sig) ?? [];
            list.push(fn);
            listeners.set(sig.sig, list);
        },
        log,
        storage: {
            get: k => (store.has(k) ? JSON.parse(JSON.stringify(store.get(k))) : undefined),
            set(k, v) {
                store.set(k, JSON.parse(JSON.stringify(v)));
                storageWrites.push(k);
            },
            delete: k => { store.delete(k); },
            keys: () => [...store.keys()]
        },
        settings: {
            define(schema) {
                registrations.schema = schema;
                const values = {};
                const overrides = { apiKey: API_KEY, ...(o.settings ?? {}) };
                for (const [k, spec] of Object.entries(schema)) {
                    if (spec.type === "button" || spec.type === "notice") continue;
                    values[k] = k in overrides ? overrides[k] : spec.default ?? (spec.type === "select" ? spec.options[0].value : undefined);
                }
                return (settingsObj = values);
            }
        },
        // Short sleeps (debounce, retry delay) resolve at once; long ones (request timeouts) run 1000x faster than real time.
        // The 1600 ms selected-channel poll is gated: it waits until the test calls tintTick() (else it would spin).
        sleep: ms => {
            if (ms === 1600) return new Promise(r => tintWaiters.push(r));
            return ms > 2000 ? new Promise(r => setTimeout(r, ms / 1000)) : Promise.resolve();
        },
        async fetch(url, init) {
            calls.fetch.push({ url, init: JSON.parse(JSON.stringify(init)) });
            const out = o.fetch ? await o.fetch(url, init, calls.fetch.length) : apiOk("번역");
            return fetchResponse(out);
        },
        stores: {
            async sql(query, ...args) {
                calls.sql.push({ query, args });
                return o.sql ? o.sql(query, args) : [];
            }
        },
        onAccountSwitch: fn => accountSwitch.push(fn),
        discord: {
            // like Phoenix: the signed-in user from the app's cache
            async me() {
                calls.me++;
                if (o.me === null) return null;
                return o.me ?? { id: ME };
            },
            onRequest(filter, handler) {
                const entry = { filter, handler };
                registrations.requestHooks.push(entry);
                return remover();
            },
            async get(path) {
                calls.gets.push(path);
                return fetchResponse({ status: 200, body: o.page ?? [] });
            },
            // plugin-originated request: goes through the request hooks first, like Sunbird's real client
            async post(path, body) {
                const json = typeof body === "string" ? body : JSON.stringify(body ?? {});
                const req = { method: "POST", path, body: json, json() { try { return JSON.parse(json); } catch { return null; } } };
                calls.posts.push({ path, body: JSON.parse(json), hooked: undefined });
                const entry = calls.posts.at(-1);
                for (const hook of registrations.requestHooks) {
                    if (hook.filter.pathSuffix && !path.endsWith(hook.filter.pathSuffix)) continue;
                    const r = await hook.handler(req);
                    entry.hooked = plain(r);
                    if (r === false) return fetchResponse({ status: 400, body: {} });
                    if (r && r.body) entry.body = plain(r.body);
                }
                const out = o.post ? await o.post(path, entry.body, calls.posts.length) : { status: 200, body: { id: "9" } };
                return fetchResponse(out);
            }
        },
        ui: {
            addComposerButton(opts) {
                const updates = [];
                registrations.composer = { opts, updates };
                return Object.assign(() => { }, { update: patch => updates.push(patch) });
            },
            addMessageAccessory(opts) {
                const updates = [];
                registrations.accessories.push({ opts, updates });
                return Object.assign(() => { }, { update: (...a) => updates.push(a) });
            },
            addMessageAction(opts) {
                registrations.actions.push(opts);
                return () => { };
            },
            addMenuAction(opts) {
                registrations.menuActions.push(opts);
                return () => { };
            },
            onEvent(event, handler, options) {
                registrations.events.push({ event, handler, options });
                return () => { };
            },
            async choose(opts) {
                calls.chooses.push(opts);
                return o.choose ? o.choose(opts, calls.chooses.length) : -1;
            },
            async showSheet(opts) {
                calls.sheets.push(opts);
                return o.sheet ? o.sheet(opts) : -1;
            },
            toast: t => calls.toasts.push(t),
            copy: t => calls.copies.push(t)
        },
        onUnload: fn => registrations.onUnload.push(fn)
    };

    const consoleCalls = [];
    const fakeConsole = new Proxy({}, { get: () => (...a) => consoleCalls.push(a) });
    const code = readFileSync(bundlePath, "utf8");
    vm.runInNewContext(code, { phoenix, console: fakeConsole });

    const emit = (name, payload) => (listeners.get(name) ?? []).forEach(fn => fn(payload));

    return {
        phoenix, calls, store, storageWrites, registrations, consoleCalls, emit, code, accountSwitch,
        settings: settingsObj,
        /** Lets the selected-channel poll run one iteration (and waits for it to finish). */
        async tintTick() {
            const w = tintWaiters.splice(0);
            w.forEach(r => r());
            await tick(10);
        },
        trAccessory: registrations.accessories[0],
        exAccessory: registrations.accessories[1],
        sendHook: registrations.requestHooks[0],
        typingHook: registrations.requestHooks[1],
        /** Runs the typing hook like Sunbird does for POST /channels/<id>/typing. */
        typing(channelId) {
            return this.typingHook.handler({ method: "POST", path: `/channels/${channelId}/typing`, body: "", json: () => null });
        },
        /** What desktop Phoenix really passes to an accessory render: only the message id. */
        desktopCtx(message) {
            return { messageId: message.id, channelId: null, currentUserId: null, reply: () => "" };
        },
        /** Runs the outgoing hook like Sunbird does for POST /channels/<id>/messages. */
        async send(channelId, body, { raw } = {}) {
            const text = raw ?? JSON.stringify(body);
            const req = {
                method: "POST",
                path: `/channels/${channelId}/messages`,
                body: text,
                json() { try { return JSON.parse(text); } catch { return null; } }
            };
            return plain(await this.sendHook.handler(req));
        },
        ctx(message, extra = {}) {
            return { messageId: message.id, channelId: message.channel_id, currentUserId: ME, message, reply: () => "", ...extra };
        }
    };
}

export const channelOn = (extra = {}) => ({ state: { enabled: [CHANNEL], auto: [], relations: {}, genders: {}, ...extra } });

export function koMessage(id, content = "안녕 오늘 뭐해?", extra = {}) {
    return {
        id,
        channel_id: CHANNEL,
        content,
        author: { id: OTHER, username: "tester", global_name: "テスター" },
        timestamp: new Date().toISOString(),
        ...extra
    };
}
