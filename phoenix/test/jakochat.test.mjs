import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { hashText } from "../../plugin/jaKoChat/utils.ts";
import { apiError, apiOk, API_KEY, CHANNEL, channelOn, koMessage, loadPlugin, ME, OTHER, plain, tick } from "./harness.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "dist");
const JA = "明日いっしょにゲームしよう";

describe("bundle", () => {
    it("opens with the // @ header lines Sunbird reads", () => {
        const head = readFileSync(join(dist, "jakochat.js"), "utf8").split("\n").slice(0, 5);
        assert.match(head[0], /^\/\/ @description .+/);
        assert.match(head[1], /^\/\/ @version \d/);
        assert.equal(head[2], "// @author ryuto-alt");
        assert.equal(head[3], "// @platform desktop");
        assert.equal(head[4], "// @permissions http discord gateway");
    });

    it("external.json lists the bundle with its sha256 (repos.rs format)", () => {
        const list = JSON.parse(readFileSync(join(dist, "external.json"), "utf8"));
        assert.equal(list.length, 1);
        assert.equal(list[0].name, "jakochat");
        assert.equal(list[0].url, "jakochat.js");
        assert.equal(list[0].sha256, createHash("sha256").update(readFileSync(join(dist, "jakochat.js"))).digest("hex"));
        assert.ok(list[0].description);
    });

    it("registers its hooks and settings", () => {
        const p = loadPlugin();
        assert.ok(p.registrations.composer.opts.icon.startsWith("<svg"));
        assert.equal(p.registrations.accessories.length, 2);
        assert.deepEqual(plain(p.sendHook.filter), { method: "POST", pathPrefix: "/channels/", pathSuffix: "/messages" });
        assert.deepEqual(p.registrations.actions.map(a => a.label), ["訳す", "訳し直す", "訳を隠す", "解説", "変な訳として記録", "元の日本語を見る"]);
        assert.equal(p.registrations.menuActions[0].target, "channel");
        const s = p.registrations.schema;
        assert.equal(s.apiKey.type, "secret");
        for (const k of ["sendModel", "receiveModel", "longMin", "speechLevel", "slangLevel", "contextMessages", "customInstructions", "nameGlossary", "bypassPrefix", "showOriginalOnOwn", "defaultRelation", "logConversations"])
            assert.ok(s[k], k);
        assert.equal(s.customInstructions.multiline, true);
        assert.equal(s.longMin.default, 40);
        assert.equal(s.contextMessages.default, 5);
        assert.equal(s.bypassPrefix.default, "!!");
        assert.equal(s.showOriginalOnOwn.default, true);
        assert.equal(s.logConversations.default, false);
        assert.equal(p.settings.sendModel, "claude-sonnet-5-5");
        assert.equal(p.settings.slangLevel, "medium");
        assert.equal(p.registrations.onUnload.length, 1);
    });
});

describe("outgoing ja -> ko", () => {
    it("rewrites content for an ON channel and keeps the rest of the payload", async () => {
        const p = loadPlugin({ storage: channelOn(), fetch: () => apiOk("내일 같이 게임하자") });
        const body = { content: JA, nonce: "123", tts: false, flags: 0, message_reference: { message_id: "55", channel_id: CHANNEL }, attachments: [{ id: "0", filename: "a.png" }] };
        const res = await p.send(CHANNEL, body);
        assert.deepEqual(res, { body: { ...body, content: "내일 같이 게임하자" } });
        assert.equal(p.calls.fetch.length, 1);
    });

    it("sends the request exactly like native.ts (fast / sonnet)", async () => {
        const p = loadPlugin({ storage: channelOn(), fetch: () => apiOk("안녕") });
        await p.send(CHANNEL, { content: JA });
        const { url, init } = p.calls.fetch[0];
        assert.equal(url, "https://api.anthropic.com/v1/messages");
        assert.equal(init.method, "POST");
        assert.deepEqual(init.headers, {
            "x-api-key": API_KEY,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
            "anthropic-beta": "server-side-fallback-2026-07-01"
        });
        const b = JSON.parse(init.body);
        assert.equal(b.model, "claude-sonnet-5-5");
        assert.equal(b.max_tokens, 8192);
        assert.deepEqual(b.thinking, { type: "between_tools" });
        assert.equal(b.fallbacks, "default");
        assert.deepEqual(b.output_config, {
            effort: "low",
            format: {
                type: "json_schema",
                schema: {
                    type: "object",
                    properties: { text: { type: "string", description: "the final output only" } },
                    required: ["text"],
                    additionalProperties: false
                }
            }
        });
        assert.equal(b.system.length, 1);
        assert.equal(b.system[0].type, "text");
        assert.deepEqual(b.system[0].cache_control, { type: "ephemeral" });
        assert.match(b.system[0].text, /Japanese Discord messages/);
        assert.equal(b.messages.length, 1);
        assert.equal(b.messages[0].role, "user");
        assert.ok(b.messages[0].content.endsWith(`<message>\n${JA}\n</message>`));
    });

    it("haiku: thinking disabled, no fallback beta; opus: no thinking field, fallback beta", async () => {
        const haiku = loadPlugin({ storage: channelOn(), settings: { sendModel: "claude-haiku-5-5" } });
        await haiku.send(CHANNEL, { content: JA });
        const h = haiku.calls.fetch[0];
        assert.deepEqual(JSON.parse(h.init.body).thinking, { type: "disabled" });
        assert.equal("fallbacks" in JSON.parse(h.init.body), false);
        assert.equal("anthropic-beta" in h.init.headers, false);

        const opus = loadPlugin({ storage: channelOn(), settings: { sendModel: "claude-opus-5-5" } });
        await opus.send(CHANNEL, { content: JA });
        const o = opus.calls.fetch[0];
        assert.equal("thinking" in JSON.parse(o.init.body), false);
        assert.equal(JSON.parse(o.init.body).fallbacks, "default");
        assert.equal(o.init.headers["anthropic-beta"], "server-side-fallback-2026-07-01");
    });

    it("passes through untouched: OFF channel, non-Japanese, Korean, empty, non-JSON body, other paths", async () => {
        const off = loadPlugin();
        assert.equal(await off.send(CHANNEL, { content: JA }), undefined);

        const on = loadPlugin({ storage: channelOn() });
        assert.equal(await on.send(CHANNEL, { content: "hello there" }), undefined);
        assert.equal(await on.send(CHANNEL, { content: "안녕하세요 오늘 뭐해요" }), undefined);
        assert.equal(await on.send(CHANNEL, { content: "   " }), undefined);
        assert.equal(await on.send(CHANNEL, { content: "https://example.com/あ" }), undefined);
        assert.equal(await on.send(CHANNEL, null, { raw: "--boundary\r\nContent-Disposition: form-data\r\n\r\nこんにちは\r\n--boundary--" }), undefined);
        assert.equal(await on.send(CHANNEL, { sticker_ids: ["1"] }), undefined);
        const other = await on.sendHook.handler({ method: "POST", path: "/channels/1/threads", body: "{}", json: () => ({ content: JA }) });
        assert.equal(other, undefined);
        assert.equal(on.calls.fetch.length, 0);
    });

    it("bypass prefix: strips it and sends without translating", async () => {
        const p = loadPlugin({ storage: channelOn() });
        const res = await p.send(CHANNEL, { content: `!!  ${JA}`, nonce: "1" });
        assert.deepEqual(res, { body: { content: JA, nonce: "1" } });
        assert.equal(p.calls.fetch.length, 0);
    });

    it("failure returns false (send fails) and toasts; never lets Japanese through", async () => {
        const cases = [
            [apiError(401), /認証エラー/],
            [apiError(429), /レート制限/],
            [apiError(404), /モデルが見つかりません/],
            [apiError(529), /サーバーエラーです \(529\)/],
            [apiError(400, "bad field"), /リクエストが不正です: bad field/]
        ];
        for (const [out, re] of cases) {
            const p = loadPlugin({ storage: channelOn(), fetch: () => out });
            assert.equal(await p.send(CHANNEL, { content: JA }), false);
            assert.match(p.calls.toasts.at(-1), re);
        }
        const thrown = loadPlugin({ storage: channelOn(), fetch: () => { throw new Error("socket closed"); } });
        assert.equal(await thrown.send(CHANNEL, { content: JA }), false);
        assert.match(thrown.calls.toasts.at(-1), /接続できません/);

        const noKey = loadPlugin({ storage: channelOn(), settings: { apiKey: "" } });
        assert.equal(await noKey.send(CHANNEL, { content: JA }), false);
        assert.match(noKey.calls.toasts.at(-1), /APIキーが未設定/);
        assert.equal(noKey.calls.fetch.length, 0);

        const maxTokens = loadPlugin({ storage: channelOn(), fetch: () => apiOk("x", { stop_reason: "max_tokens" }) });
        assert.equal(await maxTokens.send(CHANNEL, { content: JA }), false);
        assert.match(maxTokens.calls.toasts.at(-1), /途中で切れました/);

        const refusal = loadPlugin({ storage: channelOn(), fetch: () => apiOk("x", { stop_reason: "refusal" }) });
        assert.equal(await refusal.send(CHANNEL, { content: JA }), false);
    });

    it("retries once on 5xx like the SDK (maxRetries 1), then succeeds", async () => {
        const p = loadPlugin({ storage: channelOn(), fetch: (_u, _i, n) => (n === 1 ? apiError(500) : apiOk("안녕")) });
        assert.deepEqual(await p.send(CHANNEL, { content: JA }), { body: { content: "안녕" } });
        assert.equal(p.calls.fetch.length, 2);

        const noRetry = loadPlugin({ storage: channelOn(), fetch: () => apiError(401) });
        await noRetry.send(CHANNEL, { content: JA });
        assert.equal(noRetry.calls.fetch.length, 1);
    });

    it("times out when the API never answers", async () => {
        const p = loadPlugin({ storage: channelOn(), fetch: () => new Promise(() => { }) });
        assert.equal(await p.send(CHANNEL, { content: JA }), false);
        assert.match(p.calls.toasts.at(-1), /タイムアウト/);
    });

    it("results over 2000 characters: first piece replaces the message, the rest are posted in order and not translated again", async () => {
        const line = "가".repeat(900) + ".";
        const ko = [line, line, line, line, line].join("\n"); // 4504 chars
        const p = loadPlugin({ storage: channelOn(), fetch: () => apiOk(ko) });
        const body = { content: JA, nonce: "1", message_reference: { message_id: "55" } };
        const res = await p.send(CHANNEL, body);
        assert.equal(res.body.content.length <= 2000, true);
        assert.deepEqual({ ...res.body, content: undefined }, { ...body, content: undefined }, "reply and other fields stay on the first piece");
        await tick(30);
        assert.equal(p.calls.posts.length, 2);
        const pieces = [res.body.content, ...p.calls.posts.map(x => x.body.content)];
        for (const piece of pieces) assert.ok(piece.length > 0 && piece.length <= 2000);
        assert.equal(pieces.join("\n"), ko);
        for (const post of p.calls.posts) {
            assert.equal(post.path, `/channels/${CHANNEL}/messages`);
            assert.deepEqual(Object.keys(post.body), ["content"]);
            assert.equal(post.hooked, undefined, "follow-ups bypass the translation hook");
        }
        assert.equal(p.calls.fetch.length, 1, "no extra translation for follow-ups");
        assert.equal(p.calls.toasts.length, 0);
    });

    it("a failing follow-up toasts how many pieces were not sent", async () => {
        const line = "가".repeat(900) + ".";
        const ko = [line, line, line, line, line, line, line, line].join("\n"); // 4 pieces
        const p = loadPlugin({ storage: channelOn(), fetch: () => apiOk(ko), post: (_p, _b, n) => (n === 1 ? { status: 200, body: {} } : { status: 500, body: {} }) });
        await p.send(CHANNEL, { content: JA });
        await tick(30);
        assert.equal(p.calls.posts.length, 2, "stops after the first failure");
        assert.match(p.calls.toasts.at(-1), /続き2件（全4件中）/);
    });

    it("a follow-up equal to a pending piece is not translated even if it looks Japanese", async () => {
        const piece = "가".repeat(1990) + " あ";
        const p = loadPlugin({ storage: channelOn(), fetch: () => apiOk(piece + "\n" + piece) });
        const res = await p.send(CHANNEL, { content: JA });
        await tick(30);
        assert.equal(p.calls.fetch.length, 1);
        assert.equal(p.calls.posts.length, 1);
        assert.equal(p.calls.posts[0].body.content, piece);
        assert.equal(res.body.content, piece);
    });

    it("long sources are translated in parallel chunks (max 4) and joined with the original separators", async () => {
        const para = "あ".repeat(299) + "。";
        const src = Array.from({ length: 6 }, () => para).join("\n\n");
        let inflight = 0, peak = 0;
        const p = loadPlugin({
            storage: channelOn(),
            fetch: async (_u, init) => {
                inflight++; peak = Math.max(peak, inflight);
                await tick(15);
                inflight--;
                const user = JSON.parse(init.body).messages[0].content;
                assert.ok(user.length < 700, "each call carries one chunk");
                return apiOk("한");
            }
        });
        const res = await p.send(CHANNEL, { content: src });
        assert.equal(p.calls.fetch.length, 6);
        assert.ok(peak > 1 && peak <= 4, `peak ${peak}`);
        assert.equal(res.body.content, ["한", "한", "한", "한", "한", "한"].join("\n\n"));
        for (const f of p.calls.fetch) assert.equal(JSON.parse(f.init.body).system[0].text, JSON.parse(p.calls.fetch[0].init.body).system[0].text);
    });

    it("one failing chunk fails the whole send", async () => {
        const para = "あ".repeat(299) + "。";
        const src = [para, para, para].join("\n");
        const p = loadPlugin({ storage: channelOn(), fetch: (_u, _i, n) => (n === 2 ? apiError(401) : apiOk("한")) });
        assert.equal(await p.send(CHANNEL, { content: src }), false);
        assert.match(p.calls.toasts.at(-1), /認証エラー/);
        assert.equal(p.calls.posts.length, 0);
    });

    it("sanitizes contaminated model output", async () => {
        const dirty = loadPlugin({ storage: channelOn(), fetch: () => apiOk("Wait, let me think about this.\n\n내일 같이 게임하자") });
        assert.deepEqual(await dirty.send(CHANNEL, { content: JA }), { body: { content: "내일 같이 게임하자" } });

        const rawJson = loadPlugin({ storage: channelOn(), fetch: () => apiOk({ raw: "Actually, the answer:\n\n{\"text\": \"안녕\"}\n\n내일 보자" }) });
        assert.deepEqual(await rawJson.send(CHANNEL, { content: JA }), { body: { content: "내일 보자" } });

        const nonJson = loadPlugin({ storage: channelOn(), fetch: () => apiOk({ raw: "Hmm. output only the Korean\n\n안녕" }) });
        assert.deepEqual(await nonJson.send(CHANNEL, { content: JA }), { body: { content: "안녕" } });
    });

    it("applies laughter / choseong post-processing like Vencord", async () => {
        const p = loadPlugin({ storage: channelOn(), fetch: () => apiOk("진짜? ㅋㅋ ㅇㅇ") });
        assert.deepEqual(await p.send(CHANNEL, { content: "まじ？いいよ" }), { body: { content: "진짜? 응" } });
    });

    it("builds the partner prompt and passes the glossary", async () => {
        const p = loadPlugin({
            storage: channelOn({ relations: { [CHANNEL]: "partner" }, genders: { [CHANNEL]: "female" } }),
            settings: { nameGlossary: "ウォニ=워니", customInstructions: "ゲームはVALORANT" },
            fetch: () => apiOk("워니야 안녕")
        });
        const res = await p.send(CHANNEL, { content: "ウォニ、おはよう" });
        assert.equal(res.body.content, "워니야 안녕");
        const sys = JSON.parse(p.calls.fetch[0].init.body).system[0].text;
        assert.match(sys, /romantic partner/);
        assert.match(sys, /ウォニ → 워니/);
        assert.match(sys, /VALORANT/);
    });
});

describe("context", () => {
    it("uses gateway-cached messages and fetches the page when the cache is short", async () => {
        const page = [
            { id: "1000000000000000102", channel_id: CHANNEL, content: "새 메시지", author: { id: OTHER, username: "u", global_name: "友達" }, timestamp: "2026-01-01T00:00:00Z" },
            { id: "1000000000000000101", channel_id: CHANNEL, content: "이전 메시지", author: { id: ME, username: "me" }, timestamp: "2026-01-01T00:00:00Z" }
        ];
        const p = loadPlugin({ storage: channelOn(), page, fetch: () => apiOk("안녕") });
        await p.send(CHANNEL, { content: JA });
        assert.equal(p.calls.gets.length, 1);
        assert.match(p.calls.gets[0], new RegExp(`^/channels/${CHANNEL}/messages\\?limit=10$`));
        let user = JSON.parse(p.calls.fetch[0].init.body).messages[0].content;
        assert.match(user, /<recent_conversation>\nme: 이전 메시지\n友達: 새 메시지\n<\/recent_conversation>/);

        // the page is cached: no second GET, and a gateway message is appended
        p.emit("messageCreate", { id: "1000000000000000103", channel_id: CHANNEL, content: "방금 온 메시지", author: { id: OTHER, username: "u", global_name: "友達" }, timestamp: "2026-01-01T00:00:00Z" });
        await p.send(CHANNEL, { content: JA });
        assert.equal(p.calls.gets.length, 1);
        user = JSON.parse(p.calls.fetch[1].init.body).messages[0].content;
        assert.match(user, /友達: 방금 온 메시지\n<\/recent_conversation>/);
    });

    it("contextMessages = 0 sends no context and no GET", async () => {
        const p = loadPlugin({ storage: channelOn(), settings: { contextMessages: 0 } });
        await p.send(CHANNEL, { content: JA });
        assert.equal(p.calls.gets.length, 0);
        assert.doesNotMatch(JSON.parse(p.calls.fetch[0].init.body).messages[0].content, /recent_conversation/);
    });
});

describe("incoming ko -> ja", () => {
    it("auto ON: accessory shows loading, translates with the accurate request, then redraws with the result", async () => {
        const p = loadPlugin({ storage: channelOn({ auto: [CHANNEL] }), fetch: () => apiOk("こんにちは、今日何してる？") });
        const msg = koMessage("1000000000000000201");
        const first = p.trAccessory.opts.render(p.ctx(msg));
        assert.equal(first, "翻訳中…");
        await tick();
        assert.equal(p.calls.fetch.length, 1);
        const b = JSON.parse(p.calls.fetch[0].init.body);
        assert.equal(b.model, "claude-sonnet-5-5"); // short message -> sonnet
        assert.equal(b.max_tokens, 16384);
        assert.equal(b.output_config.effort, "medium");
        assert.equal("thinking" in b, false);
        assert.equal(b.fallbacks, "default");
        assert.equal(p.calls.fetch[0].init.headers["anthropic-beta"], "server-side-fallback-2026-07-01");
        assert.match(b.system[0].text, /Korean Discord messages/);
        assert.ok(b.messages[0].content.includes(`<message>\n${msg.content}\n</message>`));

        assert.ok(p.trAccessory.updates.some(u => u[0] === msg.id), "update(messageId) called");
        const done = p.trAccessory.opts.render(p.ctx(msg));
        assert.equal(done.markup, true);
        assert.match(done.text, /^こんにちは、今日何してる？\n（日本語訳 · Sonnet）$/);
        // render does not ask the API again
        assert.equal(p.calls.fetch.length, 1);
    });

    it("long messages use Opus; receiveModel setting overrides", async () => {
        const p = loadPlugin({ storage: channelOn({ auto: [CHANNEL] }) });
        p.trAccessory.opts.render(p.ctx(koMessage("1000000000000000202", "안".repeat(45))));
        await tick();
        assert.equal(JSON.parse(p.calls.fetch[0].init.body).model, "claude-opus-5-5");

        const q = loadPlugin({ storage: channelOn({ auto: [CHANNEL] }), settings: { receiveModel: "claude-opus-5-5" } });
        q.trAccessory.opts.render(q.ctx(koMessage("1000000000000000203")));
        await tick();
        assert.equal(JSON.parse(q.calls.fetch[0].init.body).model, "claude-opus-5-5");
    });

    it("auto OFF: nothing is requested until 訳す is pressed; own / non-Hangul messages are ignored", async () => {
        const p = loadPlugin({ storage: channelOn() });
        const msg = koMessage("1000000000000000204");
        assert.equal(p.trAccessory.opts.render(p.ctx(msg)), null);
        assert.equal(p.calls.fetch.length, 0);
        assert.equal(p.trAccessory.opts.render(p.ctx(koMessage("1000000000000000205", "ただの日本語"))), null);

        const translate = p.registrations.actions.find(a => a.label === "訳す");
        assert.equal(translate.visible(p.ctx(msg)), true);
        assert.equal(translate.visible(p.ctx(koMessage("1000000000000000206", "hello"))), false);
        assert.equal(translate.visible(p.ctx(koMessage("1000000000000000207", "안녕", { author: { id: ME, username: "me" } }))), true);
        translate.onPress(p.ctx(msg));
        await tick();
        assert.equal(p.calls.fetch.length, 1);
        assert.match(p.trAccessory.opts.render(p.ctx(msg)).text, /日本語訳/);
        assert.equal(p.registrations.actions.find(a => a.label === "訳し直す").visible(p.ctx(msg)), true);
    });

    it("contaminated cached translations are skipped (not shown, re-requested)", async () => {
        const msg = koMessage("1000000000000000208");
        const entry = { hash: hashText(msg.content), text: '{"text": "汚染された訳"}', model: "claude-sonnet-5-5", relation: "friend", gender: "unknown" };
        const p = loadPlugin({ storage: { ...channelOn({ auto: [CHANNEL] }), "cache:tr": [[msg.id, entry]] }, fetch: () => apiOk("きれいな訳") });
        assert.equal(p.trAccessory.opts.render(p.ctx(msg)), "翻訳中…");
        await tick();
        assert.equal(p.calls.fetch.length, 1);
        assert.match(p.trAccessory.opts.render(p.ctx(msg)).text, /^きれいな訳/);
    });

    it("a clean cached translation is shown without any API call; hiding it works", async () => {
        const msg = koMessage("1000000000000000209");
        const entry = { hash: hashText(msg.content), text: "保存済みの訳", model: "claude-opus-5-5", relation: "friend", gender: "unknown" };
        const p = loadPlugin({ storage: { ...channelOn({ auto: [CHANNEL] }), "cache:tr": [[msg.id, entry]] } });
        assert.match(p.trAccessory.opts.render(p.ctx(msg)).text, /^保存済みの訳\n（日本語訳 · Opus）/);
        assert.equal(p.calls.fetch.length, 0);
        p.registrations.actions.find(a => a.label === "訳を隠す").onPress(p.ctx(msg));
        assert.equal(p.trAccessory.opts.render(p.ctx(msg)), null);
    });

    it("errors are shown in the accessory", async () => {
        const p = loadPlugin({ storage: channelOn({ auto: [CHANNEL] }), fetch: () => apiError(401) });
        const msg = koMessage("1000000000000000210");
        p.trAccessory.opts.render(p.ctx(msg));
        await tick();
        const r = p.trAccessory.opts.render(p.ctx(msg));
        assert.match(r.text, /翻訳エラー: APIキーが無効/);
    });

    it("explanation uses the explain prompt and shows under the message", async () => {
        const p = loadPlugin({ storage: channelOn(), fetch: () => apiOk("・ㅋㅋ：笑い") });
        const msg = koMessage("1000000000000000211");
        p.registrations.actions.find(a => a.label === "解説").onPress(p.ctx(msg));
        await tick();
        assert.match(JSON.parse(p.calls.fetch[0].init.body).system[0].text, /You explain Korean chat messages/);
        assert.match(p.exAccessory.opts.render(p.ctx(msg)).text, /^・ㅋㅋ：笑い\n（解説 · Sonnet）/);
    });

    it("own translated message shows the Japanese original; setting turns it off", async () => {
        const p = loadPlugin({ storage: channelOn(), fetch: () => apiOk("내일 같이 게임하자") });
        await p.send(CHANNEL, { content: JA });
        const own = koMessage("1000000000000000212", "내일 같이 게임하자", { author: { id: ME, username: "me" } });
        assert.equal(p.trAccessory.opts.render(p.ctx(own)), `（${JA}）`);
        assert.equal(p.registrations.actions.find(a => a.label === "元の日本語を見る").visible(p.ctx(own)), true);

        const off = loadPlugin({ storage: channelOn(), settings: { showOriginalOnOwn: false } });
        await off.send(CHANNEL, { content: JA });
        assert.equal(off.trAccessory.opts.render(off.ctx(own)), null);
    });

    it("auto channel: own Korean message without a stored original is auto-translated; with a stored original it is not", async () => {
        const own = koMessage("1000000000000000216", "내일 같이 게임하자", { author: { id: ME, username: "me" } });
        const p = loadPlugin({ storage: channelOn({ auto: [CHANNEL] }), fetch: () => apiOk("明日一緒にゲームしよう") });
        assert.equal(p.trAccessory.opts.render(p.ctx(own)), "翻訳中…");
        await tick();
        assert.equal(p.calls.fetch.length, 1);
        assert.match(p.trAccessory.opts.render(p.ctx(own)).text, /^明日一緒にゲームしよう\n（日本語訳/);

        const q = loadPlugin({ storage: channelOn({ auto: [CHANNEL] }), fetch: () => apiOk("내일 같이 게임하자") });
        await q.send(CHANNEL, { content: JA });
        const before = q.calls.fetch.length;
        const own2 = koMessage("1000000000000000217", "내일 같이 게임하자", { author: { id: ME, username: "me" } });
        assert.equal(q.trAccessory.opts.render(q.ctx(own2)), `（${JA}）`);
        await tick();
        assert.equal(q.calls.fetch.length, before);

        // original stored but shown-original setting off: still no API call
        const r = loadPlugin({ storage: channelOn({ auto: [CHANNEL] }), settings: { showOriginalOnOwn: false }, fetch: () => apiOk("내일 같이 게임하자") });
        await r.send(CHANNEL, { content: JA });
        const before2 = r.calls.fetch.length;
        assert.equal(r.trAccessory.opts.render(r.ctx(own2)), null);
        await tick();
        assert.equal(r.calls.fetch.length, before2);
    });

    it("double-click toggles the explanation of a Korean message; other messages pass through", async () => {
        const p = loadPlugin({ storage: channelOn(), fetch: () => apiOk("解説テキスト") });
        const reg = p.registrations.events.find(e => e.event === "rowDoubleTap");
        assert.ok(reg);
        assert.equal(reg.options.intercept, true);
        const msg = koMessage("1000000000000000218");
        const ev = m => ({ node: 0, event: "rowDoubleTap", messageId: m.id, channelId: null, message: m });
        assert.notEqual(reg.handler(ev(msg)), false);
        await tick();
        assert.equal(p.calls.fetch.length, 1);
        assert.match(p.exAccessory.opts.render(p.ctx(msg)).text, /解説テキスト/);
        reg.handler(ev(msg));
        await tick();
        assert.equal(p.exAccessory.opts.render(p.ctx(msg)), null);
        reg.handler(ev(msg));
        await tick();
        assert.equal(p.calls.fetch.length, 1); // cached
        assert.match(p.exAccessory.opts.render(p.ctx(msg)).text, /解説テキスト/);

        const ja = koMessage("1000000000000000219", "ただの日本語");
        assert.equal(reg.handler(ev(ja)), false);
        await tick();
        assert.equal(p.calls.fetch.length, 1);
        // own Korean messages work too
        const own = koMessage("1000000000000000220", "내일 같이 게임하자", { author: { id: ME, username: "me" } });
        assert.notEqual(reg.handler(ev(own)), false);
        await tick();
        assert.equal(p.calls.fetch.length, 2);
    });

    it("own Korean message: 訳す / 解説 work on demand, original stays above the translation", async () => {
        const own = koMessage("1000000000000000214", "내일 같이 게임하자", { author: { id: ME, username: "me" } });
        const p = loadPlugin({ storage: channelOn(), fetch: () => apiOk("明日一緒にゲームしよう") });
        assert.equal(p.trAccessory.opts.render(p.ctx(own)), null);
        await tick();
        assert.equal(p.calls.fetch.length, 0);

        const tr = p.registrations.actions.find(a => a.label === "訳す");
        const ex = p.registrations.actions.find(a => a.label === "解説");
        assert.equal(tr.visible(p.ctx(own)), true);
        assert.equal(ex.visible(p.ctx(own)), true);
        await tr.onPress(p.ctx(own));
        await tick();
        assert.equal(p.calls.fetch.length, 1);
        assert.match(p.trAccessory.opts.render(p.ctx(own)).text, /^明日一緒にゲームしよう\n（日本語訳/);
        await ex.onPress(p.ctx(own));
        await tick();
        assert.equal(p.calls.fetch.length, 2);
        assert.match(p.exAccessory.opts.render(p.ctx(own)).text, /解説/);
    });

    it("own message with a stored original also shows the translation after 訳す", async () => {
        const p = loadPlugin({ storage: channelOn(), fetch: () => apiOk("내일 같이 게임하자") });
        await p.send(CHANNEL, { content: JA });
        const own = koMessage("1000000000000000215", "내일 같이 게임하자", { author: { id: ME, username: "me" } });
        assert.equal(p.trAccessory.opts.render(p.ctx(own)), `（${JA}）`);
        await p.registrations.actions.find(a => a.label === "訳す").onPress(p.ctx(own));
        await tick();
        const out = p.trAccessory.opts.render(p.ctx(own));
        assert.ok(out.text.startsWith(`（${JA}）\n`), out.text);
        assert.match(out.text, /日本語訳/);
    });
});

describe("composer button and menus", () => {
    it("pressing the button opens the menu; toggling updates the tint and storage", async () => {
        const p = loadPlugin({ choose: (_o, n) => (n === 1 ? 0 : -1) });
        const { opts, updates } = p.registrations.composer;
        opts.onPress({ channelId: CHANNEL, currentUserId: ME, reply: () => "" });
        await tick();
        assert.equal(p.calls.chooses.length, 1);
        assert.match(p.calls.chooses[0].title, /JaKoChat: OFF/);
        assert.deepEqual(plain(updates.at(-1)), { tint: 0xff5865f2 });
        assert.deepEqual(plain(p.store.get("state").enabled), [CHANNEL]);
        // the hook now translates in that channel
        assert.ok(await p.send(CHANNEL, { content: JA }));

        const q = loadPlugin({ storage: channelOn(), choose: (_o, n) => (n === 1 ? 0 : -1) });
        q.registrations.composer.opts.onPress({ channelId: CHANNEL, currentUserId: ME, reply: () => "" });
        await tick();
        assert.deepEqual(plain(q.registrations.composer.updates.at(-1)), { tint: null });
        assert.deepEqual(plain(q.store.get("state").enabled), []);
    });

    it("menu has relation / gender / auto rows and 'ログを見る' only when logging is on", async () => {
        const p = loadPlugin({ choose: () => -1 });
        p.registrations.composer.opts.onPress({ channelId: CHANNEL, currentUserId: ME, reply: () => "" });
        await tick();
        const labels = p.calls.chooses[0].options;
        assert.equal(labels.length, 5);
        assert.equal(labels.at(-1), "別の会話を選ぶ…");
        assert.ok(labels.some(l => l.includes("自動翻訳")));
        assert.ok(labels.some(l => l.includes("相手との関係")));
        assert.ok(labels.some(l => l.includes("相手の性別")));

        const q = loadPlugin({ settings: { logConversations: true }, choose: () => -1 });
        q.registrations.composer.opts.onPress({ channelId: CHANNEL, currentUserId: ME, reply: () => "" });
        await tick();
        assert.equal(q.calls.chooses[0].options.at(-2), "ログを見る");
    });

    it("the channel context-menu action toggles state and relabels", () => {
        const p = loadPlugin();
        const a = p.registrations.menuActions[0];
        const menuCtx = { target: "channel", id: CHANNEL, channelId: CHANNEL, currentUserId: ME };
        assert.equal(a.relabel(menuCtx).length, a.children.length);
        assert.match(a.relabel(menuCtx)[0], /OFF/);
        a.children[0].onPress(menuCtx); // translation ON
        a.children[1].onPress(menuCtx); // auto ON
        a.children[3].onPress(menuCtx); // relation: partner
        a.children[4].onPress(menuCtx); // gender: female
        assert.deepEqual(plain(p.store.get("state")), { enabled: [CHANNEL], auto: [CHANNEL], relations: { [CHANNEL]: "partner" }, genders: { [CHANNEL]: "female" } });
        assert.match(a.relabel(menuCtx)[0], /ON/);
        assert.equal(p.registrations.composer.updates.at(-1).tint, 0xff5865f2);
    });

    it("composer press with channelId null falls back to the last viewed channel (DMs)", async () => {
        const X = "1000000000000000555";
        const p = loadPlugin({ choose: (_o, n) => (n === 1 ? 0 : -1) });
        const msg = koMessage("1000000000000000501", "안녕", { channel_id: X });
        p.emit("messageCreate", msg);
        p.trAccessory.opts.render(p.ctx(msg, { channelId: null }));
        p.registrations.composer.opts.onPress({ channelId: null, currentUserId: ME, reply: () => "" });
        await tick();
        assert.equal(p.calls.chooses.length, 1);
        assert.match(p.calls.chooses[0].title, /JaKoChat: OFF/);
        assert.ok(p.calls.chooses[0].title.includes("テスター"));
        assert.deepEqual(plain(p.store.get("state").enabled), [X]);
        assert.equal(p.registrations.composer.updates.at(-1).tint, 0xff5865f2);
    });

    it("title falls back to the last 4 digits when no partner name is cached", async () => {
        const X = "1000000000000001234";
        const p = loadPlugin({ choose: () => -1 });
        p.trAccessory.opts.render(p.ctx(koMessage("1000000000000000502", "안녕", { channel_id: X }), { channelId: null }));
        p.registrations.composer.opts.onPress({ channelId: null, currentUserId: ME, reply: () => "" });
        await tick();
        assert.ok(p.calls.chooses[0].title.endsWith("…1234"));
    });

    it("composer press with channelId null and nothing viewed shows the toast", async () => {
        const p = loadPlugin({ choose: () => -1 });
        p.registrations.composer.opts.onPress({ channelId: null, currentUserId: ME, reply: () => "" });
        await tick();
        assert.equal(p.calls.chooses.length, 0);
        assert.match(p.calls.toasts.at(-1), /チャンネルを開いてから/);
    });

    it("the tint follows the open channel when a message of it is drawn", () => {
        const p = loadPlugin({ storage: channelOn() });
        p.trAccessory.opts.render(p.ctx(koMessage("1000000000000000301", "hello")));
        assert.equal(p.registrations.composer.updates.at(-1).tint, 0xff5865f2);
    });
});

describe("desktop Phoenix contexts (messageId only, read from Phoenix's cache)", () => {
    const pad = id => id.padStart(20, "0");
    /** A stub of phoenix.stores.sql over the cache tables. */
    function fakeStore({ messages = [], channels = [], users = [] } = {}) {
        return (query, args) => {
            const [a] = args;
            if (/from messages where k like \? limit 1/.test(query)) {
                const m = messages.find(x => a === `%:${pad(x.id)}`);
                return m ? [{ v: JSON.stringify(m) }] : [];
            }
            if (/from messages where k like \? order by k desc/.test(query)) {
                const ch = a.split(":")[0];
                return messages.filter(x => pad(x.channel_id) === ch).reverse().map(x => ({ v: JSON.stringify(x) }));
            }
            if (/from channels where k like/.test(query)) {
                const c = channels.find(x => a === `%:${pad(x.id)}`);
                return c ? [{ v: JSON.stringify(c) }] : [];
            }
            if (/from users where k = \?/.test(query)) {
                const u = users.find(x => a === pad(x.id));
                return u ? [{ v: JSON.stringify(u) }] : [];
            }
            return [];
        };
    }
    const DM = "1000000000000000800";
    const dmRow = { id: DM, type: 1, recipients: [], recipient_ids: [OTHER] };
    const otherUser = { id: OTHER, username: "tester", global_name: "テスター" };

    it("an accessory render with only messageId loads the message and shows its cached translation", async () => {
        const msg = koMessage("1000000000000000601", "안녕 오늘 뭐해?", { channel_id: DM });
        const entry = { hash: hashText(msg.content), text: "保存済みの訳", model: "claude-opus-5-5", relation: "friend", gender: "unknown" };
        const p = loadPlugin({ storage: { "cache:tr": [[msg.id, entry]] }, sql: fakeStore({ messages: [msg] }) });
        const r = p.trAccessory.opts.render(p.desktopCtx(msg));
        assert.equal(typeof r.then, "function");
        const out = await r;
        assert.match(out.text, /^保存済みの訳\n（日本語訳 · Opus）/);
        assert.equal(p.calls.sql[0].args[0], `%:${pad(msg.id)}`);
        // loaded once; the second draw is synchronous from memory
        const again = p.trAccessory.opts.render(p.desktopCtx(msg));
        assert.equal(typeof again.then, "undefined");
        assert.match(again.text, /保存済みの訳/);
        assert.equal(p.calls.sql.filter(s => /from messages/.test(s.query)).length, 1);
    });

    it("messages from before Discord started are auto-translated in an auto channel", async () => {
        const msg = koMessage("1000000000000000602", "안녕 오늘 뭐해?", { channel_id: DM });
        const p = loadPlugin({ storage: channelOn({ auto: [DM] }), sql: fakeStore({ messages: [msg] }), fetch: () => apiOk("こんにちは") });
        assert.equal(await p.trAccessory.opts.render(p.desktopCtx(msg)), "翻訳中…");
        await tick();
        assert.equal(p.calls.fetch.length, 1);
        assert.match((await p.trAccessory.opts.render(p.desktopCtx(msg))).text, /^こんにちは/);
        // the explanation accessory resolves the same message
        assert.equal(await p.exAccessory.opts.render(p.desktopCtx(msg)), null);
    });

    it("a message missing from the store renders nothing; a gateway message is found without a query", async () => {
        const p = loadPlugin({ sql: fakeStore() });
        assert.equal(await p.trAccessory.opts.render({ messageId: "999", channelId: null, currentUserId: null, reply: () => "" }), null);
        const live = koMessage("1000000000000000603", "안녕");
        p.emit("messageCreate", live);
        const before = p.calls.sql.length;
        assert.equal(await p.trAccessory.opts.render(p.desktopCtx(live)), null); // auto off, nothing cached
        assert.equal(p.calls.sql.length, before);
    });

    it("isOwn uses discord.me() when ctx.currentUserId is null", async () => {
        const mine = koMessage("1000000000000000604", "내일 같이 게임하자", { channel_id: DM, author: { id: ME, username: "me" } });
        const p = loadPlugin({ storage: channelOn({ auto: [DM] }), sql: fakeStore({ messages: [mine] }), fetch: () => apiOk("x") });
        // own (found via discord.me()) without a stored original is auto-translated
        assert.equal(await p.trAccessory.opts.render(p.desktopCtx(mine)), "翻訳中…");
        await tick();
        assert.equal(p.calls.fetch.length, 1);
        assert.ok(p.calls.me >= 1);
        const action = p.registrations.actions.find(a => a.label === "訳す");
        assert.equal(action.visible({ ...p.ctx(mine), currentUserId: null }), true);
    });

    it("account switch refreshes the user id", async () => {
        const msg = koMessage("1000000000000000605", "안녕", { channel_id: DM, author: { id: OTHER, username: "o" } });
        const p = loadPlugin({ sql: fakeStore({ messages: [msg] }), me: { id: ME } });
        await tick();
        p.accountSwitch[0](OTHER);
        const action = p.registrations.actions.find(a => a.label === "訳す");
        assert.equal(action.visible({ ...p.ctx(msg), currentUserId: null }), true); // own messages qualify too
    });

    it("composer press after such a render opens the menu for that channel, labelled from the channels row", async () => {
        const msg = koMessage("1000000000000000606", "안녕", { channel_id: DM });
        const p = loadPlugin({
            sql: fakeStore({ messages: [msg], channels: [dmRow], users: [otherUser] }),
            choose: (_o, n) => (n === 1 ? 0 : -1)
        });
        await p.trAccessory.opts.render(p.desktopCtx(msg));
        p.registrations.composer.opts.onPress({ channelId: null, currentUserId: null, reply: () => "" });
        await tick(30);
        assert.equal(p.calls.chooses.length, 1);
        assert.match(p.calls.chooses[0].title, /JaKoChat: OFF/);
        assert.ok(p.calls.chooses[0].title.endsWith("— テスター"), p.calls.chooses[0].title);
        assert.deepEqual(plain(p.store.get("state").enabled), [DM]);
        assert.equal(p.registrations.composer.updates.at(-1).tint, 0xff5865f2);
    });

    it("labels: guild channel -> #name, group DM -> name, fallback -> last 4 digits", async () => {
        const G = "1000000000000000811", GDM = "1000000000000000812", NONE = "1000000000000009999";
        const mk = (id, ch) => koMessage(id, "안녕", { channel_id: ch });
        const m1 = mk("1000000000000000701", G), m2 = mk("1000000000000000702", GDM), m3 = mk("1000000000000000703", NONE);
        const p = loadPlugin({
            sql: fakeStore({
                messages: [m1, m2, { ...m3, author: { id: ME, username: "me" } }],
                channels: [{ id: G, type: 0, guild_id: "5", name: "general" }, { id: GDM, type: 3, name: "ゲーム部", recipients: [], recipient_ids: [OTHER] }]
            }),
            choose: () => -1
        });
        for (const m of [m1, m2, m3]) {
            await p.trAccessory.opts.render(p.desktopCtx(m));
            p.registrations.composer.opts.onPress({ channelId: null, currentUserId: null, reply: () => "" });
            await tick(30);
        }
        assert.deepEqual(p.calls.chooses.map(c => c.title.split("— ")[1]), ["#general", "ゲーム部", "…9999"]);
    });

    it("the typing request updates the last viewed channel and passes through", async () => {
        const X = "1000000000000000555", Y = "1000000000000000556";
        const p = loadPlugin({ choose: () => -1 });
        assert.equal(await p.typing(X), undefined);
        p.registrations.composer.opts.onPress({ channelId: null, currentUserId: ME, reply: () => "" });
        await tick(30);
        assert.ok(p.calls.chooses[0].title.endsWith("…0555"));
        await p.typing(Y);
        p.registrations.composer.opts.onPress({ channelId: null, currentUserId: ME, reply: () => "" });
        await tick(30);
        assert.ok(p.calls.chooses[1].title.endsWith("…0556"));
        assert.deepEqual(p.typingHook.filter && plain(p.typingHook.filter), { method: "POST", pathPrefix: "/channels/", pathSuffix: "/typing" });
    });

    it("「別の会話を選ぶ…」 lists recent channels (max 8, distinct, newest first) and opens the picked one", async () => {
        const ids = Array.from({ length: 10 }, (_, i) => `100000000000000${String(1000 + i)}`);
        const answers = [];
        const p = loadPlugin({
            choose: (o, n) => {
                answers.push(o.title);
                if (n === 1) return o.options.length - 1; // 別の会話を選ぶ…
                if (n === 2) return 2; // third newest
                if (n === 3) return 0; // toggle ON for the picked channel
                return -1;
            }
        });
        for (const id of ids) await p.typing(id);
        await p.typing(ids[9]); // repeated: still distinct
        p.registrations.composer.opts.onPress({ channelId: null, currentUserId: ME, reply: () => "" });
        await tick(60);
        assert.equal(p.calls.chooses.length, 3);
        assert.ok(p.calls.chooses[0].title.endsWith("…1009"));
        const list = p.calls.chooses[1];
        assert.equal(list.options.length, 8);
        assert.deepEqual(plain(list.options), [9, 8, 7, 6, 5, 4, 3, 2].map(i => `…${String(1000 + i).slice(-4)}`));
        // the picked channel (third newest = ids[7]) got its own menu and toggle
        assert.ok(p.calls.chooses[2].title.endsWith("…1007"));
        assert.deepEqual(plain(p.store.get("state").enabled), [ids[7]]);
    });

    it("no channel known: toast; recent list empty -> no picker", async () => {
        const p = loadPlugin({ choose: () => -1 });
        p.registrations.composer.opts.onPress({ channelId: null, currentUserId: null, reply: () => "" });
        await tick();
        assert.equal(p.calls.chooses.length, 0);
        assert.match(p.calls.toasts.at(-1), /チャンネルを開いてから/);
    });

    it("message actions note the channel too (ctx.message)", async () => {
        const msg = koMessage("1000000000000000607", "안녕", { channel_id: "1000000000000000777" });
        const p = loadPlugin({ choose: () => -1 });
        p.registrations.actions.find(a => a.label === "訳す").onPress({ messageId: msg.id, channelId: null, currentUserId: ME, message: msg, reply: () => "" });
        p.registrations.composer.opts.onPress({ channelId: null, currentUserId: ME, reply: () => "" });
        await tick(30);
        assert.ok(p.calls.chooses[0].title.endsWith("…0777") || p.calls.chooses[0].title.includes("テスター"));
    });

    /** fakeStore plus a mutable meta table. */
    function withMeta(meta, base = fakeStore()) {
        return (query, args) => {
            if (/from meta where k = \?/.test(query)) {
                const v = meta[args[0]];
                return v === undefined ? [] : [{ v: JSON.stringify(v) }];
            }
            return base(query, args);
        };
    }
    const selected = id => ({ guild_id: null, channel_id: id, favorites: false });

    it("KO press uses meta.selected even when lastViewed points elsewhere", async () => {
        const X = "1000000000000000555";
        const meta = { selected: selected(DM) };
        const p = loadPlugin({ sql: withMeta(meta, fakeStore({ channels: [dmRow], users: [otherUser] })), choose: (_o, n) => (n === 1 ? 0 : -1) });
        await p.typing(X); // lastViewed = X
        p.registrations.composer.opts.onPress({ channelId: null, currentUserId: ME, reply: () => "" });
        await tick(30);
        assert.equal(p.calls.chooses.length, 1);
        assert.ok(p.calls.chooses[0].title.endsWith("— テスター"), p.calls.chooses[0].title);
        assert.deepEqual(plain(p.store.get("state").enabled), [DM]);
        // still reachable through 別の会話を選ぶ…
        assert.equal(p.calls.chooses[0].options.at(-1), "別の会話を選ぶ…");
    });

    it("KO press falls back to lastViewed when meta.selected is missing", async () => {
        const X = "1000000000000000555";
        const p = loadPlugin({ sql: withMeta({}), choose: () => -1 });
        await p.typing(X);
        p.registrations.composer.opts.onPress({ channelId: null, currentUserId: ME, reply: () => "" });
        await tick(30);
        assert.ok(p.calls.chooses[0].title.endsWith("…0555"));
    });

    it("the tint loop follows meta.selected changes and stops on unload", async () => {
        const A = "1000000000000000801", B = "1000000000000000802";
        const meta = { selected: selected(A) };
        const p = loadPlugin({ storage: channelOn({ enabled: [A] }), sql: withMeta(meta) });
        const { updates } = p.registrations.composer;
        await p.tintTick();
        assert.deepEqual(plain(updates.at(-1)), { tint: 0xff5865f2 });
        meta.selected = selected(B);
        await p.tintTick();
        assert.deepEqual(plain(updates.at(-1)), { tint: null });
        const n = updates.length;
        await p.tintTick(); // unchanged: no update
        assert.equal(updates.length, n);
        // the recent list got both channels
        meta.selected = { channel_id: null };
        p.registrations.composer.opts.onPress({ channelId: null, currentUserId: ME, reply: () => "" });
        await tick(30);
        assert.ok(p.calls.chooses[0].title.endsWith("…0802"));
        p.registrations.onUnload[0]();
        const sqlBefore = p.calls.sql.length;
        await p.tintTick();
        assert.equal(p.calls.sql.length, sqlBefore);
    });

    it("meId falls back to meta.me when discord.me() gives nothing", async () => {
        const mine = koMessage("1000000000000000610", "내일 같이 게임하자", { channel_id: DM, author: { id: ME, username: "me" } });
        const p = loadPlugin({ me: null, sql: withMeta({ me: { id: ME } }, fakeStore({ messages: [mine] })), fetch: () => apiOk("x") });
        await tick(20);
        const action = p.registrations.actions.find(a => a.label === "訳す");
        assert.equal(action.visible({ ...p.ctx(mine), currentUserId: null }), true);
    });

    it("訳す / 解説 are visible when the message cannot be resolved, and onPress resolves it via the store", async () => {
        const msg = koMessage("1000000000000000611", "안녕 오늘 뭐해?", { channel_id: DM });
        const p = loadPlugin({ sql: fakeStore({ messages: [msg] }), fetch: () => apiOk("こんにちは") });
        const tr = p.registrations.actions.find(a => a.label === "訳す");
        const ex = p.registrations.actions.find(a => a.label === "解説");
        const ctx = { messageId: msg.id, channelId: null, currentUserId: ME, message: null, reply: () => "" };
        assert.equal(tr.visible(ctx), true);
        assert.equal(ex.visible(ctx), true);
        // rows that need a known translation stay hidden
        for (const label of ["訳し直す", "訳を隠す", "変な訳として記録"]) {
            assert.equal(p.registrations.actions.find(a => a.label === label).visible(ctx), false, label);
        }
        await tr.onPress(ctx);
        await tick(20);
        assert.equal(p.calls.fetch.length, 1);
        assert.equal(p.calls.toasts.length, 0);
        // own messages qualify as well
        const own = { ...ctx, currentUserId: msg.author.id };
        assert.equal(tr.visible(own), true);
    });

    it("訳す on a non-Korean (or missing) message toasts and does not call the API", async () => {
        const ja = koMessage("1000000000000000612", "こんにちは", { channel_id: DM });
        const own = koMessage("1000000000000000613", "こんにちは", { channel_id: DM, author: { id: ME, username: "me" } });
        const p = loadPlugin({ sql: fakeStore({ messages: [ja, own] }) });
        const tr = p.registrations.actions.find(a => a.label === "訳す");
        const ex = p.registrations.actions.find(a => a.label === "解説");
        const mk = m => ({ messageId: m.id, channelId: null, currentUserId: ME, message: null, reply: () => "" });
        await tr.onPress(mk(ja));
        await ex.onPress(mk(own));
        await tr.onPress({ ...mk(ja), messageId: "999" });
        assert.deepEqual(plain(p.calls.toasts), Array(3).fill("韓国語のメッセージではありません"));
        await tick(20);
        assert.equal(p.calls.fetch.length, 0);
    });
});

describe("logging", () => {
    it("is off by default: nothing is stored", async () => {
        const p = loadPlugin({ storage: channelOn({ auto: [CHANNEL] }) });
        p.trAccessory.opts.render(p.ctx(koMessage("1000000000000000401")));
        await tick();
        assert.equal([...p.store.keys()].some(k => k.startsWith("log:")), false);
    });

    it("on: writes the Vencord line format under log:YYYY-MM; bad-translation report; sheet with copy", async () => {
        const p = loadPlugin({ storage: channelOn({ auto: [CHANNEL] }), settings: { logConversations: true }, sheet: () => 0 });
        const msg = koMessage("1000000000000000402");
        p.trAccessory.opts.render(p.ctx(msg));
        await tick();
        const key = [...p.store.keys()].find(k => /^log:\d{4}-\d{2}$/.test(k));
        assert.ok(key);
        let lines = p.store.get(key);
        const r = JSON.parse(lines[0]);
        assert.equal(r.type, "result");
        assert.equal(r.kind, "tr");
        assert.equal(r.trigger, "auto");
        assert.equal(r.messageId, msg.id);
        assert.equal(r.original, msg.content);
        assert.equal(r.ok, true);
        assert.match(r.buildVersion, /^phoenix-/);

        const bad = p.registrations.actions.find(a => a.label === "変な訳として記録");
        assert.equal(bad.visible(p.ctx(msg)), true);
        bad.onPress(p.ctx(msg));
        await tick();
        lines = p.store.get(key);
        assert.equal(JSON.parse(lines[1]).type, "feedback");
        bad.onPress(p.ctx(msg)); // only once
        await tick();
        assert.equal(p.store.get(key).length, 2);

        await p.registrations.schema.viewLog.onPress();
        await tick();
        assert.equal(p.calls.sheets.length, 1);
        assert.equal(p.calls.sheets[0].text.split("\n").length, 2);
        assert.equal(p.calls.copies.length, 1);
    });

    it("caps the stored lines", async () => {
        const old = Array.from({ length: 3000 }, (_, i) => JSON.stringify({ i }));
        const p = loadPlugin({ storage: { ...channelOn({ auto: [CHANNEL] }), "log:2020-01": old }, settings: { logConversations: true } });
        p.trAccessory.opts.render(p.ctx(koMessage("1000000000000000403")));
        await tick();
        const total = [...p.store.keys()].filter(k => k.startsWith("log:")).reduce((n, k) => n + p.store.get(k).length, 0);
        assert.equal(total, 3000);
        assert.equal(p.store.get("log:2020-01").length, 2999 - 0);
    });
});

describe("secrets", () => {
    it("the API key never appears in logs, toasts, console, storage or the sheet", async () => {
        const p = loadPlugin({
            storage: channelOn({ auto: [CHANNEL] }),
            settings: { logConversations: true },
            fetch: (_u, _i, n) => (n % 3 === 0 ? apiError(401, "invalid x-api-key") : apiOk("번역"))
        });
        await p.send(CHANNEL, { content: JA });
        await p.send(CHANNEL, { content: JA });
        await p.send(CHANNEL, { content: JA });
        p.trAccessory.opts.render(p.ctx(koMessage("1000000000000000501")));
        await tick();
        p.registrations.onUnload[0]();
        const dump = JSON.stringify([p.calls.logs, p.calls.toasts, p.consoleCalls, [...p.store.entries()], p.calls.sheets, p.calls.copies]);
        assert.equal(dump.includes(API_KEY), false);
        assert.equal(dump.includes("FAKEKEY"), false);
        // and it is only sent in the request header
        assert.ok(p.calls.fetch.every(f => f.init.headers["x-api-key"] === API_KEY && !f.init.body.includes(API_KEY)));
    });

    it("unload flushes pending writes and tears down", async () => {
        const p = loadPlugin({ storage: channelOn() });
        await p.send(CHANNEL, { content: JA });
        p.registrations.onUnload[0]();
        assert.ok(p.store.has("originals"));
    });
});
