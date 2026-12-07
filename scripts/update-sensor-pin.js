'use strict';
// Points sensor-artifact.json at one public release of the runner package
// (SUB-10388). Usage: node scripts/update-sensor-pin.js v0.0.N
//
// It reads SHA256SUMS from the public package host, then downloads and unpacks
// each package with the action's own code (fetchAndUnpack): the same checksum
// and layout checks that run on a runner. Only when both packages pass does it
// rewrite the pin. Release paths on the host are never overwritten, so a pin
// keeps pointing at the same bytes.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fetchAndUnpack } = require('../src/package');

const BASE = 'https://package-distribution.armosec.io/host-agent/runner';
// Pin key (the action's arch name) -> goreleaser arch in the file name.
const ARCHES = { x64: 'amd64', arm64: 'arm64' };
const PIN_FILE = path.join(__dirname, '..', 'sensor-artifact.json');
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;

// SHA256SUMS lines "<64 hex>  <name>" -> { name: sha256 }.
function parseSums(text) {
  const sums = {};
  for (const line of String(text).split('\n')) {
    const m = /^([0-9a-f]{64}) [ *](\S+)$/.exec(line.trim());
    if (m) sums[m[2]] = m[1];
  }
  return sums;
}

// Builds the pin for tag, after it checked every package. Throws on any problem.
async function buildPin(tag, fetchImpl = fetch, tmpRoot = os.tmpdir()) {
  if (!/^v\d+\.\d+\.\d+$/.test(String(tag))) throw new Error(`bad release tag ${JSON.stringify(tag)} (want v0.0.N)`);
  const version = tag.slice(1);
  const base = `${BASE}/${tag}`;
  const res = await fetchImpl(`${base}/SHA256SUMS`, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`SHA256SUMS: HTTP ${res.status}`);
  const sums = parseSums(await res.text());
  const binary = {};
  for (const [arch, goarch] of Object.entries(ARCHES)) {
    const name = `host-agent-runner_${version}_linux_${goarch}.tar.gz`;
    const sha256 = sums[name];
    if (!sha256) throw new Error(`${name} is not in SHA256SUMS`);
    const url = `${base}/${name}`;
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'pin-'));
    try {
      const r = await fetchAndUnpack({ url, sha256, format: 'gz' }, dir, fetchImpl, DOWNLOAD_TIMEOUT_MS);
      if (!r.ok) throw new Error(`${name}: ${r.detail}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    binary[arch] = { url, sha256, format: 'gz' };
  }
  return {
    comment: `The sensor package that this action release runs (design D10): runner package ${tag} from the public package host. Set by scripts/update-sensor-pin.js, which checked both packages.`,
    binary,
  };
}

async function main() {
  const tag = process.argv[2];
  const pin = await buildPin(tag);
  fs.writeFileSync(PIN_FILE, `${JSON.stringify(pin, null, 2)}\n`);
  console.log(`sensor-artifact.json now pins runner package ${tag}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`update-sensor-pin: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { buildPin, parseSums, BASE };
