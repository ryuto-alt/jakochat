import assert from "node:assert/strict";
import { buildExplainSystem, buildJaToKoSystem, buildKoToJaSystem } from "./prompts.ts";
import { parseGlossary, applyGlossaryJa, fixGlossaryKo, fixGlossaryJa, makePrefetchKey, prefetchKeyMatches, throttleReady, countTextLength, hasLaughter, hashText, pickReceiveModel, replaceChoseongReplies, stripAddedLaughter, stripAddedTilde, stripNonText, sanitizeOutput, looksContaminated, shouldLog, logFileName, buildResultLine, buildFeedbackLine, feedbackKey, splitText, splitForSend, mapLimit, translateInChunks, scaledTimeoutMs, LONG_SPLIT_CHARS, MESSAGE_LIMIT } from "./utils.ts";
const a = n => "가".repeat(n);
const pick = n => pickReceiveModel(countTextLength(a(n)), 40);
for (const n of [0, 1, 9, 10, 39]) assert.equal(pick(n), "claude-sonnet-5-5");
assert.equal(pick(40), "claude-opus-5-5");
assert.equal(countTextLength("안녕 https://example.com/aaaa <@123> <:x:456> :smile: 😀👍🏽 `code` ```a\nb```"), 2);
assert.equal(countTextLength("😀😀😀"), 0);
assert.equal(countTextLength("𠮷가"), 2);
assert.equal(pickReceiveModel(countTextLength(a(9) + "https://x.y/" + "z".repeat(500) + "😀<@1>"), 40), "claude-sonnet-5-5");
assert.equal(hashText("abc"), hashText("abc"));
assert.notEqual(hashText("abc"), hashText("abd"));
const pk = makePrefetchKey("m", "sys", "usr");
assert.equal(prefetchKeyMatches(pk, makePrefetchKey("m", "sys", "usr")), true);
assert.equal(prefetchKeyMatches(pk, makePrefetchKey("m2", "sys", "usr")), false);
assert.equal(prefetchKeyMatches(pk, makePrefetchKey("m", "sys2", "usr")), false);
assert.equal(prefetchKeyMatches(pk, makePrefetchKey("m", "sys", "usr2")), false);
assert.equal(prefetchKeyMatches(makePrefetchKey("m", "a", "bc"), makePrefetchKey("m", "ab", "c")), false);
assert.equal(prefetchKeyMatches(pk, { hash: pk.hash, full: pk.full + "x" }), false);
assert.equal(prefetchKeyMatches(undefined, pk), false);
assert.equal(throttleReady(1000, undefined, 20000), true);
assert.equal(throttleReady(19999, 0, 20000), false);
assert.equal(throttleReady(20000, 0, 20000), true);
assert.equal(hasLaughter("やっぱり不自然かなｗ"), true);
assert.equal(hasLaughter("www"), true);
assert.equal(hasLaughter("それは草"), true);
assert.equal(hasLaughter("window"), false);
assert.equal(hasLaughter("Wow"), false);
assert.equal(hasLaughter("めっちゃ上手やん"), false);
assert.equal(hasLaughter("勝手に笑笑をつけないで"), true);
assert.equal(hasLaughter("https://www.example.com すごい"), false);
assert.equal(stripAddedLaughter("엄청 빠르네 ㅋㅋ"), "엄청 빠르네");
assert.equal(stripAddedLaughter("ㅋㅋ 진짜? ㅎㅎ 맞아"), "진짜? 맞아");
assert.equal(stripAddedLaughter("안녕\n좋아 ㅋㅋㅋ\n응"), "안녕\n좋아\n응");
assert.equal(stripAddedLaughter("ㅎㅇ"), "ㅎㅇ");
assert.equal(stripAddedLaughter("안녕"), "안녕");
assert.equal(stripAddedLaughter("a  b\n  c"), "a  b\n  c");
assert.equal(stripAddedLaughter("ㅎㅇ  "), "ㅎㅇ  ");

assert.equal(stripAddedTilde("大丈夫だよ", "괜찮아~"), "괜찮아");
assert.equal(stripAddedTilde("飲みすぎないでね 楽しんで！", "너무 많이 마시지 마~ 재밌게 놀아!"), "너무 많이 마시지 마 재밌게 놀아!");
assert.equal(stripAddedTilde("ありがと～", "고마워~"), "고마워~");
assert.equal(stripAddedTilde("いいねー", "좋다~"), "좋다~");
assert.equal(stripAddedTilde("ありがとぉ", "고마워~"), "고마워~");
assert.equal(stripAddedTilde("ハイボール飲む", "하이볼 마셔~"), "하이볼 마셔");
assert.equal(stripAddedTilde("これ見て", "이거 봐 https://a.com/~x"), "이거 봐 https://a.com/~x");
assert.equal(stripAddedTilde("おはよう", "좋은 아침"), "좋은 아침");
assert.equal(replaceChoseongReplies("ㅇㅇ 맞아"), "응 맞아");
assert.equal(replaceChoseongReplies("ㅇㅋ"), "알겠어");
assert.equal(replaceChoseongReplies("ㄹㅇ 조심해"), "진짜 조심해");
assert.equal(replaceChoseongReplies("ㅇㅇㅇ"), "ㅇㅇㅇ");
assert.equal(replaceChoseongReplies("안녕"), "안녕");
const base = { relation: "partner", customInstructions: "" };
assert.ok(buildKoToJaSystem({ ...base, gender: "female" }).includes("never 俺/僕/オレ"));
assert.ok(!buildKoToJaSystem({ ...base, gender: "male" }).includes("never 俺/僕/オレ"));
assert.ok(buildExplainSystem({ ...base, gender: "unknown" }).includes("gender is unknown"));
assert.ok(buildJaToKoSystem({ ...base, gender: "female", speechLevel: "banmal", slangLevel: "medium" }).includes("girlfriend —"));
assert.equal(sanitizeOutput(`){"translation":"それなら駅の近くで待ってて"}\n\nWait — output only the Japanese translation.\n\nそれなら、駅前で待ってて`), "それなら、駅前で待ってて");
assert.equal(sanitizeOutput('{"text":"안녕"}'), "안녕");
assert.equal(sanitizeOutput(' {"translation":"こんにちは"} '), "こんにちは");
assert.equal(sanitizeOutput('){"translation":"こんにちは"}'), "こんにちは");
assert.equal(sanitizeOutput("一行目\n二行目\n\n三段落目"), "一行目\n二行目\n\n三段落目");
assert.equal(sanitizeOutput("訳文です\n※ 注記"), "訳文です\n※ 注記");
assert.equal(sanitizeOutput("  안녕  "), "안녕");
assert.equal(looksContaminated('x {"translation":"a"}'), true);
assert.equal(looksContaminated('{"text":"a"}'), true);
assert.equal(looksContaminated("Please Output Only this"), true);
assert.equal(looksContaminated("普通の訳"), false);
assert.equal(shouldLog(true), true);
assert.equal(shouldLog(false), false);
assert.equal(shouldLog(undefined), false);
assert.equal(shouldLog("true"), false);
assert.equal(logFileName(new Date(2026, 0, 5, 0, 30)), "2026-01.jsonl");
assert.equal(logFileName(new Date(2026, 11, 31, 23, 59)), "2026-12.jsonl");
assert.equal(logFileName(new Date(2026, 4, 1, 0, 0, 0).toISOString()), "2026-05.jsonl");
assert.match(logFileName("not a date"), /^\d{4}-\d{2}\.jsonl$/);
const logBase = { kind: "tr", trigger: "auto", channelId: "c1", messageId: "m1", original: "안녕\n반가워", context: [{ name: "a", text: "b" }], relation: "friend", gender: "unknown", model: "claude-sonnet-5-5", buildVersion: "dev" };
const okLine = buildResultLine({ ...logBase, ts: new Date(Date.UTC(2026, 0, 2, 3, 4, 5)), channelName: "dm", sender: "x", result: { ok: true, text: "こんにちは\n元気？", timing: { totalMs: 1 } } });
assert.ok(!okLine.includes("\n"));
const okObj = JSON.parse(okLine);
assert.equal(okObj.ts, "2026-01-02T03:04:05.000Z");
assert.equal(okObj.type, "result");
assert.equal(okObj.ok, true);
assert.equal(okObj.output, "こんにちは\n元気？");
assert.equal(okObj.original, "안녕\n반가워");
assert.deepEqual(okObj.context, [{ name: "a", text: "b" }]);
assert.equal(okObj.timing.totalMs, 1);
assert.equal(okObj.error, undefined);
const errObj = JSON.parse(buildResultLine({ ...logBase, result: { ok: false, error: "boom" } }));
assert.equal(errObj.ok, false);
assert.equal(errObj.error, "boom");
assert.ok(!("output" in errObj));
assert.ok(!("channelName" in errObj));
const fbObj = JSON.parse(buildFeedbackLine({ channelId: "c1", messageId: "m1", text: "訳", model: "claude-opus-5-5" }));
assert.equal(fbObj.type, "feedback");
assert.equal(fbObj.verdict, "bad");
assert.equal(fbObj.text, "訳");
assert.equal(fbObj.model, "claude-opus-5-5");
assert.equal(feedbackKey("m1", "a", "x"), feedbackKey("m1", "a", "x"));
assert.notEqual(feedbackKey("m1", "a", "x"), feedbackKey("m1", "b", "x"));
assert.notEqual(feedbackKey("m1", "a", "x"), feedbackKey("m2", "a", "x"));
console.log("all ok");

// ---------- glossary ----------
{
    const ent = parseGlossary("ウォニ=워니");
    assert.deepEqual(ent, [{ ja: "ウォニ", ko: "워니" }]);
    assert.deepEqual(parseGlossary(""), []);
    assert.deepEqual(parseGlossary(undefined), []);
    assert.deepEqual(parseGlossary("ウォニ→워니"), [{ ja: "ウォニ", ko: "워니" }]);
    assert.deepEqual(parseGlossary("あ=가\nいい=나나,ううう=다다、えええええ=라;お=마"), [
        { ja: "えええええ", ko: "라" }, { ja: "ううう", ko: "다다" }, { ja: "いい", ko: "나나" }, { ja: "あ", ko: "가" }, { ja: "お", ko: "마" }
    ]);
    assert.deepEqual(parseGlossary("=워니\nウォニ=\nただの文\n  ウォニ = 워니  "), [{ ja: "ウォニ", ko: "워니" }]);

    assert.equal(applyGlossaryJa("ウォニ、今日なにしてた？", ent), "워니、今日なにしてた？");
    assert.equal(applyGlossaryJa("うぉに、おはよ", ent), "워니、おはよ");
    assert.equal(applyGlossaryJa("ウォニちゃんとウォニ", ent), "워니ちゃんと워니");
    assert.equal(applyGlossaryJa("ウォニ", []), "ウォニ");
    assert.equal(applyGlossaryJa("ありがとう", ent), "ありがとう");
    const two = parseGlossary("ウォニ=워니\nウォニヤ=워니야");
    assert.equal(applyGlossaryJa("ウォニヤ！", two), "워니야！");

    assert.deepEqual(fixGlossaryKo("ウォニ、おはよ", "우오니, 좋은 아침", ent), { text: "우오니, 좋은 아침", missing: ["워니"] });
    assert.deepEqual(fixGlossaryKo("ウォニ、おはよ", "ウォニ, 좋은 아침", ent), { text: "워니, 좋은 아침", missing: [] });
    assert.deepEqual(fixGlossaryKo("ウォニ、おはよ", "うぉに야 좋은 아침", ent), { text: "워니야 좋은 아침", missing: [] });
    assert.deepEqual(fixGlossaryKo("ウォニ、おはよ", "워니야 좋은 아침", ent), { text: "워니야 좋은 아침", missing: [] });
    assert.deepEqual(fixGlossaryKo("워니、おはよ", "ウォニ 좋은 아침", ent), { text: "워니 좋은 아침", missing: [] });
    assert.deepEqual(fixGlossaryKo("おはよ", "좋은 아침", ent), { text: "좋은 아침", missing: [] });
    assert.deepEqual(fixGlossaryKo("ウォニ、おはよ", "좋은 아침", []), { text: "좋은 아침", missing: [] });

    assert.equal(fixGlossaryJa("워니가 왔어", "워니が来たよ", ent), "ウォニが来たよ");
    assert.equal(fixGlossaryJa("워니가 왔어", "ウォニが来たよ", ent), "ウォニが来たよ");
    assert.equal(fixGlossaryJa("워니가 왔어", "うぉにが来たよ", ent), "うぉにが来たよ");
    assert.equal(fixGlossaryJa("안녕", "こんにちは", ent), "こんにちは");
    assert.equal(fixGlossaryJa("워니가 왔어", "워니が来たよ", []), "워니が来たよ");
}
console.log("glossary ok");

// ---------- long text splitting ----------
{
    const roundTrip = (text, limit, opts) => {
        const cs = splitText(text, limit, opts);
        assert.equal(cs.map(c => c.text + c.sep).join(""), text, "round trip");
        for (const c of cs) {
            assert.ok(c.text.length > 0, "no empty chunk");
            assert.ok(c.text.length <= limit, `chunk ${c.text.length} > ${limit}`);
        }
        return cs;
    };
    assert.deepEqual(splitText("", 10), []);
    assert.deepEqual(splitText("short", 10), [{ text: "short", sep: "" }]);

    // blank line beats newline beats sentence end beats space
    const p1 = "あ".repeat(30), p2 = "い".repeat(30);
    let cs = roundTrip(`${p1}\n\n${p2}`, 40);
    assert.deepEqual(cs, [{ text: p1, sep: "\n\n" }, { text: p2, sep: "" }]);
    cs = roundTrip(`${p1}\n${p2}\n${"う".repeat(30)}`, 40);
    assert.equal(cs[0].text, p1);
    assert.equal(cs[0].sep, "\n");
    cs = roundTrip(`${"あ".repeat(20)}\n${"い".repeat(10)}。${"う".repeat(5)}。${"え".repeat(30)}`, 40);
    assert.equal(cs[0].text, "あ".repeat(20), "newline beats a later sentence end");
    cs = roundTrip(`${"い".repeat(10)}。${"う".repeat(5)}。${"え".repeat(30)}`, 40);
    assert.equal(cs[0].text, "い".repeat(10) + "。" + "う".repeat(5) + "。", "last sentence end in range beats hard cut");
    // newline preferred over a later sentence end
    cs = roundTrip(`${"あ".repeat(15)}\n${"い".repeat(10)}。${"う".repeat(30)}`, 40);
    assert.equal(cs[0].text, "あ".repeat(15), "newline beats sentence end");
    // sentence end
    cs = roundTrip(`${"あ".repeat(20)}。${"い".repeat(30)}`, 40);
    assert.equal(cs[0].text, "あ".repeat(20) + "。");
    assert.equal(cs[0].sep, "");
    cs = roundTrip("Hello world. This is a long sentence that keeps going on and on", 30);
    assert.equal(cs[0].text, "Hello world.");
    assert.equal(cs[0].sep, " ");
    cs = roundTrip("hello wor.ld and a-very-long-word-without-any-break-at-all", 20);
    assert.equal(cs[0].text, "hello wor.ld and");
    // Korean sentence end then space
    cs = roundTrip("오늘은 날씨가 좋아요 그래서 밖에 나가서 놀았어요 정말 즐거웠어요", 25);
    assert.ok(cs[0].text.endsWith("요"), cs[0].text);
    assert.equal(cs[0].sep, " ");
    // space
    cs = roundTrip("aaaa bbbb cccc dddd eeee ffff", 12);
    assert.equal(cs[0].text, "aaaa bbbb");
    // hard cut
    cs = roundTrip("x".repeat(25), 10);
    assert.deepEqual(cs.map(c => c.text.length), [10, 10, 5]);
    // surrogate pairs are never broken
    const emoji = "😀".repeat(21);
    cs = roundTrip(emoji, 10);
    for (const c of cs) assert.ok(!/[\ud800-\udbff]$/.test(c.text) && !/^[\udc00-\udfff]/.test(c.text));
    assert.equal(cs.map(c => c.text).join(""), emoji);
    cs = roundTrip("a" + "😀".repeat(10), 4);
    for (const c of cs) assert.ok(!/[\ud800-\udbff]$/.test(c.text) && !/^[\udc00-\udfff]/.test(c.text));
    // CRLF, whitespace runs, trailing whitespace
    roundTrip(`${p1}\r\n\r\n${p2}\r\n${p1}   \n  ${p2}   `, 40);
    cs = roundTrip(`${p1}\r\n\r\n${p2}`, 40);
    assert.equal(cs[0].text, p1);
    assert.equal(cs[0].sep, "\r\n\r\n");
    roundTrip("  " + "x".repeat(30) + "      " + "y".repeat(30) + "  ", 20);
    // a long random mix keeps every invariant
    {
        const parts = ["こんにちは。", "今日はいい天気ですね！", "\n", "\n\n", " ", "hello world. ", "안녕하세요 반갑습니다 ", "😀", "草", "```js\ncode here\n```", "　"];
        let seed = 12345;
        const rnd = n => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
        for (let t = 0; t < 200; t++) {
            let s = "";
            const n = 5 + rnd(120);
            for (let i = 0; i < n; i++) s += parts[rnd(parts.length)];
            for (const limit of [7, 40, 600]) {
                roundTrip(s, limit);
                roundTrip(s, limit, { avoidCodeBlocks: true });
            }
        }
    }

    // code blocks: avoided when another boundary exists
    const code = "```\n" + "line of code\n".repeat(10) + "```";
    const doc = `${"あ".repeat(20)}\n\n${code}\n\n${"い".repeat(20)}`;
    cs = roundTrip(doc, code.length + 10, { avoidCodeBlocks: true });
    for (const c of cs) assert.equal((c.text.match(/```/g) ?? []).length % 2, 0, "no split inside a code block: " + JSON.stringify(c.text));
    // but still splits when a block alone is too long
    roundTrip("```\n" + "x\n".repeat(100) + "```", 50, { avoidCodeBlocks: true });

    // splitForSend
    assert.deepEqual(splitForSend("あ".repeat(2000)), ["あ".repeat(2000)]);
    const sendPieces = splitForSend(("안녕하세요. " + "가".repeat(500) + "\n").repeat(8));
    assert.ok(sendPieces.length >= 2);
    for (const p of sendPieces) assert.ok(p.length > 0 && p.length <= MESSAGE_LIMIT);
    assert.equal(splitForSend("a".repeat(4001)).length, 3);

    // mapLimit: order kept, concurrency capped
    {
        let inflight = 0, peak = 0;
        const out = await mapLimit([1, 2, 3, 4, 5, 6, 7, 8, 9], 4, async (x, i) => {
            inflight++; peak = Math.max(peak, inflight);
            await new Promise(r => setTimeout(r, 5 + (9 - x)));
            inflight--;
            return x * 10 + i;
        });
        assert.deepEqual(out, [10, 21, 32, 43, 54, 65, 76, 87, 98]);
        assert.equal(peak, 4);
        assert.deepEqual(await mapLimit([], 4, async x => x), []);
    }

    // translateInChunks
    {
        const calls = [];
        const upper = async (t, i, n) => { calls.push([t, i, n]); return { ok: true, text: `[${t.length}]`, timing: { x: i } }; };
        const shortText = "あ".repeat(LONG_SPLIT_CHARS);
        let r = await translateInChunks(shortText, upper);
        assert.deepEqual(calls, [[shortText, 0, 1]]);
        assert.equal(r.text, `[${LONG_SPLIT_CHARS}]`);

        calls.length = 0;
        const line = "あ".repeat(299) + "。";
        const long = [line, line, line, line, line].join("\n");
        r = await translateInChunks(long, upper);
        assert.equal(r.ok, true);
        assert.equal(calls.length, 5);
        assert.equal(r.text, ["[300]", "[300]", "[300]", "[300]", "[300]"].join("\n"));

        // failure of any chunk fails the whole translation
        calls.length = 0;
        r = await translateInChunks(long, async (t, i) => i === 2 ? { ok: false, error: "boom" } : { ok: true, text: "x" });
        assert.deepEqual(r, { ok: false, error: "boom" });

        // no separator in the source: pieces are joined by a space
        r = await translateInChunks("あ".repeat(1300), async t => ({ ok: true, text: "k" }));
        assert.equal(r.text, "k k k");
    }

    // timeouts
    assert.equal(scaledTimeoutMs(0, 30_000, 120_000), 30_000);
    assert.equal(scaledTimeoutMs(100, 30_000, 120_000), 34_000);
    assert.equal(scaledTimeoutMs(1000, 30_000, 120_000), 70_000);
    assert.equal(scaledTimeoutMs(100_000, 30_000, 120_000), 120_000);
    assert.equal(scaledTimeoutMs(1000, 60_000, 180_000), 100_000);
    assert.equal(scaledTimeoutMs(100_000, 60_000, 180_000), 180_000);
}
console.log("long text ok");
