#!/usr/bin/env node
/*
 * Filename: publish-crx.mjs
 * FullPath: apps/CWSP-crx/scripts/publish-crx.mjs
 * FIND:crx-release
 * TAG:crx,release,pwa-install
 * Reason for changes: Pack CRX3 with the `crx` npm module (no Chrome binary), generate the private key
 *   with openssl, and publish cwsp.crx + cwsp-crx.zip fallback + updates.xml for gateway hosting.
 *
 * Usage:
 *   node scripts/publish-crx.mjs [--dist path] [--dest path] [--key path] [--base-url url] [--dry-run]
 *
 * The private key is kept outside the repo by default (~/.config/cwsp/cwsp-crx.pem).
 * Reuse the same key for updates so Chrome accepts the new .crx over the installed version.
 */

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ChromeExtension from "crx";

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
const CRX_NAME = "cwsp.crx";
const ZIP_NAME = "cwsp-crx.zip";
const UPDATES_NAME = "updates.xml";
const PACK_IGNORE = ["*.crx", "*.zip", "*.br", "*.gz"];

function printHelp() {
    console.log(`publish-crx — package CWSP-crx dist/ for Chrome CRX hosting

Options:
  --dist <path>       Extension dist folder (default: ${DEFAULT_DIST})
  --dest <path>       Releases dir (default: ${DEFAULT_DEST})
  --key <path>        Signing private key PEM (default: $CWSP_CRX_KEY or ${DEFAULT_KEY})
  --base-url <url>    Gateway base URL used in updates.xml (default: ${DEFAULT_BASE_URL})
  --dry-run           Validate inputs and print plan
  --help

Writes ${CRX_NAME}, ${ZIP_NAME}, ${UPDATES_NAME}, latest-crx.json under dest.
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

/** Generate the RSA signing key once with openssl; never commit it or expose its contents. */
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

function sha256Buffer(buffer) {
    return createHash("sha256").update(buffer).digest("hex");
}

async function main() {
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
    const privateKey = fs.existsSync(args.key) ? fs.readFileSync(args.key) : null;
    const extensionId = privateKey
        ? new ChromeExtension().generateAppId(privateKey)
        : "<generated-on-first-publish>";
    const updateUrl = `${args.baseUrl}/releases/chrome/${UPDATES_NAME}`;
    const crxUrl = `${args.baseUrl}/releases/chrome/${CRX_NAME}`;
    const zipUrl = `${args.baseUrl}/releases/chrome/${ZIP_NAME}`;

    console.log(`[publish-crx] dist=${args.dist}`);
    console.log(`[publish-crx] dest=${args.dest}`);
    console.log(`[publish-crx] version=${version} id=${extensionId}`);
    console.log(`[publish-crx] key=${args.key}${willCreateKey ? " (new)" : ""}`);
    console.log(`[publish-crx] codebase=${crxUrl}`);
    console.log(`[publish-crx] zip=${zipUrl}`);
    if (args.dryRun) {
        console.log("[publish-crx] dry-run — no files written");
        return;
    }

    const crx = new ChromeExtension({
        appId: extensionId,
        codebase: crxUrl,
        privateKey,
        ignore: PACK_IGNORE
    });
    await crx.load(args.dist);
    const zipBuffer = await crx.loadContents();
    const crxBuffer = await crx.pack(zipBuffer);
    if (crxBuffer.subarray(0, 4).toString("ascii") !== "Cr24") {
        throw new Error("Packed artifact is not a CRX3 file");
    }
    const updatesXml = crx.generateUpdateXML();

    fs.mkdirSync(args.dest, { recursive: true });
    const destCrx = path.join(args.dest, CRX_NAME);
    const destZip = path.join(args.dest, ZIP_NAME);
    fs.writeFileSync(destCrx, crxBuffer);
    fs.writeFileSync(destZip, zipBuffer);
    fs.writeFileSync(path.join(args.dest, UPDATES_NAME), updatesXml);
    const info = {
        ok: true,
        version,
        extensionId,
        crx: CRX_NAME,
        crxUrl,
        zip: ZIP_NAME,
        zipUrl,
        updateUrl,
        sha256: sha256Buffer(crxBuffer),
        size: crxBuffer.length,
        zipSha256: sha256Buffer(zipBuffer),
        zipSize: zipBuffer.length,
        builtAt: new Date().toISOString()
    };
    fs.writeFileSync(path.join(args.dest, "latest-crx.json"), `${JSON.stringify(info, null, 2)}\n`, "utf8");
    console.log(`[publish-crx] wrote ${destCrx}`);
    console.log(`[publish-crx] wrote ${destZip}`);
    console.log(`[publish-crx] wrote ${path.join(args.dest, UPDATES_NAME)}`);
    console.log(`[publish-crx] sha256=${info.sha256} size=${info.size}`);
}

main().catch((error) => {
    console.error("[publish-crx]", error instanceof Error ? error.message : error);
    process.exit(1);
});
