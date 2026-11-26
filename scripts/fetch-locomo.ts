#!/usr/bin/env bun
/**
 * Download LoCoMo's locomo10.json (snap-research/locomo, CC BY-NC 4.0) into data/, pinned to one commit and
 * checked by sha256, so every run scores the same questions.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const COMMIT = "3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376";
const SHA256 = "79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4";
const URL = `https://raw.githubusercontent.com/snap-research/locomo/${COMMIT}/data/locomo10.json`;
const out = join(dirname(fileURLToPath(import.meta.url)), "..", "data", "locomo10.json");

const sha = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
if (existsSync(out) && sha(readFileSync(out)) === SHA256) {
  console.log(`data/locomo10.json already present (sha256 ok)`);
  process.exit(0);
}
const res = await fetch(URL);
if (!res.ok) throw new Error(`download failed: ${res.status} ${URL}`);
const body = new Uint8Array(await res.arrayBuffer());
if (sha(body) !== SHA256) throw new Error(`sha256 mismatch: got ${sha(body)}, want ${SHA256}`);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, body);
console.log(`data/locomo10.json: ${body.length} bytes, sha256 ok (snap-research/locomo@${COMMIT.slice(0, 7)}, CC BY-NC 4.0)`);
