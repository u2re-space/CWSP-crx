#!/usr/bin/env node
/*
 * Filename: publish-crx.mjs
 * FullPath: apps/CWSP-crx/scripts/publish-crx.mjs
 * FIND:crx-release
 * TAG:crx,release,pwa-install
 * Reason for changes: Package dist/ as a signed .crx + updates.xml for gateway hosting.
 *
 * Usage:
 *   node scripts/publish-crx.mjs [--dist path] [--dest path] [--key path] [--base-url url] [--dry-run]
 *
 * The private key is kept outside the repo by default (~/.config/cwsp/cwsp-crx.pem).
 * Reuse the same key for updates so Chrome accepts the new .crx over the installed version.
 */

import { createHash, createPublicKey } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(APP_ROOT, "..", "..");
const DEFAULT_DIST = path.join(APP_ROOT, "dist");
const DEFAULT_DEST = path.join(
    REPO_ROOT,
    "apps",
    "CWSP-transfer",
    "runtime",
    "endpoint",
    ".data",
    "releases",
    "chrome"
);
const DEFAULT_KEY = path.join(os.homedir(), ".config", "cwsp", "cwsp-crx.pem");
const DEFAULT_BASE_URL = "https://45.147.121.152:8434";
const CRX_NAME = "cwsp-crx.crx";
const UPDATES_NAME = "updates.xml";

function printHelp() {
    console.log(`publish-crx — package CWSP-crx dist/ for Chrome CRX hosting

Options:
  --dist <path>       Extension dist folder (default: ${DEFAULT_DIST})
  --dest <path>       Releases dir (default: ${DEFAULT_DEST})
  --key <path>        Signing private key PEM (default: $CWSP_CRX_KEY or ${DEFAULT_KEY})
  --base-url <url>    Gateway base URL used in updates.xml (default: ${DEFAULT_BASE_URL})
  --dry-run           Validate inputs and print plan
  --help

Writes ${CRX_NAME}, ${UPDATES_NAME}, latest-crx.json under dest.
`);
}

function parseArgs(argv) {
    const out = {
        dist: DEFAULT_DIST,
        dest: DEFAULT_DEST,
        key: String(process.env.CWSP_CRX_KEY || DEFAULT_KEY).trim() || DEFAULT_KEY,
        baseUrl: String(process.env.CWSP_CHROME_UPDATE_BASE || DEFAULT_BASE_URL).trim(),
        dryRun: false,
        help: false
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--help" || arg === "-h") out.help = true;
        else if (arg === "--dry-run") out.dryRun = true;
        else if (arg === "--dist") out.dist = argv[++i];
        else if (arg.startsWith("--dist=")) out.dist = arg.slice("--dist=".length);
        else if (arg === "--dest") out.dest = argv[++i];
        else if (arg.startsWith("--dest=")) out.dest = arg.slice("--dest=".length);
        else if (arg === "--key") out.key = argv[++i];
        else if (arg.startsWith("--key=")) out.key = arg.slice("--key=".length);
        else if (arg === "--base-url") out.baseUrl = argv[++i];
        else if (arg.startsWith("--base-url=")) out.baseUrl = arg.slice("--base-url=".length);
        else throw new Error(`Unknown option: ${arg}`);
    }
    out.dist = path.resolve(out.dist);
    out.dest = path.resolve(out.dest);
    out.key = path.resolve(out.key);
    out.baseUrl = String(out.baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
    return out;
}

function findChrome() {
    const candidates = [
        process.env.CWSP_CHROME_BIN,
        "google-chrome",
        "google-chrome-stable",
        "chromium",
        "chromium-browser",
        "/usr/bin/google-chrome",
        "/snap/bin/chromium"
    ].filter(Boolean);
    for (const candidate of candidates) {
        const probe = spawnSync(candidate, ["--version"], { encoding: "utf8" });
        if (probe.status === 0) return candidate;
    }
    throw new Error("No Chrome/Chromium binary found (set CWSP_CHROME_BIN)");
}

function ensureKey(keyPath, dryRun) {
    if (fs.existsSync(keyPath)) return false;
    if (dryRun) return true;
    const openssl = spawnSync("openssl", ["version"], { encoding: "utf8" });
    if (openssl.status !== 0) throw new Error("openssl not found — cannot create CRX signing key");
    fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
    const generated = spawnSync("openssl", ["genrsa", "-out", keyPath, "2048"], { encoding: "utf8" });
    if (generated.status !== 0) throw new Error(generated.stderr || "openssl genrsa failed");
    fs.chmodSync(keyPath, 0o600);
    return true;
}

function extensionIdFromKey(keyPath) {
    const pem = fs.readFileSync(keyPath, "utf8");
    const publicDer = createPublicKey(pem).export({ type: "spki", format: "der" });
    const hex = createHash("sha256").update(publicDer).digest("hex").slice(0, 32);
    return [...hex].map((char) => String.fromCharCode(97 + parseInt(char, 16))).join("");
}

function sha256File(filePath) {
    return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
        printHelp();
        return;
    }
    const manifestPath = path.join(args.dist, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
        throw new Error(`Missing ${manifestPath} — run npm run build:crx first`);
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const version = String(manifest.version || "").trim();
    if (!version) throw new Error("dist/manifest.json has no version");

    const willCreateKey = ensureKey(args.key, args.dryRun);
    const extensionId = args.dryRun && !fs.existsSync(args.key) ? "<generated-on-first-publish>" : extensionIdFromKey(args.key);
    const updateUrl = `${args.baseUrl}/releases/chrome/${UPDATES_NAME}`;
    const crxUrl = `${args.baseUrl}/releases/chrome/${CRX_NAME}`;

    console.log(`[publish-crx] dist=${args.dist}`);
    console.log(`[publish-crx] dest=${args.dest}`);
    console.log(`[publish-crx] version=${version} id=${extensionId}`);
    console.log(`[publish-crx] key=${args.key}${willCreateKey ? " (new key)" : ""}`);
    console.log(`[publish-crx] codebase=${crxUrl}`);
    if (args.dryRun) {
        console.log("[publish-crx] dry-run — no files written");
        return;
    }

    const chrome = findChrome();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cwsp-crx-pack-"));
    const tempExt = path.join(tempRoot, "extension");
    const profileDir = path.join(tempRoot, "profile");
    try {
        fs.cpSync(args.dist, tempExt, {
            recursive: true,
            filter: (src) => !/\.(?:br|gz)$/i.test(src)
        });
        const packed = spawnSync(
            chrome,
            [
                "--no-sandbox",
                "--headless=new",
                `--user-data-dir=${profileDir}`,
                `--pack-extension=${tempExt}`,
                `--pack-extension-key=${args.key}`
            ],
            { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }
        );
        const crxPath = `${tempExt}.crx`;
        if (packed.status !== 0 || !fs.existsSync(crxPath)) {
            throw new Error(
                `Chrome pack-extension failed (status ${packed.status}): ${packed.stderr || packed.stdout || "no output"}`
            );
        }
        fs.mkdirSync(args.dest, { recursive: true });
        const destCrx = path.join(args.dest, CRX_NAME);
        fs.copyFileSync(crxPath, destCrx);

        const updatesXml =
            `<?xml version='1.0' encoding='UTF-8'?>\n` +
            `<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>\n` +
            `  <app appid='${extensionId}'>\n` +
            `    <updatecheck codebase='${crxUrl}' version='${version}' />\n` +
            `  </app>\n` +
            `</gupdate>\n`;
        fs.writeFileSync(path.join(args.dest, UPDATES_NAME), updatesXml, "utf8");
        const info = {
            ok: true,
            version,
            extensionId,
            crx: CRX_NAME,
            crxUrl,
            updateUrl,
            sha256: sha256File(destCrx),
            size: fs.statSync(destCrx).size,
            builtAt: new Date().toISOString()
        };
        fs.writeFileSync(path.join(args.dest, "latest-crx.json"), `${JSON.stringify(info, null, 2)}\n`, "utf8");
        console.log(`[publish-crx] wrote ${destCrx}`);
        console.log(`[publish-crx] wrote ${path.join(args.dest, UPDATES_NAME)}`);
        console.log(`[publish-crx] sha256=${info.sha256} size=${info.size}`);
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
}

try {
    main();
} catch (error) {
    console.error("[publish-crx]", error instanceof Error ? error.message : error);
    process.exit(1);
}
