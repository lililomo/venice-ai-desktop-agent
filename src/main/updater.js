'use strict';

/**
 * Updates from software.beliaja.id (same layout as the other products there):
 *
 *   venice-agent/version.json       what is new and where the files are
 *   venice-agent/version.json.sig   Ed25519 signature of version.json (base64)
 *   venice-agent/<version>/…        installer and portable executable
 *
 * The public key below is part of the app and the private key stays on the release PC, so a
 * manifest changed on the server or on the way is refused. Every download is checked against
 * the SHA-256 in the signed manifest before it is started.
 *
 * Installed build: the new installer runs silently after the app has closed and starts it again.
 * Portable build: a running portable file is locked, so the new one starts first (saved next to
 * the old one) and then copies itself over the old file. Shortcuts keep working.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { t } = require('../shared/i18n');

const PRODUCT = 'venice-agent';
const HOME = 'https://software.beliaja.id/venice-agent/';
const PUBLIC_KEY = 'hTnUyg5wglLx4Iy0H11MdDmx0+FcqP1cj30eAhlFxyU=';
const DOWNLOADS = 'venice-agent-update'; // folder in the temp folder
const TEMP_MARK = /\.update-[\d.]+(?=\.exe$)/i;

/** -1, 0 or 1 for dotted numeric versions ("1.10.0" > "1.9.3"). */
function compareVersions(a, b) {
  const nums = (v) => String(v).replace(/^v/i, '').split(/[-+]/)[0].split('.').map((x) => parseInt(x, 10) || 0);
  const pa = nums(a);
  const pb = nums(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

function publicKeyObject(base64) {
  // A raw 32-byte Ed25519 key needs the fixed SPKI prefix to be read by Node.
  return crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(base64, 'base64')]), format: 'der', type: 'spki' });
}

function verifyManifest(bytes, signature, publicKey) {
  try {
    return crypto.verify(null, bytes, publicKeyObject(publicKey), Buffer.from(String(signature).trim(), 'base64'));
  } catch {
    return false;
  }
}

async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

class Updater {
  /**
   * version       the running version
   * fetchImpl     fetch()
   * tempDir       where the installer is saved
   * portableFile  path of the running portable executable, '' for the installed build
   * onState       called with snapshot() after every change
   */
  constructor({ version, fetchImpl, tempDir, portableFile = '', supported = true, baseUrl = HOME, publicKey = PUBLIC_KEY, onState }) {
    this.version = version;
    this.fetchImpl = fetchImpl;
    this.tempDir = tempDir;
    this.portableFile = portableFile;
    this.supported = supported;
    this.baseUrl = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    this.publicKey = publicKey;
    this.onState = onState || (() => {});
    this.state = { status: 'idle', error: '', latest: '', date: '', notes: '', notesEn: '', size: 0, received: 0, checkedAt: 0 };
    this.pkg = null;
    this.file = '';
    this.checking = null;
    this.downloading = null;
  }

  /** status: idle | checking | current | available | downloading | ready | error */
  snapshot() {
    return { ...this.state, version: this.version, portable: !!this.portableFile, supported: this.supported };
  }

  set(changes) {
    Object.assign(this.state, changes);
    this.onState(this.snapshot());
  }

  async get(name) {
    const res = await this.fetchImpl(`${this.baseUrl}${name}?t=${Date.now()}`, { cache: 'no-store', signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(t('Server update menjawab HTTP {status}.', { status: res.status }));
    return Buffer.from(await res.arrayBuffer());
  }

  check() {
    if (this.checking) return this.checking;
    if (this.downloading || this.state.status === 'ready') return Promise.resolve(this.snapshot());
    this.checking = this.runCheck().finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  async runCheck() {
    const before = this.state.status;
    this.set({ status: before === 'available' ? before : 'checking', error: '' }); // a found update stays on screen
    try {
      let bytes;
      for (let i = 0; ; i++) {
        const [body, sig] = await Promise.all([this.get('version.json'), this.get('version.json.sig')]);
        bytes = body;
        if (verifyManifest(body, sig.toString('utf8'), this.publicKey)) break;
        if (i) throw new Error(t('Tanda tangan info update tidak cocok, jadi diabaikan.'));
        // Asked exactly while a new release was being put in place: look once more.
        await new Promise((r) => setTimeout(r, 1500));
      }
      const m = JSON.parse(bytes.toString('utf8'));
      const pkg = this.portableFile ? m.portable : m.fullInstaller;
      if (m.product !== PRODUCT || typeof m.latestVersion !== 'string' || !pkg || !String(pkg.url).startsWith(this.baseUrl) || !/^[0-9a-f]{64}$/i.test(pkg.sha256 || '')) {
        throw new Error(t('Info update tidak valid.'));
      }
      const newer = compareVersions(m.latestVersion, this.version) > 0;
      this.pkg = newer ? pkg : null;
      this.set({
        status: newer ? 'available' : 'current',
        latest: m.latestVersion,
        date: m.releaseDate || '',
        notes: m.releaseNotes || '',
        notesEn: m.releaseNotesEn || m.releaseNotes || '',
        size: Number(pkg.sizeBytes) || 0,
        received: 0,
        checkedAt: Date.now(),
      });
    } catch (e) {
      // An update that was found earlier stays available when a later check fails.
      const keep = before === 'available' && this.pkg;
      const reason = e.name === 'TimeoutError' ? t('Server update tidak menjawab.') : e.message;
      this.set({ status: keep ? 'available' : 'error', error: t('Gagal memeriksa update: {error}', { error: reason }), checkedAt: Date.now() });
    }
    return this.snapshot();
  }

  /** The portable file shortcuts point at, also when running from a freshly downloaded copy. */
  portableHome() {
    return this.portableFile.replace(TEMP_MARK, '');
  }

  targetFile() {
    const v = this.state.latest.replace(/[^\d.]/g, '');
    if (this.portableFile) return this.portableHome().replace(/\.exe$/i, `.update-${v}.exe`);
    const dir = path.join(this.tempDir, DOWNLOADS);
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `VeniceAgent-Setup-${v}.exe`);
  }

  download() {
    if (this.downloading) return this.downloading;
    this.downloading = this.runDownload().finally(() => {
      this.downloading = null;
    });
    return this.downloading;
  }

  async runDownload() {
    if (this.state.status === 'ready') return this.snapshot();
    if (!this.pkg) return this.snapshot();
    const { pkg } = this;
    const want = pkg.sha256.toLowerCase();
    let part = '';
    try {
      const file = this.targetFile();
      part = `${file}.part`;
      this.set({ status: 'downloading', error: '', received: 0 });
      if (!(fs.existsSync(file) && (await sha256File(file)) === want)) {
        const res = await this.fetchImpl(pkg.url, { cache: 'no-store' });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        const out = fs.openSync(part, 'w');
        const hash = crypto.createHash('sha256');
        let received = 0;
        let tick = 0;
        try {
          for await (const chunk of res.body) {
            const buf = Buffer.from(chunk);
            fs.writeSync(out, buf);
            hash.update(buf);
            received += buf.length;
            if (this.state.size && received > this.state.size) break; // more than the signed size: refused below
            if (Date.now() - tick > 150) {
              tick = Date.now();
              this.set({ received });
            }
          }
        } finally {
          fs.closeSync(out);
        }
        if (hash.digest('hex') !== want) throw new Error(t('file yang diunduh rusak atau tidak lengkap'));
        fs.rmSync(file, { force: true });
        fs.renameSync(part, file);
      }
      this.file = file;
      this.set({ status: 'ready', received: this.state.size });
    } catch (e) {
      if (part) fs.rmSync(part, { force: true });
      this.set({ status: 'available', received: 0, error: t('Gagal mengunduh update: {error}', { error: e.message }) });
    }
    return this.snapshot();
  }

  /** What to start once the app has closed: { file, args, env }. Throws if the file was changed meanwhile. */
  async installCommand(baseEnv = process.env) {
    if (this.state.status !== 'ready' || !this.file) throw new Error(t('Update belum diunduh.'));
    if ((await sha256File(this.file)) !== this.pkg.sha256.toLowerCase()) {
      this.set({ status: 'available', error: t('File update berubah setelah diunduh. Unduh ulang.') });
      throw new Error(this.state.error);
    }
    const env = {};
    // The portable launcher sets these for its own child; the new copy must set its own.
    for (const [k, v] of Object.entries(baseEnv)) if (!/^PORTABLE_EXECUTABLE/i.test(k)) env[k] = v;
    if (this.portableFile) return { file: this.file, args: [], env: { ...env, VENICE_AGENT_REPLACES: this.portableHome() } };
    return { file: this.file, args: ['--updated', '/S', '--force-run'], env };
  }
}

/**
 * Portable build, right after start: when this copy was started by an update, put it in the place
 * of the old file; and delete leftovers of earlier updates. Returns a promise of true when replaced.
 */
async function finishPortableUpdate(portableFile, replaces, { tries = 40, delay = 500 } = {}) {
  if (!portableFile) return false;
  const home = portableFile.replace(TEMP_MARK, '');
  const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  let replaced = false;
  // Only ever overwrite the file this copy was downloaded for.
  if (replaces && !samePath(portableFile, home) && samePath(replaces, home)) {
    for (let i = 0; i < tries && !replaced; i++) {
      try {
        fs.copyFileSync(portableFile, home); // fails while the old launcher is still closing
        replaced = true;
      } catch {
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }
  try {
    const dir = path.dirname(home);
    const stem = path.basename(home).replace(/\.exe$/i, '').toLowerCase();
    for (const f of fs.readdirSync(dir)) {
      const full = path.join(dir, f);
      if (f.toLowerCase().startsWith(`${stem}.update-`) && /\.exe(\.part)?$/i.test(f) && !samePath(full, portableFile)) fs.rmSync(full, { force: true });
    }
  } catch {
    /* leftovers are only cosmetic */
  }
  return replaced;
}

/** Deletes downloaded installers that are not newer than the running version. */
function cleanDownloads(tempDir, version) {
  const dir = path.join(tempDir, DOWNLOADS);
  try {
    for (const f of fs.readdirSync(dir)) {
      const m = /^VeniceAgent-Setup-([\d.]+)\.exe(\.part)?$/.exec(f);
      if (m && compareVersions(m[1], version) <= 0) fs.rmSync(path.join(dir, f), { force: true });
    }
    if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
  } catch {
    /* nothing downloaded, or the installer is still closing: next time */
  }
}

module.exports = { Updater, compareVersions, verifyManifest, finishPortableUpdate, cleanDownloads, sha256File, HOME, PRODUCT, PUBLIC_KEY };
