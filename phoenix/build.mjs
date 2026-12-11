// Bundles src/index.ts into dist/jakochat.js (esbuild IIFE, es2023, opened by the `// @` header lines Sunbird reads)
// and writes dist/external.json, the repository index Sunbird's "add repository" reads.
// usage: node build.mjs        (version from JAKOCHAT_VERSION, else package.json)
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const dist = join(root, "dist");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const version = process.env.JAKOCHAT_VERSION || pkg.version;
const description = "日本語で送信すると韓国語に翻訳して送信（チャンネルごとON/OFF）、受信した韓国語を日本語に翻訳・解説します。Anthropic APIキーが必要です。";

// Only what the plugin uses: fetch (http), discord.onRequest/get (discord), phoenix.on (gateway).
const permissions = ["http", "discord", "gateway"];

const banner = [
    `// @description ${description}`,
    `// @version ${version}`,
    "// @author ryuto-alt",
    "// @platform desktop",
    `// @permissions ${permissions.join(" ")}`
].join("\n");

mkdirSync(dist, { recursive: true });
await build({
    entryPoints: [join(root, "src", "index.ts")],
    bundle: true,
    format: "iife",
    target: "es2023",
    logLevel: "warning",
    banner: { js: banner },
    define: { __VERSION__: JSON.stringify(version) },
    outfile: join(dist, "jakochat.js")
});

const bytes = readFileSync(join(dist, "jakochat.js"));
const sha256 = createHash("sha256").update(bytes).digest("hex");
const external = [{
    name: "jakochat",
    description,
    platform: "desktop",
    url: "jakochat.js",
    sha256
}];
writeFileSync(join(dist, "external.json"), JSON.stringify(external, null, 2) + "\n");

console.log(`dist/jakochat.js  ${statSync(join(dist, "jakochat.js")).size} bytes  sha256 ${sha256}  version ${version}`);
