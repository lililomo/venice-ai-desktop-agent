'use strict';

/**
 * Publishes an update that installed copies of the app will find.
 *
 *   npm run release:key                 once: makes the signing key and puts its public half into src/main/updater.js
 *   npm run dist                        builds the installer and the portable exe
 *   npm run release:publish             signs and uploads them
 *   npm run release:publish -- --dry-run   shows what would happen
 *
 * Layout on the server (same as the other products on software.beliaja.id):
 *   venice-agent/<version>/VeniceAgent-Setup-<version>.exe and VeniceAgent-Portable-<version>.exe
 *   venice-agent/VeniceAgent-Setup.exe, VeniceAgent-Portable.exe   links to the newest version
 *   venice-agent/version.json, version.json.sig                    put in place LAST: they announce the update
 *
 * publish.local.json (not in git): { "host": "<alias in ~/.ssh/config>", "dir": "/path/on/the/server/venice-agent" }
 *
 * The private key is stored in %USERPROFILE%\.venice-agent-release\update-signing.key, encrypted for
 * this Windows account (DPAPI). Without it no update can be published that installed copies accept.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const updaterFile = path.join(root, 'src', 'main', 'updater.js');
const keyFile = path.join(os.homedir(), '.venice-agent-release', 'update-signing.key');
const dry = process.argv.includes('--dry-run');

function fail(msg) {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
}

/** Encrypts or decrypts with Windows DPAPI for the current user. Data goes through stdin, never the command line. */
function dpapi(action, base64) {
  const script =
    'Add-Type -AssemblyName System.Security;' +
    '$d=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());' +
    `[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${action}($d,$null,'CurrentUser')))`;
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { input: base64, encoding: 'utf8' }).trim();
}

function loadPrivateKey(file = keyFile) {
  if (!fs.existsSync(file)) fail(`No signing key at ${file}. Run "npm run release:key" once on the release PC.`);
  const der = Buffer.from(dpapi('Unprotect', fs.readFileSync(file, 'utf8').trim()), 'base64');
  return crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
}

const rawPublic = (key) => crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');

function keygen() {
  if (fs.existsSync(keyFile)) fail(`A key already exists: ${keyFile}\n  Installed copies only accept updates signed with it, so it is not replaced.`);
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  fs.writeFileSync(keyFile, dpapi('Protect', privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')), { flag: 'wx' });
  const pub = rawPublic(loadPrivateKey());
  const src = fs.readFileSync(updaterFile, 'utf8');
  fs.writeFileSync(updaterFile, src.replace(/const PUBLIC_KEY = '[^']*';/, `const PUBLIC_KEY = '${pub}';`));
  console.log(`Key stored in ${keyFile}\nPublic key written to src/main/updater.js: ${pub}`);
}

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** Builds and signs the manifest. Returns { manifest, bytes, signature }. */
function signedManifest({ version, notes, files, baseUrl, privateKey }) {
  const describe = (file) => ({ url: `${baseUrl}${version}/${path.basename(file)}`, sizeBytes: fs.statSync(file).size, sha256: sha256(file) });
  const manifest = {
    product: 'venice-agent',
    latestVersion: version,
    releaseDate: new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10),
    releaseNotes: notes.id,
    releaseNotesEn: notes.en,
    mandatory: false,
    fullInstaller: describe(files.setup),
    portable: describe(files.portable),
  };
  const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { manifest, bytes, signature: crypto.sign(null, bytes, privateKey).toString('base64') };
}

async function publish() {
  const { HOME, PUBLIC_KEY, compareVersions, verifyManifest } = require(updaterFile);
  const { version } = require(path.join(root, 'package.json'));
  const configFile = path.join(root, 'publish.local.json');
  if (!fs.existsSync(configFile)) fail('publish.local.json is missing (see the top of this script).');
  const { host, dir } = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  if (!/^[\w.-]+$/.test(host || '') || !/^\/[\w./-]+\/venice-agent$/.test(dir || '')) fail('publish.local.json: "host" or "dir" is not valid ("dir" must end in /venice-agent).');
  if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`Version ${version} is not x.y.z.`);

  const files = {
    setup: path.join(root, 'dist', `VeniceAgent-Setup-${version}.exe`),
    portable: path.join(root, 'dist', `VeniceAgent-Portable-${version}.exe`),
  };
  for (const f of Object.values(files)) if (!fs.existsSync(f)) fail(`Missing ${f}. Run "npm run dist" first.`);
  const newest = Math.max(...['src', 'package.json'].map((p) => newestMtime(path.join(root, p))));
  if (Object.values(files).some((f) => fs.statSync(f).mtimeMs < newest)) fail('The source is newer than the build. Run "npm run dist" again.');
  const notes = JSON.parse(fs.readFileSync(path.join(root, 'release-notes.json'), 'utf8'))[version];
  if (!notes || !notes.id || !notes.en) fail(`release-notes.json has no "id" and "en" text for ${version}.`);

  const live = await fetch(`${HOME}version.json?t=${Date.now()}`).then((r) => (r.ok ? r.json() : null));
  if (live && compareVersions(version, live.latestVersion) <= 0) fail(`${live.latestVersion} is already published. Raise "version" in package.json (now ${version}).`);

  const privateKey = loadPrivateKey();
  if (rawPublic(privateKey) !== PUBLIC_KEY) fail('The signing key does not belong to the public key in src/main/updater.js.');
  const { manifest, bytes, signature } = signedManifest({ version, notes, files, baseUrl: HOME, privateKey });
  if (!verifyManifest(bytes, signature, PUBLIC_KEY)) fail('The new signature does not verify.');
  console.log(bytes.toString('utf8'));

  const run = (cmd, args) => {
    console.log('>', cmd, args.join(' '));
    if (!dry) execFileSync(cmd, args, { stdio: 'inherit' });
  };
  const ssh = (command) => run('ssh', ['-o', 'BatchMode=yes', host, command]);
  const scp = (from, to) => run('scp', ['-o', 'BatchMode=yes', '-q', ...from, `${host}:${to}`]);

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'venice-publish-'));
  const sums = [files.setup, files.portable].map((f) => `${sha256(f)}  ${path.basename(f)}`).join('\n');
  fs.writeFileSync(path.join(stage, 'version.json.new'), bytes);
  fs.writeFileSync(path.join(stage, 'version.json.sig.new'), signature);
  fs.writeFileSync(path.join(stage, 'SHA256SUMS'), `${sums}\n`);
  try {
    ssh(`mkdir -p ${dir}/${version}`);
    scp([files.setup, files.portable, path.join(stage, 'SHA256SUMS')], `${dir}/${version}/`);
    scp([path.join(stage, 'version.json.new'), path.join(stage, 'version.json.sig.new')], `${dir}/`);
    // Nothing is announced unless the uploaded files are exactly the local ones.
    ssh(
      `set -e; cd ${dir}/${version} && sha256sum -c SHA256SUMS && cd ${dir} && ` +
        `chown -R www:www ${dir} && find ${dir} -type d -exec chmod 755 {} + && find ${dir} -type f -exec chmod 644 {} + && ` +
        `ln -sfn ${version}/VeniceAgent-Setup-${version}.exe VeniceAgent-Setup.exe && ln -sfn ${version}/VeniceAgent-Portable-${version}.exe VeniceAgent-Portable.exe && ` +
        `chown -h www:www VeniceAgent-Setup.exe VeniceAgent-Portable.exe && mv -f version.json.sig.new version.json.sig && mv -f version.json.new version.json`,
    );
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  if (dry) return console.log('\nDry run: nothing was uploaded.');

  // What an installed copy will see.
  const get = async (name) => Buffer.from(await (await fetch(`${HOME}${name}?t=${Date.now()}`)).arrayBuffer());
  const [liveBytes, liveSig] = [await get('version.json'), await get('version.json.sig')];
  if (!liveBytes.equals(bytes) || !verifyManifest(liveBytes, liveSig.toString(), PUBLIC_KEY)) fail('The published version.json does not verify.');
  for (const p of [manifest.fullInstaller, manifest.portable]) {
    const r = await fetch(p.url, { method: 'HEAD' });
    if (!r.ok || Number(r.headers.get('content-length')) !== p.sizeBytes) fail(`${p.url} is not available (HTTP ${r.status}).`);
  }
  console.log(`\n✓ Published ${version}. Installed copies will offer it within a few hours, or right away with "Check for updates".`);
}

function newestMtime(p) {
  const st = fs.statSync(p);
  if (!st.isDirectory()) return st.mtimeMs;
  return Math.max(0, ...fs.readdirSync(p).map((f) => newestMtime(path.join(p, f))));
}

if (require.main === module) {
  const cmd = process.argv[2];
  if (cmd === 'keygen') keygen();
  else if (cmd === 'publish') publish().catch((e) => fail(e.stack || e.message));
  else fail('Usage: node scripts/publish-update.js keygen | publish [--dry-run]');
}

module.exports = { signedManifest, loadPrivateKey, rawPublic };
