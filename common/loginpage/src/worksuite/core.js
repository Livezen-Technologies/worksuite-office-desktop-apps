/*
 * The WorkSuite client (sign-in, tokens, Drive lists, opening), unchanged in
 * behaviour from the 9.x start page; only the globals it used are supplied
 * here: the native bridge as window.sdk, utils.Lang and the file formats.
 */
import "@/sdk/bridge.js";
import { FileFormat } from "@/sdk/format.js";
import { L } from "./lang.js";
import "./ai.js";
import { shouldTry, noteFailure, reportNetwork, REQUEST_TIMEOUT_MS } from "./net-state.js";

const native = window.AscDesktopEditor || {};
if (!window.sdk) {
  window.sdk = {
    command: (name, param) => native.execCommand && native.execCommand(name, param),
    execCommand: (name, param) => native.execCommand && native.execCommand(name, param),
    on: (type, fn) => native.on && native.on(type, fn),
  };
}
const utils = { Lang: L, defines: { FileFormat } };

/*
 * WorkSuite: signing in with a WorkSuite account and reading WorkSuite Drive,
 * for the start page's WorkSuite section (panelworksuite.js).
 *
 * SIGNING IN never touches a password here. The browser does it:
 *   1. `signIn(server)` opens <server>/desktop/office in the system browser with
 *      a PKCE S256 challenge and a state value; the verifier stays here.
 *   2. The person continues as the account the browser is signed in to, or signs
 *      in there (two-step verification, passkeys), and the page sends a one-time
 *      code to worksuiteoffice://auth/callback.
 *   3. The app passes the link to this page ("worksuite:link"), and the code is
 *      exchanged, with the verifier, at /api/auth/apps/exchange for a session of
 *      WorkSuite Office's own.
 *   4. In case that link never arrives, the page also collects the sign-in itself
 *      while it waits (/api/auth/apps/poll, with the verifier): see watchSignIn.
 *
 * TOKENS. The refresh token is kept by the operating system ("worksuite:secret":
 * Keychain, Windows Credential Manager); the access token only in memory. The
 * account list (who, which server) is in localStorage so the home screen can
 * show it straight away.
 *
 * REQUESTS go through the app (AscSimpleRequest), which is not subject to the
 * browser's cross-origin rules that would stop this file:// page.
 *
 * PICTURES of documents come from the server (/api/files/office/thumbs) as signed
 * addresses the page shows as images; the ones seen in the last four hours are
 * kept beside the lists, so a cached list shows them straight away too.
 *
 * OPENING a Drive file asks the server for a one-time code for the editor tab
 * and opens <server>/desktop/office/session#…&next=/editor/<id> in a WorkSuite
 * Office editor tab. The document is edited through WorkSuite's document service
 * and every save is a new version of the same Drive file.
 */

import { WEB_OPEN, driveCacheKey } from './clouds-logic.js';
import {
    CLOUD, META_TTL, activeOrg, authorizeUrl, checkIdToken, checkMetadata, cloudConfigFor, cloudSecretKey, cloudState, gatewayHandoff, isCloudUrl,
    gatewayOf, orgsOf, readCallback, tokenForm, tokensOf, workspaceSignInUrl,
} from './cloud-logic.js';

+function () {
    'use strict';

    const DEFAULT_SERVER = 'https://app.worksuite.lk';
    const CLIENT = 'worksuite-office';
    const EDITOR_CLIENT = 'worksuite-office-editor';

    const LS_ACCOUNTS = 'ws:accounts';
    const LS_ACTIVE = 'ws:active';
    const LS_PENDING = 'ws:pending';
    const LS_CACHE = 'ws:cache:';

    /* oda-shell (SHL-08, ADM-01): the server an organisation set (policy) or the person chose
       in Settings › WorkSuite comes before the built-in one. Kept up to date by shell.js. */
    function defaultServer() {
        const policy = readJson(localStorage, 'ws:policy', null);
        return normalizeServer(policy && policy.server) || normalizeServer(readJson(localStorage, 'ws:pref:server', '')) || DEFAULT_SERVER;
    }

    /* Office files and PDFs, by the filter they belong to */
    const TYPES = {
        word:  ['docx', 'doc', 'docm', 'dotx', 'dotm', 'odt', 'ott', 'fodt', 'rtf', 'txt', 'md'],
        cell:  ['xlsx', 'xls', 'xlsm', 'xlsb', 'xltx', 'xltm', 'ods', 'ots', 'fods', 'csv'],
        slide: ['pptx', 'ppt', 'pptm', 'ppsx', 'ppsm', 'potx', 'potm', 'odp', 'otp', 'fodp'],
        pdf:   ['pdf'],
        web:   Object.keys(WEB_OPEN), // WorkSuite's own files that open in WorkSuite on the web (.wsdiagram)
    };
    const OFFICE_EXT = [].concat(TYPES.word, TYPES.cell, TYPES.slide, TYPES.pdf, TYPES.web);

    /* ------------------------------------------------------------------ *
     * small helpers
     * ------------------------------------------------------------------ */

    const listeners = {};
    function on(event, fn) { (listeners[event] = listeners[event] || []).push(fn); }
    function off(event, fn) { listeners[event] = (listeners[event] || []).filter(f => f !== fn); }
    function fire(event, ...args) { (listeners[event] || []).forEach(fn => { try { fn(...args); } catch (e) { console.error(e); } }); }

    function readJson(storage, key, fallback) {
        try {
            const v = storage.getItem(key);
            return v ? JSON.parse(v) : fallback;
        } catch (e) { return fallback; }
    }

    function writeJson(storage, key, value) {
        try {
            value === undefined ? storage.removeItem(key) : storage.setItem(key, JSON.stringify(value));
        } catch (e) { /* storage full: the cache is only a convenience */ }
    }

    function b64url(bytes) {
        let s = '';
        for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
        return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    function random(n) {
        const a = new Uint8Array(n);
        crypto.getRandomValues(a);
        return b64url(a);
    }

    /* SHA-256 of an ASCII string (a PKCE verifier), for when crypto.subtle is unavailable */
    function sha256Ascii(ascii) {
        const K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
                   0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
                   0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
                   0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
        const H = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
        const bytes = [];
        for (let i = 0; i < ascii.length; i++) bytes.push(ascii.charCodeAt(i) & 0xff);
        const bitLen = bytes.length * 8;
        bytes.push(0x80);
        while (bytes.length % 64 !== 56) bytes.push(0);
        for (let i = 7; i >= 0; i--) bytes.push(i >= 4 ? 0 : (bitLen >>> (i * 8)) & 0xff);
        const rotr = (x, n) => (x >>> n) | (x << (32 - n));
        const W = new Array(64);
        for (let off = 0; off < bytes.length; off += 64) {
            for (let t = 0; t < 16; t++)
                W[t] = (bytes[off + t * 4] << 24) | (bytes[off + t * 4 + 1] << 16) | (bytes[off + t * 4 + 2] << 8) | bytes[off + t * 4 + 3];
            for (let t = 16; t < 64; t++) {
                const s0 = rotr(W[t - 15], 7) ^ rotr(W[t - 15], 18) ^ (W[t - 15] >>> 3);
                const s1 = rotr(W[t - 2], 17) ^ rotr(W[t - 2], 19) ^ (W[t - 2] >>> 10);
                W[t] = (W[t - 16] + s0 + W[t - 7] + s1) | 0;
            }
            let [a, b, c, d, e, f, g, h] = H;
            for (let t = 0; t < 64; t++) {
                const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
                const ch = (e & f) ^ (~e & g);
                const t1 = (h + S1 + ch + K[t] + W[t]) | 0;
                const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
                const maj = (a & b) ^ (a & c) ^ (b & c);
                const t2 = (S0 + maj) | 0;
                h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
            }
            H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
            H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
        }
        const out = new Uint8Array(32);
        H.forEach((v, i) => { out[i * 4] = v >>> 24; out[i * 4 + 1] = (v >>> 16) & 0xff; out[i * 4 + 2] = (v >>> 8) & 0xff; out[i * 4 + 3] = v & 0xff; });
        return out;
    }

    /* A PKCE pair: the verifier is kept, SHA-256(verifier) is sent */
    async function pkce() {
        const verifier = random(32);
        let digest;
        try {
            digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
        } catch (e) {
            digest = sha256Ascii(verifier);
        }
        return { verifier: verifier, challenge: b64url(digest) };
    }

    /* "app.worksuite.lk", "https://app.worksuite.lk/files" → "https://app.worksuite.lk" */
    function normalizeServer(input) {
        let s = String(input || '').trim();
        if (!s) return null;
        if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
        const m = /^(https?:\/\/[^\/\s?#]+)/i.exec(s);
        return m ? m[1].toLowerCase() : null;
    }

    function extOf(name) {
        const m = /\.([A-Za-z0-9]+)$/.exec(name || '');
        return m ? m[1].toLowerCase() : '';
    }

    function typeOf(ext) {
        for (const t in TYPES)
            if (TYPES[t].includes(ext)) return t;
        return null;
    }

    function formatOf(ext) {
        const F = utils.defines.FileFormat;
        const map = {
            docx: F.FILE_DOCUMENT_DOCX, doc: F.FILE_DOCUMENT_DOC, odt: F.FILE_DOCUMENT_ODT, rtf: F.FILE_DOCUMENT_RTF, txt: F.FILE_DOCUMENT_TXT,
            docm: F.FILE_DOCUMENT_DOCM, dotx: F.FILE_DOCUMENT_DOTX, dotm: F.FILE_DOCUMENT_DOTM, ott: F.FILE_DOCUMENT_OTT,
            xlsx: F.FILE_SPREADSHEET_XLSX, xls: F.FILE_SPREADSHEET_XLS, ods: F.FILE_SPREADSHEET_ODS, csv: F.FILE_SPREADSHEET_CSV,
            xlsm: F.FILE_SPREADSHEET_XLSM, xltx: F.FILE_SPREADSHEET_XLTX, xlsb: F.FILE_SPREADSHEET_XLSB, ots: F.FILE_SPREADSHEET_OTS,
            pptx: F.FILE_PRESENTATION_PPTX, ppt: F.FILE_PRESENTATION_PPT, odp: F.FILE_PRESENTATION_ODP, ppsx: F.FILE_PRESENTATION_PPSX,
            pptm: F.FILE_PRESENTATION_PPTM, potx: F.FILE_PRESENTATION_POTX, otp: F.FILE_PRESENTATION_OTP,
            pdf: F.FILE_CROSSPLATFORM_PDF,
        };
        return map[ext] || F.FILE_UNKNOWN;
    }

    /* ------------------------------------------------------------------ *
     * the app: HTTP and the secret store
     * ------------------------------------------------------------------ */

    function http(method, url, body, headers) {
        const h = Object.assign({ 'Accept': 'application/json' }, headers || {});
        const payload = body === undefined ? undefined : JSON.stringify(body);
        if (payload !== undefined) h['Content-Type'] = 'application/json';
        return send(method, url, payload, h);
    }

    /* An OAuth endpoint's form post (RFC 6749 §4.1.3, §6; RFC 7009) */
    function postForm(url, form) {
        return send('POST', url, new URLSearchParams(form).toString(),
                    { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' });
    }

    function send(method, url, payload, h) {
        /* offline: fail at once and let the caller show what it has cached */
        if (!shouldTry()) return Promise.reject(new Error(utils.Lang.wsErrNetwork));
        return new Promise((resolve, reject) => {
            const done = (status, text) => {
                reportNetwork(true);
                let json = null;
                try { json = text ? JSON.parse(text) : null; } catch (e) { /* not JSON */ }
                resolve({ status: status, json: json });
            };
            const fail = () => {
                noteFailure();
                reject(new Error(utils.Lang.wsErrNetwork));
            };

            if (window.AscSimpleRequest && window.AscSimpleRequest.createRequest) {
                window.AscSimpleRequest.createRequest({
                    url: url,
                    method: method,
                    body: payload,
                    headers: h,
                    timeout: REQUEST_TIMEOUT_MS,
                    complete: e => done(e.responseStatus || 200, e.responseText),
                    error: e => (e && e.responseStatus) ? done(e.responseStatus, e.responseText) : fail(),
                });
            } else {
                const ctl = typeof AbortController === 'function' ? new AbortController() : null;
                const timer = ctl && setTimeout(() => ctl.abort(), REQUEST_TIMEOUT_MS);
                fetch(url, { method: method, headers: h, body: payload, signal: ctl ? ctl.signal : undefined })
                    .then(r => r.text().then(t => done(r.status, t)), fail)
                    .finally(() => timer && clearTimeout(timer));
            }
        });
    }

    const secretWaiting = {};
    const LS_SECRET_STORE = 'ws:secret-store';
    let secretStore = (() => { try { return localStorage.getItem(LS_SECRET_STORE) || ''; } catch (e) { return ''; } })();

    /* Where the app keeps refresh tokens: "os" (Keychain, Credential Manager), "secret-service", or "file" (Linux, last resort) */
    function secretStoreKind() { return secretStore; }

    function secret(op, key, value) {
        if (!window.sdk || !window.sdk.command) return Promise.reject(new Error('no secret store'));

        const req = 'r' + random(9);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                delete secretWaiting[req];
                reject(new Error('the secret store did not answer'));
            }, 5000);
            secretWaiting[req] = reply => {
                clearTimeout(timer);
                resolve(reply);
            };
            window.sdk.command('worksuite:secret', JSON.stringify({ op: op, key: key, value: value, req: req }));
        });
    }

    function secretKey(account) {
        return 'worksuite:' + account.server + '|' + account.user.id;
    }

    /* ------------------------------------------------------------------ *
     * accounts
     * ------------------------------------------------------------------ */

    const access = {};      // account id → {token, exp}
    const refreshing = {};  // account id → Promise

    function accountId(server, userId) { return server + '|' + userId; }

    function accounts() { return readJson(localStorage, LS_ACCOUNTS, []); }

    function saveAccounts(list) { writeJson(localStorage, LS_ACCOUNTS, list); }

    function active() {
        const list = accounts();
        const id = localStorage.getItem(LS_ACTIVE);
        return list.find(a => a.id === id) || list[0] || null;
    }

    function setActive(id) {
        localStorage.setItem(LS_ACTIVE, id);
        fire('changed');
    }

    function updateAccount(id, patch) {
        const list = accounts();
        const i = list.findIndex(a => a.id === id);
        if (i >= 0) {
            list[i] = Object.assign({}, list[i], patch);
            saveAccounts(list);
            return list[i];
        }
        return null;
    }

    function apiError(res, fallback) {
        const msg = res && res.json && res.json.message;
        const err = new Error(msg || fallback || utils.Lang.wsErrServer);
        err.status = res ? res.status : 0;
        return err;
    }

    async function remember(server, data, via, cloudLink) {
        const user = data.user || {};
        const before = accounts().find(a => a.id === accountId(server, user.id));
        const account = {
            id: accountId(server, user.id),
            server: server,
            user: { id: user.id, name: user.name, email: user.email, avatar: user.avatar || null, organization: user.organization || '' },
            signedOut: false,
            via: via || 'browser', // oda-shell (SHL-08): how this account signed in, for Settings › WorkSuite
            at: Date.now(),
        };
        // a workspace of a WorkSuite Cloud account: which one, so signing out of WorkSuite Cloud signs it out too
        const link = cloudLink || (before && before.cloud);
        if (link) account.cloud = { account: String(link.account), org: String(link.org), name: String(link.name || '') };

        await secret('set', secretKey(account), data.tokens.refresh_token).then(r => {
            if (!r || !r.ok) throw new Error('not kept');
        });

        access[account.id] = { token: data.tokens.access_token, exp: Date.now() + (data.tokens.expires_in || 3600) * 1000 };

        const list = accounts().filter(a => a.id !== account.id);
        list.push(account);
        saveAccounts(list);
        setActive(account.id);
        return account;
    }

    function refresh(account) {
        if (refreshing[account.id]) return refreshing[account.id];
        if (account.broker) return brokerRefresh(account, true);

        const run = async (retry) => {
            const stored = await secret('get', secretKey(account)).catch(() => null);
            if (!stored || !stored.ok) throw signedOut(account);

            const res = await http('POST', account.server + '/api/auth/refresh', { refresh_token: stored.value });
            const tokens = res.json && res.json.data && res.json.data.tokens;

            if (res.status === 200 && tokens) {
                // The old refresh token is spent: keep the new one before anything else.
                await secret('set', secretKey(account), tokens.refresh_token);
                access[account.id] = { token: tokens.access_token, exp: Date.now() + (tokens.expires_in || 3600) * 1000 };
                if (account.signedOut || account.signedOutBy) updateAccount(account.id, { signedOut: false, signedOutBy: undefined });
                return tokens.access_token;
            }

            if (res.status === 409 && retry) {
                await new Promise(r => setTimeout(r, 1500));
                return run(false);
            }

            if (res.status === 401) throw signedOut(account);
            throw apiError(res);
        };

        refreshing[account.id] = run(true).finally(() => { delete refreshing[account.id]; });
        return refreshing[account.id];
    }

    function signedOut(account) {
        delete access[account.id];
        // ended by the server (refresh refused): "session expired"; a person's own Sign out sets signedOutBy: 'user'
        updateAccount(account.id, { signedOut: true, signedOutBy: account.signedOutBy === 'user' ? 'user' : undefined });
        fire('changed');
        const err = new Error(utils.Lang.wsErrSignedOut);
        err.signedOut = true;
        return err;
    }

    async function token(account) {
        const a = access[account.id];
        if (a && a.exp - Date.now() > 60000) return a.token;
        return refresh(account);
    }

    async function api(account, method, path, body) {
        let res = await http(method, account.server + path, body, { 'Authorization': 'Bearer ' + await token(account) });

        if (res.status === 401) {
            delete access[account.id];
            res = await http(method, account.server + path, body, { 'Authorization': 'Bearer ' + await refresh(account) });
            if (res.status === 401) throw signedOut(account);
        }

        if (res.status < 200 || res.status >= 300 || !res.json || res.json.status === 'error')
            throw apiError(res);

        return res.json.data;
    }

    /* ------------------------------------------------------------------ *
     * signing in and out
     * ------------------------------------------------------------------ */

    /* ------------------------------------------------------------------ *
     * what the server can do (G-01, AUTH-02, NFR-20)
     *
     * WorkSuite Office needs Auth >= 2.4.0 (AppHandoff: apps/exchange, apps/poll, apps/handoff,
     * /desktop/office) and EuroOffice >= 1.2.0 (office/thumbs, save-as) and Files sharing
     * (request-edit). /.well-known/worksuite-desktop says so: its `office` block lists the
     * features and module versions; a server that only announces `office_sign_in` (main before
     * the block) is read from that block's addresses and is assumed to have the rest, as every
     * server with office_sign_in does. Missing sign-in endpoints or older modules = "too old":
     * the person is told to ask the administrator, by capability, not by one flag. Features that
     * are not needed to sign in (thumbs, save-as, request-edit, AI) only hide their action
     * (`has(account, feature)`).
     * ------------------------------------------------------------------ */

    const MIN_SERVER = { auth: '2.4.0', euro_office: '1.2.0' };
    const REQUIRED_FEATURES = ['desktop.office', 'apps.exchange', 'apps.poll'];
    /* oda-drive actions, hidden when a server's `office.features` leaves them out (WorkSuite.has) */
    const DRIVE_FEATURES = ['files.rename', 'files.move', 'files.copy', 'files.trash', 'files.versions', 'files.share',
                            'files.templates'];
    const ASSUMED_WITH_SIGN_IN = ['apps.handoff', 'office.session', 'office.thumbs', 'office.save_as', 'files.request_edit']
        .concat(DRIVE_FEATURES);
    const LS_CAPS = 'ws:caps:';
    const CAPS_FRESH = 6 * 60 * 60 * 1000;

    function compareVersions(a, b) {
        const pa = String(a).split(/[.+-]/).map(n => parseInt(n, 10) || 0);
        const pb = String(b).split(/[.+-]/).map(n => parseInt(n, 10) || 0);
        for (let i = 0; i < 3; i++) {
            if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1;
        }
        return 0;
    }

    function capabilityOf(doc) {
        const office = doc && typeof doc.office === 'object' && doc.office ? doc.office : null;
        const signIn = doc && typeof doc.office_sign_in === 'object' && doc.office_sign_in ? doc.office_sign_in : null;
        let features = [];

        if (office && Array.isArray(office.features)) {
            features = office.features.filter(f => typeof f === 'string');
        } else if (signIn) {
            if (signIn.url) features.push('desktop.office');
            if (signIn.exchange) features.push('apps.exchange');
            if (signIn.poll) features.push('apps.poll');
            features = features.concat(ASSUMED_WITH_SIGN_IN);
        }

        const versions = office && office.versions && typeof office.versions === 'object' ? office.versions : {};
        const old = Object.keys(MIN_SERVER).filter(m => typeof versions[m] === 'string' && compareVersions(versions[m], MIN_SERVER[m]) < 0);
        const missing = REQUIRED_FEATURES.filter(f => features.indexOf(f) < 0);

        return { ok: !missing.length && !old.length, features: features, versions: versions, missing: missing, old: old, checked: Date.now() };
    }

    /* Is there a WorkSuite server here that can sign WorkSuite Office in? */
    async function checkServer(server) {
        try {
            const res = await http('GET', server + '/.well-known/worksuite-desktop');
            if (res.status === 200 && res.json) {
                const capability = capabilityOf(res.json);
                writeJson(localStorage, LS_CAPS + server, capability);
                return { name: res.json.name || 'WorkSuite', office: capability.ok, openSource: !!res.json.office_open_source, capability: capability };
            }
        } catch (e) { /* below */ }

        const health = await http('GET', server + '/api/health').catch(() => null);
        if (health && health.status === 200) {
            const capability = capabilityOf(null);
            writeJson(localStorage, LS_CAPS + server, capability);
            return { name: 'WorkSuite', office: false, capability: capability };
        }
        throw new Error(utils.Lang.wsErrServerNotFound);
    }

    /* Before a sign-in starts: a server known to be too old stops it; one that cannot be asked does not. */
    async function ensureCapable(server) {
        const found = await checkServer(server).catch(() => null);
        if (found && !found.office) throw new Error(utils.Lang.wsErrServerOld);
    }

    function capability(account) {
        return account ? readJson(localStorage, LS_CAPS + account.server, null) : null;
    }

    /* Whether the account's server has a feature; unknown (never asked, or offline) counts as yes. */
    function has(account, feature) {
        const c = capability(account);
        return !c || c.features.indexOf(feature) >= 0;
    }

    /* The signed-in accounts' servers, asked again now and then; a change shows straight away. */
    function refreshCapabilities() {
        const servers = accounts().map(a => a.server).filter((s, i, all) => all.indexOf(s) === i);
        servers.forEach(server => {
            const before = readJson(localStorage, LS_CAPS + server, null);
            if (before && Date.now() - before.checked < CAPS_FRESH) return;
            checkServer(server).then(found => {
                if (!before || before.ok !== found.capability.ok || before.features.join() !== found.capability.features.join()) fire('changed');
            }, () => { /* offline: keep what we knew */ });
        });
    }

    async function signIn(server) {
        server = normalizeServer(server) || defaultServer();
        // oda-shell (ADM-01): an organisation that locked the server signs in there only
        const locked = readJson(localStorage, 'ws:policy', null);
        if (locked && locked.lockServer && normalizeServer(locked.server)) server = normalizeServer(locked.server);
        await ensureCapable(server);
        const pair = await pkce();
        const state = random(24);

        writeJson(localStorage, LS_PENDING, { server: server, verifier: pair.verifier, state: state, at: Date.now() });

        const query = 'challenge=' + encodeURIComponent(pair.challenge) + '&state=' + encodeURIComponent(state) +
                      '&device=' + encodeURIComponent(deviceName());
        const opened = await openExternal(server + '/desktop/office?' + query);
        if (!opened.ok) {
            writeJson(localStorage, LS_PENDING, undefined);
            throw new Error(utils.Lang.wsErrBrowser);
        }
        fire('pending', server);
        watchSignIn();
        return server;
    }

    /*
     * Through WorkSuite Desktop, when it is signed in on this computer: no browser. WorkSuite
     * Desktop asks the person to confirm, gets a code for WorkSuite Office with its own session
     * (/api/auth/apps/handoff) and sends it to worksuiteoffice://auth/callback, which finishes
     * exactly like a browser sign-in. The verifier never leaves this page.
     */
    async function signInWithDesktop(desktopAccount) {
        const server = normalizeServer(desktopAccount.server);
        await ensureCapable(server);
        const pair = await pkce();
        const state = random(24);

        writeJson(localStorage, LS_PENDING, { server: server, verifier: pair.verifier, state: state, at: Date.now(), via: 'desktop' });

        const query = 'client=' + CLIENT + '&server=' + encodeURIComponent(server) +
                      '&uid=' + encodeURIComponent(desktopAccount.user.id) +
                      '&challenge=' + encodeURIComponent(pair.challenge) + '&state=' + encodeURIComponent(state);
        const opened = await openExternal('worksuite://office/signin?' + query);
        if (!opened.ok) {
            writeJson(localStorage, LS_PENDING, undefined);
            throw new Error(opened.reason === 'no-app' ? utils.Lang.wsErrNoDesktop : utils.Lang.wsErrBrowser);
        }
        fire('pending', server);
        watchSignIn();
        return server;
    }

    /*
     * Opens a sign-in address outside the app: the browser for https, WorkSuite Desktop for
     * worksuite://. The app opens it ("worksuite:open"), not window.open: that would go through the
     * page's popup handling, which drops a link opened after an await, and could not say whether
     * anything opened it. Resolves {ok, reason}; reason "no-app" when nothing here opens worksuite:.
     */
    let openWaiting = {};

    function openExternal(url) {
        if (!window.sdk || !window.sdk.command) {
            window.open(url);
            return Promise.resolve({ ok: true });
        }

        return new Promise(resolve => {
            const req = random(12);
            const timer = setTimeout(() => {
                delete openWaiting[req];
                resolve({ ok: false, reason: 'timeout' });
            }, 10000);
            openWaiting[req] = reply => {
                clearTimeout(timer);
                resolve({ ok: !!reply.ok, reason: reply.reason || '' });
            };
            window.sdk.command('worksuite:open', JSON.stringify({ url: url, req: req }));
        });
    }

    let desktopWaiting = [];

    /* The accounts WorkSuite Desktop says it is signed in to here: names and addresses, never tokens */
    function desktopAccounts() {
        if (!window.sdk || !window.sdk.command) return Promise.resolve([]);

        return new Promise(resolve => {
            const handler = text => finish(parseDesktopAccounts(text));
            const timer = setTimeout(() => finish([]), 3000);
            const finish = list => {
                clearTimeout(timer);
                desktopWaiting = desktopWaiting.filter(f => f !== handler);
                resolve(list);
            };
            desktopWaiting.push(handler);
            window.sdk.command('worksuite:desktop', '');
        });
    }

    function parseDesktopAccounts(text) {
        let doc = null;
        try { doc = JSON.parse(text); } catch (e) { return []; }

        return (doc && Array.isArray(doc.accounts) ? doc.accounts : []).map(a => {
            const server = a && typeof a.server === 'string' && /^https:\/\//i.test(a.server) ? normalizeServer(a.server) : null;
            const user = (a && a.user) || {};
            if (!server || user.id === undefined || user.id === null || !user.name) return null;
            return {
                server: server,
                user: { id: user.id, name: String(user.name), email: String(user.email || ''), organization: String(user.organization || '') },
            };
        }).filter(Boolean);
    }

    function cancelSignIn() {
        writeJson(localStorage, LS_PENDING, undefined);
        fire('pending', null);
    }

    function pendingSignIn() {
        const p = readJson(localStorage, LS_PENDING, null);
        // a code lives two minutes; give the person ten to finish signing in
        return p && Date.now() - p.at < 10 * 60 * 1000 ? p : null;
    }

    function deviceName() {
        // globalThis: the start page's tests run on Node 20, which has no navigator
        const ua = globalThis.navigator?.userAgent || '';
        return 'WorkSuite Office on ' + (/Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'macOS' : 'Linux');
    }

    async function finishSignIn(params) {
        // the link arriving after the sign-in was collected (watchSignIn): nothing to do, nothing wrong
        if (params.get('state') && params.get('state') === finishedState) return;
        const pending = pendingSignIn();
        if (!pending || !params.get('state') || params.get('state') !== pending.state) {
            fire('error', new Error(utils.Lang.wsErrStale));
            return;
        }
        if (pending.kind === 'cloud') return finishCloud(pending, params);
        writeJson(localStorage, LS_PENDING, undefined);
        finishedState = pending.state;

        try {
            const res = await http('POST', pending.server + '/api/auth/apps/exchange',
                                   { client: CLIENT, code: params.get('code') || '', code_verifier: pending.verifier });
            if (res.status !== 200 || !res.json || !res.json.data || !res.json.data.tokens)
                throw apiError(res, utils.Lang.wsErrStale);

            const account = await remember(pending.server, res.json.data, pending.via, pending.cloud);
            fire('signedin', account);
        } catch (e) {
            fire('error', e);
        } finally {
            fire('pending', null);
        }
    }

    /*
     * The sign-in, collected rather than waited for. The link back (worksuiteoffice://auth/callback)
     * is the one step nobody here controls: a browser can refuse to open it, macOS can give it to
     * another copy of the app, WorkSuite Desktop's hand-off travels the same way. So while a sign-in
     * waits, this asks the server every few seconds (/api/auth/apps/poll) with the PKCE verifier,
     * which only this page holds; the server answers 202 until the browser or WorkSuite Desktop has
     * handed over a code, then signs this app in exactly as the exchange would. Whichever comes
     * first wins: the other finds the code spent and is ignored (finishedState).
     *
     * An older server without the address answers 404: the link alone, as before.
     */
    const poll = { every: 2000, slow: 5000, slowAfter: 2 * 60 * 1000 };
    let pollTimer = null;
    let finishedState = null;

    function watchSignIn() {
        clearTimeout(pollTimer);
        const first = pendingSignIn();
        // WorkSuite Cloud's own sign-in has no poll: only its link (or a pasted code) finishes it
        if (!first || first.kind === 'cloud') return;

        const next = () => {
            const p = pendingSignIn();
            if (!p) return;
            pollTimer = setTimeout(tick, Date.now() - p.at > poll.slowAfter ? poll.slow : poll.every);
        };

        const tick = async () => {
            pollTimer = null;
            const pending = pendingSignIn();
            if (!pending || !pending.verifier || pending.kind === 'cloud') return;

            let res = null;
            try {
                res = await http('POST', pending.server + '/api/auth/apps/poll', { client: CLIENT, code_verifier: pending.verifier });
            } catch (e) { /* offline for a moment: ask again */ }

            // finished by the link, cancelled or started again while the request was out
            const now = pendingSignIn();
            if (!now || now.state !== pending.state) return;

            if (!res || res.status === 202 || res.status >= 500) return next();
            if (res.status === 404 || res.status === 405) return;

            writeJson(localStorage, LS_PENDING, undefined);
            finishedState = pending.state;
            try {
                if (res.status !== 200 || !res.json || !res.json.data || !res.json.data.tokens)
                    throw apiError(res, utils.Lang.wsErrStale);
                fire('signedin', await remember(pending.server, res.json.data, pending.via, pending.cloud));
            } catch (e) {
                fire('error', e);
            } finally {
                fire('pending', null);
            }
        };

        next();
    }

    /*
     * The same finish, from a code the person copied off the browser page. A browser can refuse to
     * hand a worksuiteoffice:// link to the app (Safari after the page waited on the server, a policy
     * that blocks app links, a link handler pointing at another copy of the app), and then nothing
     * would ever arrive. The code alone is harmless: it is exchanged with the verifier that never
     * left this page, once, within two minutes. A whole pasted callback link works too.
     */
    function finishWithCode(text) {
        text = String(text || '').trim();
        if (/^worksuiteoffice:\/\//i.test(text)) {
            onLink(text);
            return true;
        }
        const pending = pendingSignIn();
        if (!pending || !/^[A-Za-z0-9_-]{43}$/.test(text)) return false;

        finishSignIn(new URLSearchParams({ code: text, state: pending.state }));
        return true;
    }

    async function signOut(account) {
        if (account.broker) return forgetBrokerAccount(account);
        try {
            const stored = await secret('get', secretKey(account)).catch(() => null);
            const bearer = access[account.id] ? { 'Authorization': 'Bearer ' + access[account.id].token } : {};
            await http('POST', account.server + '/api/auth/logout', stored && stored.ok ? { refresh_token: stored.value } : {}, bearer).catch(() => null);
        } finally {
            await secret('delete', secretKey(account)).catch(() => null);
            delete access[account.id];

            const list = accounts().filter(a => a.id !== account.id);
            saveAccounts(list);
            Object.keys(localStorage).filter(k => k.indexOf(LS_CACHE + account.id) === 0).forEach(k => localStorage.removeItem(k));

            // The editor tabs of that server sign out with it when they are this account's, or no other account uses it.
            endSessionOf(account, list.some(a => a.server === account.server));

            if (localStorage.getItem(LS_ACTIVE) === account.id)
                list.length ? localStorage.setItem(LS_ACTIVE, list[0].id) : localStorage.removeItem(LS_ACTIVE);
            fire('changed');
        }
    }

    /*
     * Accounts are keyed by (server origin, user id): accountId(), secretKey(). Two accounts never share a
     * refresh token (one secure-store entry each), an access token (access[id]) or a Drive cache (LS_CACHE + id),
     * and an account's token is only ever sent to its own server (api()).
     *
     * signOut(account) above is "Remove": it revokes the session and deletes everything this computer keeps
     * for the account. signOutOnly() is "Sign out": it revokes the session and deletes the tokens, and keeps
     * the account (who, which server, its Drive cache) so it can be signed in again from its card.
     */
    async function signOutOnly(account) {
        if (account.broker) return forgetBrokerAccount(account);
        try {
            const stored = await secret('get', secretKey(account)).catch(() => null);
            const bearer = access[account.id] ? { 'Authorization': 'Bearer ' + access[account.id].token } : {};
            await http('POST', account.server + '/api/auth/logout', stored && stored.ok ? { refresh_token: stored.value } : {}, bearer).catch(() => null);
        } finally {
            await secret('delete', secretKey(account)).catch(() => null);
            delete access[account.id];
            updateAccount(account.id, { signedOut: true, signedOutBy: 'user' });
            const list = accounts();
            endSessionOf(account, list.some(a => a.server === account.server && !a.signedOut));
            if (localStorage.getItem(LS_ACTIVE) === account.id) {
                const other = list.find(a => !a.signedOut);
                if (other) localStorage.setItem(LS_ACTIVE, other.id);
            }
            fire('changed');
        }
    }

    /*
     * Reconnect: the kept refresh token first, silently; {ok: true} when that worked, {signIn: true} when
     * the person has to sign in again, {unreachable: true} when the server could not be asked.
     */
    async function reconnect(account) {
        const current = accounts().find(a => a.id === account.id) || account;
        if (current.signedOutBy === 'user') return { signIn: true };
        try {
            await refresh(Object.assign({}, current, { signedOut: true }));
            fire('changed');
            return { ok: true };
        } catch (e) {
            if (e && e.signedOut) return { signIn: true };
            return { unreachable: true, message: e && e.message };
        }
    }

    /* ------------------------------------------------------------------ *
     * WorkSuite OS: the OS credentials broker
     *
     * On WorkSuite OS (/etc/worksuite/os-release) the session belongs to the OS, as in
     * WorkSuite Desktop's OS mode (worksuite-desktop docs/WORKSUITE_OS.md). The app relays
     * one line-JSON request to worksuite-credentials ($XDG_RUNTIME_DIR/worksuite/credentials.sock)
     * per "worksuite:broker" command: Status, GetAccessToken {account_id, force_refresh},
     * SignIn {server_url, mode} (the broker opens the system browser). The refresh token stays
     * in the broker's keyring: nothing is kept in "worksuite:secret", the access token is in
     * memory only, and WorkSuite Office never asks for a password. Elsewhere the app answers
     * "not_os" (or nothing: an older app) and the sign-in above is used.
     * ------------------------------------------------------------------ */

    const BROKER_SIGN_IN_TIMEOUT = 10 * 60 * 1000;
    const brokerWaiting = {};
    let brokerProbe = null;

    function brokerCall(method, params, timeoutMs) {
        if (!window.sdk || !window.sdk.command) return Promise.resolve({ ok: false, error: 'not_os' });
        return new Promise(resolve => {
            const req = random(12);
            const timer = setTimeout(() => { delete brokerWaiting[req]; resolve({ ok: false, error: 'broker_timeout' }); }, timeoutMs || 15000);
            brokerWaiting[req] = reply => { clearTimeout(timer); resolve(reply); };
            window.sdk.command('worksuite:broker', JSON.stringify({ method: method, params: params || {}, req: req }));
        });
    }

    function httpsServer(s) {
        if (typeof s !== 'string' || !/^https:\/\//i.test(s)) return null;
        try {
            const u = new URL(s);
            return u.protocol === 'https:' && !u.username && !u.password ? normalizeServer(s) : null;
        } catch (e) { return null; }
    }

    function brokerAccounts(v) {
        return (Array.isArray(v) ? v : []).map(a => {
            const server = a && typeof a.id === 'string' && a.id ? httpsServer(a.server_url) : null;
            return server ? { id: a.id, server: server, name: typeof a.name === 'string' ? a.name : null, state: typeof a.state === 'string' ? a.state : '' } : null;
        }).filter(Boolean);
    }

    function hostOfServer(s) { try { return new URL(s).host; } catch (e) { return ''; } }

    /* The account to open: one on the enrolled organisation's server, else the first signed in, else the first */
    function chooseBrokerAccount(list, deviceServer) {
        const host = deviceServer ? hostOfServer(deviceServer) : '';
        const onDevice = host ? list.filter(a => hostOfServer(a.server) === host) : [];
        return onDevice.find(a => a.state === 'signed_in') || list.find(a => a.state === 'signed_in') || onDevice[0] || list[0] || null;
    }

    /* Where the broker's sign-in goes: the OS shell's rule (enrolled server, previous account, WorkSuite Cloud) */
    function brokerSignInTarget(deviceServer, list) {
        if (deviceServer) return { server_url: deviceServer, mode: 'enterprise' };
        const prev = list[0];
        if (prev) return { server_url: prev.server, mode: /(^|\.)worksuitecloud\.com$/.test(new URL(prev.server).hostname) ? 'personal' : 'enterprise' };
        return { server_url: 'https://worksuitecloud.com', mode: 'personal' };
    }

    /*
     * Is this WorkSuite OS with its broker running? {available, accounts, account, deviceServer}.
     * Asked once per start page; `again` asks afresh. Not available: the usual sign-in.
     */
    function osBroker(again) {
        if (brokerProbe && !again) return brokerProbe;
        brokerProbe = brokerCall('Status', {}, 3000).then(r => {
            if (!r || !r.ok) return { available: false, error: (r && r.error) || 'broker_unavailable', accounts: [], account: null, deviceServer: null };
            const list = brokerAccounts(r.result);
            const deviceServer = httpsServer(r.device_server);
            return { available: true, accounts: list, account: chooseBrokerAccount(list, deviceServer), deviceServer: deviceServer };
        });
        return brokerProbe;
    }

    function brokerError(code) {
        const lang = utils.Lang;
        const map = {
            broker_unavailable: lang.wsOsErrUnavailable, broker_timeout: lang.wsOsErrTimeout, sign_in_timeout: lang.wsOsErrTimeout,
            locked: lang.wsOsErrLocked, sign_in_required: lang.wsOsErrEnded, unknown_account: lang.wsOsErrEnded,
            no_refresh_token: lang.wsOsErrEnded, insecure_url: lang.wsOsErrInsecure,
        };
        const err = new Error(map[code] || lang.wsOsErrFailed || code);
        err.code = code;
        return err;
    }

    const BROKER_ENDED = ['sign_in_required', 'unknown_account', 'no_refresh_token', 'invalid_argument'];

    async function brokerToken(brokerId, force) {
        const r = await brokerCall('GetAccessToken', { account_id: brokerId, force_refresh: !!force });
        if (!r.ok) throw brokerError(r.error);
        if (typeof r.result !== 'string' || !r.result) throw brokerError('bad_reply');
        const exp = typeof r.expires_at === 'number' ? r.expires_at : Date.now() + 300 * 1000;
        return { token: r.result, exp: Math.max(exp, Date.now() + 60 * 1000 + 1000) };
    }

    /* A broker account's "refresh": a GetAccessToken from the broker (forced: the cached one was refused or is old) */
    function brokerRefresh(account, force) {
        if (refreshing[account.id]) return refreshing[account.id];
        const run = async () => {
            try {
                const t = await brokerToken(account.broker, force);
                access[account.id] = t;
                if (account.signedOut || account.signedOutBy) updateAccount(account.id, { signedOut: false, signedOutBy: undefined });
                return t.token;
            } catch (e) {
                // the broker lost the grant: sign in again through it; locked or not running: the session stands
                if (BROKER_ENDED.includes(e.code)) throw signedOut(account);
                throw e;
            }
        };
        refreshing[account.id] = run().finally(() => { delete refreshing[account.id]; });
        return refreshing[account.id];
    }

    /*
     * Signs in through WorkSuite OS: the account the OS is signed in to, or (none) the broker's
     * sign-in in the system browser. Never a password, never a code exchange of our own.
     */
    async function signInWithBroker() {
        const probe = await osBroker(true);
        if (!probe.available) throw brokerError(probe.error);

        let pick = probe.account;
        if (pick && pick.state === 'locked') throw brokerError('locked');
        if (!pick || pick.state !== 'signed_in') {
            const target = pick ? { server_url: pick.server, mode: brokerSignInTarget(null, [pick]).mode } : brokerSignInTarget(probe.deviceServer, probe.accounts);
            if (pick && probe.deviceServer && hostOfServer(probe.deviceServer) === hostOfServer(pick.server)) target.mode = 'enterprise';
            fire('pending', target.server_url);
            try {
                const r = await brokerCall('SignIn', target, BROKER_SIGN_IN_TIMEOUT);
                if (!r.ok) throw brokerError(r.error);
                const a = r.result || {};
                const server = typeof a.id === 'string' ? httpsServer(a.server_url) : null;
                if (!server) throw brokerError('bad_reply');
                pick = { id: a.id, server: server, name: typeof a.name === 'string' ? a.name : null, state: 'signed_in' };
            } finally {
                fire('pending', null);
            }
        }

        const t = await brokerToken(pick.id, false);
        const res = await http('GET', pick.server + '/api/auth/me', null, { 'Authorization': 'Bearer ' + t.token });
        const user = res.status === 200 && res.json && res.json.data && res.json.data.user;
        if (!user || user.id === undefined || user.id === null) throw apiError(res);

        const account = {
            id: accountId(pick.server, user.id),
            server: pick.server,
            broker: pick.id,
            via: 'os',
            user: { id: user.id, name: user.name || pick.name || '', email: user.email || '', avatar: user.avatar || null, organization: user.organization || '' },
            signedOut: false,
        };
        access[account.id] = t;
        const list = accounts().filter(a => a.id !== account.id);
        list.push(account);
        saveAccounts(list);
        setActive(account.id);
        fire('signedin', account);
        return account;
    }

    /* Signing out of a WorkSuite OS account here only forgets it: the session is the OS's (Settings › Accounts) */
    function forgetBrokerAccount(account) {
        delete access[account.id];
        const list = accounts().filter(a => a.id !== account.id);
        saveAccounts(list);
        Object.keys(localStorage).filter(k => k.indexOf(LS_CACHE + account.id) === 0).forEach(k => localStorage.removeItem(k));
        endSessionOf(account, list.some(a => a.server === account.server));
        if (localStorage.getItem(LS_ACTIVE) === account.id)
            list.length ? localStorage.setItem(LS_ACTIVE, list[0].id) : localStorage.removeItem(LS_ACTIVE);
        fire('changed');
        return Promise.resolve();
    }

    /* ------------------------------------------------------------------ *
     * WorkSuite Cloud: a Personal account and its cloud (cloud-logic.js)
     *
     * SIGNING IN. signInWithCloud() opens WorkSuite Cloud's sign-in (OneAuth, client worksuite-office) in the
     * system browser with PKCE S256, state and nonce; the code comes back on worksuiteoffice://auth/callback
     * ("worksuite:link", or pasted) and is exchanged at the token endpoint. The id_token's iss, aud, nonce and
     * exp are checked; it is not kept. Then /api/v1/me (account state, organizations, the active one) and
     * the userinfo's wsc_orgs (each organization's WorkSuite instance, once it is ready).
     *
     * TOKENS. The refresh token is kept by the operating system ("worksuite:secret", key
     * worksuite-cloud:<issuer>|<sub>), the access token only in memory, as for every account here. Refresh
     * tokens rotate: the new one is kept before anything else. The Cloud account list (who, which
     * organizations, never a token) is in localStorage (ws:cloud).
     *
     * THE PERSONAL CLOUD is the organization's WorkSuite instance. signInToWorkspace() signs Office in there
     * with the same WorkSuite Cloud account: through WorkSuite Cloud's gateway when /api/v1/me offers it (a
     * one-time code from the gateway, exchanged at the instance; no browser), else the instance's silent Cloud
     * sign-in and the usual /desktop/office hand-off. That instance is then an ordinary account of this page, marked with
     * `cloud: {account, org, name}`: Drive lists, opening, editing and saving (every save a new version)
     * are those of any WorkSuite server. Signing out of WorkSuite Cloud signs its workspaces out too.
     * ------------------------------------------------------------------ */

    const LS_CLOUD = 'ws:cloud';
    const LS_CLOUD_META = 'ws:cloud:meta';
    const cloudAccess = {};      // cloud account id → {token, exp}
    const cloudRefreshing = {};  // cloud account id → Promise

    function cloudAccounts() { return readJson(localStorage, LS_CLOUD, []); }

    function saveCloudAccounts(list) {
        writeJson(localStorage, LS_CLOUD, list);
        fire('changed');
    }

    function updateCloud(id, patch) {
        const list = cloudAccounts();
        const i = list.findIndex(a => a.id === id);
        if (i < 0) return null;
        list[i] = Object.assign({}, list[i], patch);
        saveCloudAccounts(list);
        return list[i];
    }

    /* An organisation that locked the server (managed configuration) signs in there only, never to WorkSuite Cloud */
    function cloudAllowed() {
        const policy = readJson(localStorage, 'ws:policy', null);
        return !(policy && policy.lockServer && normalizeServer(policy.server));
    }

    /*
     * Where NEW sign-ins go: Cloud's addresses (discovery document, only Cloud's own hosts; OneAuth's answer for
     * this app first, SSO Phase D) and that issuer's checked metadata, kept a day.
     */
    async function cloudMeta(again) {
        const kept = readJson(localStorage, LS_CLOUD_META, null);
        if (!again && kept && kept.meta && kept.config && Date.now() - kept.at < META_TTL) return kept;
        const doc = await http('GET', CLOUD.site + CLOUD.discovery).catch(() => null);
        const base = cloudConfigFor(doc && doc.status === 200 ? doc.json : null, null);
        const native = await http('GET', base.api + CLOUD.native).catch(() => null);
        const config = cloudConfigFor(doc && doc.status === 200 ? doc.json : null, native && native.status === 200 ? native.json : null);
        const res = await http('GET', config.issuer + '/.well-known/openid-configuration');
        if (res.status !== 200) throw new Error(L.wsCloudUnavailable);
        const out = { config: config, meta: checkMetadata(res.json, config.issuer), at: Date.now() };
        writeJson(localStorage, LS_CLOUD_META, out);
        return out;
    }

    /*
     * The checked metadata of the issuer an EXISTING sign-in was made under (account.issuer, pending.issuer):
     * refreshes, userinfo and revocation go there, because OneAuth refuses a refresh at another issuer. Moving
     * new sign-ins (cloudMeta) therefore never signs anybody out. Kept a day per issuer.
     */
    async function issuerMeta(issuer) {
        const found = await cloudMeta().catch(() => null);
        if (found && found.meta.issuer === issuer) return found;
        const key = LS_CLOUD_META + ':' + issuer;
        const kept = readJson(localStorage, key, null);
        if (kept && kept.meta && Date.now() - kept.at < META_TTL) return kept;
        if (!isCloudUrl(issuer)) throw new Error(L.wsCloudUnavailable);
        const res = await http('GET', issuer + '/.well-known/openid-configuration');
        if (res.status !== 200) throw new Error(L.wsCloudUnavailable);
        const out = { config: { issuer: issuer, api: found ? found.config.api : CLOUD.api }, meta: checkMetadata(res.json, issuer), at: Date.now() };
        writeJson(localStorage, key, out);
        return out;
    }

    async function signInWithCloud(opts) {
        opts = opts || {};
        if (!cloudAllowed()) throw new Error(L.wsCloudNotAllowed);
        // already signed in to WorkSuite Cloud here: straight on to its workspace
        const known = cloudAccounts().find(a => !a.signedOut);
        if (known && !opts.again && !opts.signUp) {
            try {
                return await signInToWorkspace(await refreshCloud(known));
            } catch (e) {
                if (!e || !e.signedOut) throw e;
            }
        }
        const found = await cloudMeta();
        const pair = await pkce();
        const state = random(32), nonce = random(32);
        writeJson(localStorage, LS_PENDING, {
            kind: 'cloud', server: CLOUD.site, issuer: found.meta.issuer, verifier: pair.verifier, state: state, nonce: nonce,
            redirect: CLOUD.redirect, at: Date.now(),
        });
        const opened = await openExternal(authorizeUrl(found.meta, {
            challenge: pair.challenge, state: state, nonce: nonce, loginHint: opts.loginHint, signUp: !!opts.signUp,
        }));
        if (!opened.ok) {
            writeJson(localStorage, LS_PENDING, undefined);
            throw new Error(L.wsErrBrowser);
        }
        fire('pending', CLOUD.site);
        return CLOUD.site;
    }

    function cloudCallbackError(back) {
        if (back.error === 'access_denied') return new Error(back.message || L.wsCloudDenied);
        if (back.error === 'issuer') return new Error(L.wsErrStale);
        return new Error(back.message || L.wsErrStale);
    }

    async function finishCloud(pending, params) {
        writeJson(localStorage, LS_PENDING, undefined);
        finishedState = pending.state;
        let onward = false;
        try {
            const back = readCallback(params, pending.issuer);
            if (back.error) throw cloudCallbackError(back);
            const found = await issuerMeta(pending.issuer);
            if (found.meta.issuer !== pending.issuer) throw new Error(L.wsErrStale);
            const res = await postForm(found.meta.token_endpoint, tokenForm({ code: back.code, verifier: pending.verifier, redirect: pending.redirect }));
            if (res.status >= 500) throw new Error(L.wsCloudUnavailable);
            const t = res.status === 200 ? tokensOf(res.json) : null;
            if (!t) throw new Error(L.wsErrStale);
            if (!t.idToken) throw new Error(L.wsErrServer);
            const claims = checkIdToken(t.idToken, { issuer: found.meta.issuer, nonce: pending.nonce });
            const account = await keepCloud(found, claims, t);
            fire('cloud', account);
            await signInToWorkspace(account);
            onward = true;
        } catch (e) {
            fire('error', e);
        } finally {
            if (!onward) fire('pending', null);
        }
    }

    async function keepCloud(found, claims, t) {
        const sub = String(claims.sub);
        const before = cloudAccounts().find(a => a.issuer === found.meta.issuer && a.sub === sub);
        const account = Object.assign({}, before || {}, {
            id: found.meta.issuer + '|' + sub,
            issuer: found.meta.issuer,
            api: found.config.api,
            sub: sub,
            user: { id: sub, name: String(claims.name || claims.email || ''), email: String(claims.email || '') },
            signedOut: false,
            at: Date.now(),
        });
        const kept = await secret('set', cloudSecretKey(account), t.refresh);
        if (!kept || !kept.ok) throw new Error(L.wsCloudNotKept);
        cloudAccess[account.id] = { token: t.access, exp: Date.now() + t.expiresIn * 1000 };
        saveCloudAccounts(cloudAccounts().filter(a => a.id !== account.id).concat([account]));
        return refreshCloud(account, claims.wsc_orgs);
    }

    function cloudSignedOut(account) {
        delete cloudAccess[account.id];
        updateCloud(account.id, { signedOut: true });
        const err = new Error(L.wsCloudExpired);
        err.signedOut = true;
        return err;
    }

    function cloudRefresh(account) {
        if (cloudRefreshing[account.id]) return cloudRefreshing[account.id];
        const run = async () => {
            const stored = await secret('get', cloudSecretKey(account)).catch(() => null);
            if (!stored || !stored.ok) throw cloudSignedOut(account);
            const found = await issuerMeta(account.issuer);
            const res = await postForm(found.meta.token_endpoint, tokenForm({ refresh: stored.value }));
            const t = res.status === 200 ? tokensOf(res.json, stored.value) : null;
            if (t) {
                // the old refresh token is spent: keep the new one before anything else
                await secret('set', cloudSecretKey(account), t.refresh);
                cloudAccess[account.id] = { token: t.access, exp: Date.now() + t.expiresIn * 1000 };
                if (account.signedOut) updateCloud(account.id, { signedOut: false });
                return t.access;
            }
            // invalid_grant: expired, rotated out or revoked (Devices, Connected apps, an administrator)
            if (res.status === 400 || res.status === 401) throw cloudSignedOut(account);
            throw apiError(res, L.wsCloudUnavailable);
        };
        cloudRefreshing[account.id] = run().finally(() => { delete cloudRefreshing[account.id]; });
        return cloudRefreshing[account.id];
    }

    async function cloudToken(account) {
        const a = cloudAccess[account.id];
        if (a && a.exp - Date.now() > 60000) return a.token;
        return cloudRefresh(account);
    }

    /* Cloud's REST API for the account, in its organization (X-WS-Org, as WorkSuite Desktop sends it; `org` names another) */
    async function cloudApi(account, method, url, body, org) {
        const inOrg = org !== undefined && org !== null ? org : account.org;
        const headers = (bearer) => Object.assign({ 'Authorization': 'Bearer ' + bearer }, inOrg ? { 'X-WS-Org': String(inOrg) } : {});
        let res = await http(method, url, body, headers(await cloudToken(account)));
        if (res.status === 401) {
            delete cloudAccess[account.id];
            res = await http(method, url, body, headers(await cloudRefresh(account)));
            if (res.status === 401) throw cloudSignedOut(account);
        }
        if (res.status < 200 || res.status >= 300 || !res.json) {
            const e = apiError(res, res.status >= 500 ? L.wsCloudUnavailable : L.wsErrServer);
            if (res.json && res.json.error && res.json.error.message) e.message = res.json.error.message;
            e.code = (res.json && (res.json.code || (res.json.error && res.json.error.code))) || null;
            throw e;
        }
        return res.json;
    }

    /* /api/v1/me and the organizations' instances (wsc_orgs, from the id_token or userinfo): the account as it is now */
    async function refreshCloud(account, wscOrgs) {
        const me = await cloudApi(account, 'GET', account.api + '/v1/me');
        if (!Array.isArray(wscOrgs)) {
            const found = await issuerMeta(account.issuer);
            const info = found.meta.userinfo_endpoint ? await cloudApi(account, 'GET', found.meta.userinfo_endpoint).catch(() => null) : null;
            wscOrgs = info && Array.isArray(info.wsc_orgs) ? info.wsc_orgs : [];
        }
        const orgs = orgsOf(me, wscOrgs);
        const org = activeOrg(orgs, me.active_organization_id);
        const identity = me.identity || {};
        return updateCloud(account.id, {
            user: { id: account.sub, name: String(identity.name || account.user.name || identity.email || ''), email: String(identity.email || account.user.email || '') },
            accountState: String(me.account_state || ''),
            orgs: orgs,
            org: org ? org.id : null,
            state: cloudState(String(me.account_state || ''), org),
            gateway: gatewayOf(me),
            checked: Date.now(),
        }) || account;
    }

    function cloudStateError(state) {
        const text = { 'setting-up': L.wsCloudSettingUp, failed: L.wsCloudFailed, 'verify-email': L.wsCloudVerifyEmail, none: L.wsCloudNoOrg }[state];
        const e = new Error(text || L.wsCloudSettingUp);
        e.cloudState = state;
        return e;
    }

    /*
     * Signs in to the account's workspace (its organization's WorkSuite instance) through the browser; it finishes
     * like any sign-in here ("signedin"). An organization other than the active one may be named. When that
     * workspace is already signed in here, it is simply the active account again.
     */
    async function signInToWorkspace(account, orgId) {
        const current = cloudAccounts().find(a => a.id === account.id) || account;
        const orgs = current.orgs || [];
        const org = (orgId !== undefined && orgId !== null && orgs.find(o => o.id === String(orgId))) || activeOrg(orgs, current.org);
        const state = cloudState(current.accountState, org);
        if (state !== 'ready' && state !== 'read-only') throw cloudStateError(state);
        const server = normalizeServer(org.url);

        const here = accounts().find(a => a.cloud && a.cloud.account === current.id && a.cloud.org === org.id && !a.signedOut);
        if (here) {
            setActive(here.id);
            fire('signedin', here);
            return here.server;
        }

        await ensureCapable(server);
        const cloudLink = { account: current.id, org: org.id, name: org.name };

        // WorkSuite Cloud's gateway: Office's own session on the instance with no browser. The browser below otherwise.
        const viaGateway = current.gateway ? await gatewaySession(current, org, server, cloudLink).catch(e => {
            if (e && e.signedOut) throw e;
            return null;
        }) : null;
        if (viaGateway) {
            fire('pending', null);
            fire('signedin', viaGateway);
            return server;
        }

        const pair = await pkce();
        const st = random(24);
        writeJson(localStorage, LS_PENDING, {
            server: server, verifier: pair.verifier, state: st, at: Date.now(), via: 'cloud',
            cloud: cloudLink,
        });
        const opened = await openExternal(workspaceSignInUrl(server, { challenge: pair.challenge, state: st, device: deviceName() }));
        if (!opened.ok) {
            writeJson(localStorage, LS_PENDING, undefined);
            throw new Error(L.wsErrBrowser);
        }
        fire('pending', server);
        watchSignIn();
        return server;
    }

    /*
     * The workspace session through WorkSuite Cloud's gateway: POST <gateway>/auth/apps/handoff with the Cloud
     * token and X-WS-Org hands a one-time code for WorkSuite Office's own session on the instance (PKCE S256),
     * exchanged at the instance's /api/auth/apps/exchange as after a browser sign-in. The account, or null when
     * the gateway could not (the caller falls back to the browser); a Cloud sign-in that ended throws.
     */
    async function gatewaySession(account, org, server, cloudLink) {
        const pair = await pkce();
        let handed;
        try {
            handed = await cloudApi(account, 'POST', account.gateway.base + '/auth/apps/handoff', gatewayHandoff(pair.challenge), org.id);
        } catch (e) {
            if (e && e.signedOut) throw e;
            // CLOUD_NOT_LINKED, WORKSPACE_REFUSED_GATEWAY, not ready, an older Cloud: the browser sign-in links or retries
            console.warn('WorkSuite Cloud gateway: ' + ((e && e.code) || (e && e.status) || 'unavailable') + '; signing in in the browser');
            return null;
        }
        const code = handed && handed.data && typeof handed.data.code === 'string' ? handed.data.code : '';
        if (!code) return null;
        const res = await http('POST', server + '/api/auth/apps/exchange', { client: CLIENT, code: code, code_verifier: pair.verifier });
        const data = res.status === 200 && res.json ? res.json.data : null;
        if (!data || !data.user || !data.tokens || !data.tokens.refresh_token) return null;
        return remember(server, data, 'cloud', cloudLink);
    }

    /* GET /api/v1/storage/usage: {used, limit} of the account's organization, in bytes */
    async function cloudStorage(account) {
        const u = await cloudApi(account, 'GET', account.api + '/v1/storage/usage');
        return { used: Number(u.used) || 0, limit: Number(u.limit) || 0 };
    }

    /* Sign out of WorkSuite Cloud: the grant revoked (RFC 7009), the token deleted, and its workspaces signed out here */
    async function signOutCloud(account) {
        try {
            const stored = await secret('get', cloudSecretKey(account)).catch(() => null);
            const found = stored && stored.ok ? await issuerMeta(account.issuer).catch(() => null) : null;
            if (found && found.meta.revocation_endpoint)
                await postForm(found.meta.revocation_endpoint, { token: stored.value, token_type_hint: 'refresh_token', client_id: CLOUD.client }).catch(() => null);
        } finally {
            await secret('delete', cloudSecretKey(account)).catch(() => null);
            delete cloudAccess[account.id];
            saveCloudAccounts(cloudAccounts().filter(a => a.id !== account.id));
            for (const a of accounts().filter(x => x.cloud && x.cloud.account === account.id))
                await signOut(a).catch(() => null);
        }
    }

    /* ------------------------------------------------------------------ *
     * Drive
     * ------------------------------------------------------------------ */

    function shapeFile(f) {
        const name = f.name || '';
        const ext = (f.extension || extOf(name)).toLowerCase();
        const level = f.access ? f.access.level : (f.role || null);
        return {
            kind: 'file',
            id: f.id,
            name: name,
            ext: ext,
            location: f.folder_path || f.folder_name || f.location || '',
            owner: f.owner_name || f.owner || '',
            modified: f.opened_at || f.last_at || f.updated_at || f.modified_at || f.created_at || '',
            level: level,
            starred: !!(f.starred || f.is_favorite),
            org: f.org_id === undefined ? undefined : f.org_id,
            folder: f.folder_id === undefined ? undefined : f.folder_id,
            version: f.version === undefined ? undefined : f.version,
            size: typeof f.size === 'number' ? f.size : (f.size ? Number(f.size) : undefined),
            mime: f.mime_type || '',
            shared: !!f.shared,
            access: f.access && typeof f.access === 'object' ? f.access : undefined,
            ownerId: f.owner_id === undefined ? undefined : f.owner_id,
            deleted: f.deleted_at || '',
            daysLeft: f.days_left === undefined ? undefined : f.days_left,
        };
    }

    function shapeFolder(f) {
        return { kind: 'folder', id: f.id, name: f.name || '', owner: f.owner_name || '', modified: f.updated_at || '',
                 org: f.org_id === undefined ? undefined : f.org_id, location: f.path || '', shared: !!f.shared,
                 access: f.access && typeof f.access === 'object' ? f.access : undefined, ownerId: f.owner_id,
                 size: f.total_size === undefined ? undefined : Number(f.total_size), count: f.file_count === undefined ? undefined : Number(f.file_count),
                 locked: !!f.is_locked };
    }

    /*
     * One list: 'recent' | 'shared' | 'starred' | 'trash' | 'drive' (with folder) | 'search' (with q), for the
     * account's organisation (org_id). Home lists only Office files and PDFs (folders where browsing); Clouds
     * passes `all` for every file. `page` pages Drive's lists (per_page 100): {items, total, page, more}.
     * `access` is the reader's access to the folder shown (null at the top of My Drive).
     */
    async function list(account, view, opts) {
        opts = opts || {};
        let data, items, breadcrumb = null, total = null, folderAccess = null, company = null;
        const org = companyOf(account);
        const orgQ = org ? '&org_id=' + encodeURIComponent(org) : '';
        const page = Math.max(1, opts.page || 1);

        if (view === 'drive') {
            data = await api(account, 'GET', '/api/files/browse?' + (opts.folder ? 'folder_id=' + encodeURIComponent(opts.folder) : '') + orgQ);
            items = (data.folders || []).map(shapeFolder).concat((data.files || []).map(shapeFile));
            breadcrumb = data.breadcrumb || [];
            folderAccess = data.access || null;
            company = data.company || null;
            if (data.locked) folderAccess = Object.assign({}, folderAccess, { locked: true });
        } else
        if (view === 'search') {
            data = await api(account, 'GET', '/api/files/search?limit=100&q=' + encodeURIComponent(opts.q || '') + orgQ);
            items = (data.files || []).map(shapeFile);
        } else {
            const sort = view === 'recent' ? '&sort=opened&dir=desc' : '&sort=modified&dir=desc';
            data = await api(account, 'GET', '/api/drive/list?per_page=100&counts=0&page=' + page + '&view=' + encodeURIComponent(view) + sort + orgQ);
            items = (data.files || []).map(shapeFile);
            total = typeof data.total === 'number' ? data.total : null;
        }

        items = items.filter(i => (opts.all || i.kind === 'folder' || OFFICE_EXT.includes(i.ext)) && inCompany(org, i));
        const result = { items: items, breadcrumb: breadcrumb, access: folderAccess, company: company, total: total, page: page,
                         more: total !== null && page * 100 < total, at: Date.now() };

        if (view !== 'search')
            writeJson(localStorage, cacheKey(account, view, opts), result);
        return result;
    }

    /* the account's own prefix (Sign out / Remove drop it), then the account, server, organisation and place */
    function cacheKey(account, view, opts) {
        opts = opts || {};
        return LS_CACHE + account.id + ':' + driveCacheKey({ server: account.server, user: account.user && account.user.id, org: companyOf(account),
                                                              view: view + (opts.all ? '+all' : ''), folder: opts.folder, page: opts.page });
    }

    function cached(account, view, opts) {
        return view === 'search' ? null : readJson(localStorage, cacheKey(account, view, opts || {}), null);
    }

    /* ------------------------------------------------------------------ *
     * pictures of documents
     * ------------------------------------------------------------------ */

    // A picture's address (the server's signed /media link) is good for five hours at least; kept for four.
    const THUMB_TTL = 4 * 3600 * 1000;

    function thumbsKey(account) { return LS_CACHE + account.id + ':thumbs'; }

    /* Only an address on the account's own server, or https: the page loads it as an image, nothing more. */
    function pictureUrl(account, url) {
        return typeof url === 'string' && (url.indexOf(account.server + '/') === 0 || /^https:\/\//i.test(url)) ? url : null;
    }

    /* The pictures last seen for this account, id → address, while they are still good: the cached list shows them. */
    function cachedThumbs(account) {
        const all = readJson(localStorage, thumbsKey(account), {}) || {}, out = {}, now = Date.now();
        Object.keys(all).forEach(id => { if (all[id] && now - all[id].at < THUMB_TTL) out[id] = all[id].url; });
        return out;
    }

    /*
     * Pictures for these files (POST /api/files/office/thumbs): { thumbs: {id: address or null}, pending: [ids] }.
     * Only files the person may preview are answered. With `make` the server draws a few that have none, top
     * rows first; `pending` are the ones still to ask for.
     */
    async function thumbs(account, ids, make) {
        const data = await api(account, 'POST', '/api/files/office/thumbs', { ids: ids.slice(0, 100), make: !!make });
        const got = {}, now = Date.now();
        const all = readJson(localStorage, thumbsKey(account), {}) || {};

        Object.keys((data && data.thumbs) || {}).forEach(id => {
            got[id] = pictureUrl(account, data.thumbs[id]);
            if (got[id]) all[id] = { url: got[id], at: now };
            else delete all[id];
        });
        Object.keys(all).forEach(id => { if (!all[id] || now - all[id].at >= THUMB_TTL) delete all[id]; });
        writeJson(localStorage, thumbsKey(account), all);

        return { thumbs: got, pending: Array.isArray(data && data.pending) ? data.pending : [] };
    }

    /*
     * Editor tabs and accounts (docs/accounts.md, "Editor tabs"). The desktop SDK gives every tab the one CEF
     * request context, so the tabs of a server share its web cookies whichever account opened them. To keep
     * accounts apart anyway, a server's editor tabs belong to one account at a time: LS_TAB_OWNER records
     * which. Opening a document of that server as another account first ends the server's web session
     * (portal:logout: its tabs close, asking about unsaved changes, and its cookies are deleted), after the
     * person agrees (confirmAccountSwitch, the start page's dialog). Sign out and Remove of the owner end it
     * too, even when another account of that server is still signed in.
     */
    const LS_TAB_OWNER = 'ws:tab-owner';
    const sessionEnds = {};     // server -> [resolve(true|false)] while a portal:logout runs
    const SESSION_END_TIMEOUT = 120000;

    function tabOwners() {
        const o = readJson(localStorage, LS_TAB_OWNER, {});
        return o && typeof o === 'object' ? o : {};
    }

    function setTabOwner(server, id) {
        const o = tabOwners();
        if (id) o[server] = id; else delete o[server];
        try { localStorage.setItem(LS_TAB_OWNER, JSON.stringify(o)); } catch { /* only a hint */ }
    }

    /* the server's web session ended (true) or the person kept its tabs (false; macOS sends no answer then) */
    function endServerSession(server) {
        return new Promise(resolve => {
            const waiting = sessionEnds[server] = sessionEnds[server] || [];
            waiting.push(resolve);
            if (waiting.length > 1) return;     // one logout per server at a time
            const timer = setTimeout(() => settleSession(server, false), SESSION_END_TIMEOUT);
            if (timer && timer.unref) timer.unref();
            window.sdk && window.sdk.execCommand && window.sdk.execCommand('portal:logout', JSON.stringify({ domain: server }));
        });
    }

    function settleSession(server, ended) {
        const waiting = sessionEnds[server];
        if (!waiting) return;
        delete sessionEnds[server];
        if (ended && tabOwners()[server]) setTabOwner(server, null);
        waiting.forEach(f => f(ended));
    }

    /* the account's own sign-out: end the server's web session when its tabs are this account's, or nobody else uses it */
    function endSessionOf(account, othersOnServer) {
        const owner = tabOwners()[account.server];
        if (owner === account.id || !othersOnServer) {
            if (owner) setTabOwner(account.server, null);
            window.sdk && window.sdk.execCommand && window.sdk.execCommand('portal:logout', JSON.stringify({ domain: account.server }));
        }
    }

    /* before opening a tab as `account`: the server's tabs are someone else's? Ask, then end that session */
    async function claimServerTabs(account) {
        const owner = tabOwners()[account.server];
        if (!owner || owner === account.id) return true;
        const from = accounts().find(a => a.id === owner) || { id: owner, server: account.server, user: { name: '' } };
        const ask = (window.WorkSuite && window.WorkSuite.confirmAccountSwitch) ||
                    (window.WorkSuiteShell && window.WorkSuiteShell.confirmAccountSwitch);
        const agreed = typeof ask === 'function' ? await Promise.resolve(ask(account, from)).catch(() => false) : true;
        if (!agreed) return false;
        return endServerSession(account.server);
    }

    /*
     * `extra.version`: an old version, read-only (DRV-09). `file.src`: a copy that is not in Drive (a mail
     * attachment, LNK-05), read from the server with this sign-in; Save asks for a Drive folder.
     */
    async function open(account, file, extra) {
        extra = extra || {};
        const webOpen = WEB_OPEN[String(file.ext || extOf(file.name) || '').toLowerCase()];
        if (webOpen && !extra.version && !file.src) {
            openInBrowser(account, webOpen(file.id));
            return;
        }
        // oda-shell (SHL-08): Settings › WorkSuite › "Open WorkSuite Drive documents in" the browser
        if (!extra.version && !file.src && readJson(localStorage, 'ws:pref:openIn', 'office') === 'browser') {
            openInBrowser(account, '/editor/' + encodeURIComponent(file.id));
            return;
        }
        if (!(await claimServerTabs(account))) {
            const e = new Error(L.wsxSwitchKept || 'The documents of the other account stay open.');
            e.code = 'account-switch-cancelled';
            throw e;
        }
        const pair = await pkce();
        const handed = await api(account, 'POST', '/api/auth/apps/handoff',
                                 { client: EDITOR_CLIENT, code_challenge: pair.challenge, code_challenge_method: 'S256' });

        let next = file.src
            ? '/editor/source?src=' + encodeURIComponent(file.src) + '&name=' + encodeURIComponent(file.name) + '&save=drive'
            : '/editor/' + encodeURIComponent(file.id) + '?name=' + encodeURIComponent(file.name);
        if (file.level === 'view') next += '&mode=VIEW';
        if (extra.version) next += '&version=' + encodeURIComponent(extra.version);

        const fragment = 'code=' + encodeURIComponent(handed.code) + '&verifier=' + encodeURIComponent(pair.verifier) +
                         '&uid=' + encodeURIComponent(account.user.id) + '&next=' + encodeURIComponent(next);

        window.sdk.command('open:recent', JSON.stringify({
            id: -1,
            name: file.name,
            path: account.server + '/desktop/office/session#' + fragment,
            type: formatOf(file.ext || extOf(file.name)),
            cloud: account.server,
            recovery: false,
        }));
        setTabOwner(account.server, account.id);

        if (!file.src && !extra.version)
            api(account, 'POST', '/api/drive/opened/' + encodeURIComponent(file.id)).catch(() => {});
    }

    async function create(account, type, name, folder) {
        const ext = { word: 'docx', cell: 'xlsx', slide: 'pptx' }[type];
        const data = await api(account, 'POST', '/api/files/create', { type: ext, name: name, folder_id: folder || null });
        const file = shapeFile(data.file || data);
        if (!file.name) file.name = name + '.' + ext;
        if (!file.ext) file.ext = ext;
        return file;
    }

    function folders(account, folder) {
        return api(account, 'GET', '/api/files/browse' + (folder ? '?folder_id=' + encodeURIComponent(folder) : ''))
            .then(d => ({ breadcrumb: d.breadcrumb || [], folders: (d.folders || []).map(shapeFolder), access: d.access }));
    }

    /* one file, by id: for "Open in WorkSuite Office" links */
    function details(account, id) {
        return api(account, 'GET', '/api/files/' + encodeURIComponent(id) + '/details').then(d => {
            const file = shapeFile(d.file || d);
            if (!file.id) file.id = id;
            return file;
        });
    }

    function star(account, file, on) {
        return api(account, 'POST', '/api/drive/star', { type: file.kind === 'folder' ? 'folder' : 'file', id: file.id, on: !!on });
    }

    /* ------------------------------------------------------------------ *
     * Clouds › WorkSuite Drive: folders, the bin, preview, download, upload, activity
     * ------------------------------------------------------------------ */

    /* POST /api/folders {name, parent_id}: needs "add_files" on the parent */
    function createFolder(account, name, parent) {
        return api(account, 'POST', '/api/folders', { name: name, parent_id: parent || null }).then(d => shapeFolder(d || {}));
    }

    /* DELETE /api/files/{id}/purge: out of the bin for good (the server refuses under a legal hold) */
    function purge(account, file) {
        return api(account, 'DELETE', '/api/files/' + encodeURIComponent(file.id) + '/purge');
    }

    const absolute = (account, u) => (typeof u === 'string' && u ? (u.charAt(0) === '/' ? account.server + u : u) : null);

    /*
     * GET /api/drive/preview/{id}: the viewer's signed addresses (/media/<token>, good for an hour or two).
     * {url (a PDF, an image…), download (null when the reader may not download), kind, mime, size}
     */
    async function preview(account, file) {
        const d = await api(account, 'GET', '/api/drive/preview/' + encodeURIComponent(file.id));
        const url = absolute(account, d && d.url);
        const download = absolute(account, d && d.download_url);
        return { url: pictureUrl(account, url), download: pictureUrl(account, download), kind: (d && d.preview) || '', mime: (d && d.mime) || '', size: (d && d.size) || 0 };
    }

    /* GET /api/drive/activity/{file|folder}/{id}: the item's timeline as the reader may see it */
    async function activity(account, item) {
        const d = await api(account, 'GET', '/api/drive/activity/' + (item.kind === 'folder' ? 'folder' : 'file') + '/' + encodeURIComponent(item.id));
        return ((d && d.activity) || []).map(a => ({ id: a.id, summary: String(a.summary || ''), actor: a.actor && a.actor.name ? String(a.actor.name) : '',
                                                     at: a.at || a.created_at || '', kind: a.kind || '' }));
    }

    /*
     * Upload one file into a folder (Drive's resumable uploads): POST /api/uploads/init, each part through the app
     * (worksuite:transfer, a multipart POST to /api/uploads/{id}/chunk with the token, which this file:// page
     * cannot make itself), then POST /api/uploads/{id}/complete (202 while the server assembles it: asked again).
     * `send(part)` is the page's transfer: (url, token, index, base64) → {status, body}. `onProgress(bytes)`.
     * `cancelled()` stops between parts and aborts the session.
     */
    async function upload(account, blob, folder, hooks) {
        hooks = hooks || {};
        const size = blob.size || 0;
        const chunk = hooks.chunk || 1024 * 1024;
        const total = Math.max(1, Math.ceil(size / chunk));
        const started = await api(account, 'POST', '/api/uploads/init', {
            filename: blob.name, total_size: size, chunk_size: chunk, total_chunks: total, folder_id: folder || null,
            mime_type: blob.type || null, client_key: hooks.key || null,
        });
        const id = started && started.upload_id;
        if (!id || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error(utils.Lang.wsErrServer);
        const have = new Set((started.received_chunks || []).map(Number));
        let sent = 0;
        for (let i = 0; i < total; i++) {
            const end = Math.min(size, (i + 1) * chunk);
            if (hooks.cancelled && hooks.cancelled()) {
                api(account, 'POST', '/api/uploads/' + id + '/abort', {}).catch(() => {});
                const e = new Error('cancelled');
                e.cancelled = true;
                throw e;
            }
            if (!have.has(i)) {
                const part = await readBase64(blob.slice(i * chunk, end));
                let r = await hooks.send(account.server + '/api/uploads/' + id + '/chunk', await token(account), i, part);
                if (r.status === 401) {
                    delete access[account.id];
                    r = await hooks.send(account.server + '/api/uploads/' + id + '/chunk', await refresh(account), i, part);
                }
                if (r.status < 200 || r.status >= 300) {
                    let json = null;
                    try { json = JSON.parse(r.body || 'null'); } catch (e) { /* not JSON */ }
                    throw apiError({ status: r.status, json: json });
                }
            }
            sent = end;
            hooks.onProgress && hooks.onProgress(sent);
        }
        hooks.onFinishing && hooks.onFinishing();
        for (let round = 0; round < 60; round++) {
            const res = await http('POST', account.server + '/api/uploads/' + id + '/complete', {}, { 'Authorization': 'Bearer ' + await token(account) });
            if (res.status === 202) { await new Promise(ok => setTimeout(ok, 1500)); continue; }
            if (res.status < 200 || res.status >= 300 || !res.json || res.json.status === 'error') throw apiError(res);
            const d = res.json.data || {};
            return { id: d.file_id, name: d.name || blob.name, size: d.size, quarantined: !!d.quarantined };
        }
        throw new Error(utils.Lang.wsErrServer);
    }

    function readBase64(blob) {
        return new Promise((resolve, reject) => {
            const r = new FileReader();
            r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
            r.onerror = () => reject(new Error(utils.Lang.wsErrServer));
            r.readAsDataURL(blob);
        });
    }

    function requestEdit(account, file) {
        return api(account, 'POST', '/api/drive/access/file/' + encodeURIComponent(file.id) + '/request-edit', {});
    }

    /* ------------------------------------------------------------------ *
     * Drive actions in the app (DRV-08…10, G-09), over Drive's own routes
     * ------------------------------------------------------------------ */

    /* PUT /api/files/{id} {name}: needs "rename"; the open editor tabs take the new title (office/meta) */
    async function rename(account, file, name) {
        if (file.kind === 'folder')
            return api(account, 'PUT', '/api/folders/' + encodeURIComponent(file.id), { name: name }).then(d => shapeFolder(d || {}));
        const data = await api(account, 'PUT', '/api/files/' + encodeURIComponent(file.id), { name: name });
        api(account, 'POST', '/api/files/' + encodeURIComponent(file.id) + '/office/meta', {}).catch(() => {});
        return shapeFile(data || {});
    }

    /* PUT /api/files/{id} {folder_id}: needs "move" here and "add_files" there; null is the top of My Drive */
    function move(account, file, folder) {
        if (file.kind === 'folder')
            return api(account, 'POST', '/api/folders/' + encodeURIComponent(file.id) + '/move', { parent_id: folder || null }).then(d => shapeFolder(d || {}));
        return api(account, 'PUT', '/api/files/' + encodeURIComponent(file.id), { folder_id: folder || null }).then(d => shapeFile(d || {}));
    }

    /* POST /api/files/{id}/copy: "<name> (copy)" beside it, or at the top of My Drive where it may not add */
    function copy(account, file) {
        if (file.kind === 'folder')
            return api(account, 'POST', '/api/folders/' + encodeURIComponent(file.id) + '/copy', {}).then(d => shapeFolder((d && d.folder) || d || {}));
        return api(account, 'POST', '/api/files/' + encodeURIComponent(file.id) + '/copy', {}).then(d => shapeFile(d || {}));
    }

    /* DELETE /api/files/{id}: to the bin (soft); POST /api/files/{id}/restore takes it back */
    function trash(account, file) {
        if (file.kind === 'folder') return api(account, 'DELETE', '/api/folders/' + encodeURIComponent(file.id));
        return api(account, 'DELETE', '/api/files/' + encodeURIComponent(file.id));
    }

    function untrash(account, file) {
        if (file.kind === 'folder') return api(account, 'POST', '/api/folders/' + encodeURIComponent(file.id) + '/restore', {});
        return api(account, 'POST', '/api/files/' + encodeURIComponent(file.id) + '/restore', {});
    }

    /*
     * GET /api/files/{id}/versions: newest first, the head marked current. Each: {id (snapshot row; null for the
     * head), version, author, at, label, client ('office'|'web'|'desktop'|'mobile'|… when the server says), openable}.
     */
    async function versions(account, file) {
        const d = await api(account, 'GET', '/api/files/' + encodeURIComponent(file.id) + '/versions');
        const shape = (v, head) => ({
            id: head ? null : v.id,
            version: v.version,
            author: v.author || '',
            at: v.made_at || v.created_at || v.updated_at || '',
            label: v.label || '',
            client: typeof v.client === 'string' ? v.client : '',
            current: !!head,
            openable: !head && v.openable === true,
        });
        const seen = {};
        const out = d && d.current ? [shape(d.current, true)] : [];
        if (d && d.current) seen[d.current.version] = true;
        ((d && d.history) || []).forEach(v => {
            if (seen[v.version]) return;
            seen[v.version] = true;
            out.push(shape(v, false));
        });
        return out;
    }

    /* POST /api/files/{id}/versions/{row}/restore: a new version made from the old one (needs "edit"); nothing is lost */
    function restoreVersion(account, file, version) {
        return api(account, 'POST', '/api/files/' + encodeURIComponent(file.id) + '/versions/' + encodeURIComponent(version.id) + '/restore', {});
    }

    /* An old version, read-only in an editor tab: only where the server marks it openable (see server needs) */
    function openVersion(account, file, version) {
        return open(account, Object.assign({}, file, { level: 'view' }), { version: version.id });
    }

    /* GET /api/drive/access/file/{id}: item, may {share, manage}, grants, inherited, notify_defaults */
    function fileAccess(account, file) {
        return api(account, 'GET', '/api/drive/access/file/' + encodeURIComponent(file.id));
    }

    /* GET …/principals?q=: people, teams, departments, roles, companies the file may be shared with */
    function principals(account, file, q) {
        return api(account, 'GET', '/api/drive/access/file/' + encodeURIComponent(file.id) + '/principals?q=' + encodeURIComponent(q || ''));
    }

    /* POST …/grants {principal_type, principal_id, level, notify, message} */
    function grant(account, file, principal, level, notify, message) {
        return api(account, 'POST', '/api/drive/access/file/' + encodeURIComponent(file.id) + '/grants', {
            principal_type: principal.type, principal_id: principal.id, level: level, effect: 'allow', notify: !!notify, message: message || '',
        });
    }

    function changeGrant(account, file, grantId, level) {
        return api(account, 'PUT', '/api/drive/access/file/' + encodeURIComponent(file.id) + '/grants/' + encodeURIComponent(grantId), { level: level });
    }

    function revokeGrant(account, file, grantId) {
        return api(account, 'DELETE', '/api/drive/access/file/' + encodeURIComponent(file.id) + '/grants/' + encodeURIComponent(grantId));
    }

    /* The file's address in WorkSuite Drive: what "Copy link" copies. A link never grants more than view. */
    function fileLink(account, file) {
        return account.server + '/files?file=' + encodeURIComponent(file.id);
    }

    /* ------------------------------------------------------------------ *
     * companies (DRV-11, G-10): an account's lists, scoped to one company or all
     * ------------------------------------------------------------------ */

    /* GET /api/drive/sharing/companies: the companies the person belongs to, [{id, name}] */
    async function companies(account) {
        const d = await api(account, 'GET', '/api/drive/sharing/companies');
        const list = ((d && d.companies) || []).filter(c => c && c.id !== undefined).map(c => ({ id: c.id, name: String(c.name || '') }));
        updateAccount(account.id, { companies: list });
        return list;
    }

    /* The company the account's lists are scoped to; null is All companies */
    function companyOf(account) {
        const a = account && accounts().find(x => x.id === account.id);
        return a && a.org !== undefined && a.org !== null && a.org !== '' ? a.org : null;
    }

    function setCompany(account, org) {
        updateAccount(account.id, { org: org === null || org === undefined || org === '' ? null : org });
        fire('changed');
    }

    /* Items the server did not say the company of stay listed: the server is the one that scopes */
    function inCompany(org, item) {
        return !org || item.org === undefined || item.org === null || String(item.org) === String(org);
    }

    /* ------------------------------------------------------------------ *
     * templates (DOC-06, G-18): the server's office/templates gallery
     * ------------------------------------------------------------------ */

    const KIND_OF_TYPE = { word: 'document', cell: 'spreadsheet', slide: 'presentation' };

    /* GET /api/files/office/templates?kind=: [{id, name, kind, extension, scope: system|organization, category, organization_id}] */
    async function templates(account, type) {
        const d = await api(account, 'GET', '/api/files/office/templates?kind=' + encodeURIComponent(KIND_OF_TYPE[type] || ''));
        return ((d && d.templates) || []).filter(t => t && t.id !== undefined && (!t.kind || t.kind === KIND_OF_TYPE[type]));
    }

    /* POST /api/files/office/new {type, template_id, folder_id, name} → the new file */
    async function createFromTemplate(account, type, template, name, folder) {
        const d = await api(account, 'POST', '/api/files/office/new',
                            { type: KIND_OF_TYPE[type], template_id: template ? String(template.id) : '', name: name, folder_id: folder || null });
        const file = shapeFile((d && d.file) || {});
        const ext = { word: 'docx', cell: 'xlsx', slide: 'pptx' }[type];
        if (!file.ext) file.ext = ext;
        if (!file.name) file.name = name + '.' + ext;
        return file;
    }

    function openInBrowser(account, path) {
        window.open(account.server + (path || '/files'));
    }

    /*
     * The sidebar's WorkSuite item. The app decides ("worksuite:app"): WorkSuite Desktop on its
     * Home (worksuite://home) when something here opens worksuite:// links, otherwise this
     * address in the browser — the server of the account in use, or WorkSuite's.
     */
    function openApp() {
        const account = active();
        const web = (account ? account.server : defaultServer()) + '/';

        if (window.sdk && window.sdk.command) window.sdk.command('worksuite:app', JSON.stringify({ web: web }));
        else window.open(web);
    }

    /* ------------------------------------------------------------------ *
     * links from the app: worksuiteoffice://auth/callback, worksuiteoffice://open
     * ------------------------------------------------------------------ */

    /*
     * worksuiteoffice://open, contract v1 (LNK-04/05, G-06; worksuite-desktop shared/office-open.ts):
     *   ?v=1&server=<origin>&uid=<user id>[&org=<id>]&file=<Drive file id>&name=<name>[&mode=edit|view]
     *   ?v=1&server=<origin>&uid=<user id>[&org=<id>]&src=</api/… or /media/… path>&name=<name>
     * and the older ?file=<id>&server=<host>[&name=] (and open/<id>). A src is a path on that server, never an
     * address of its own, so the copy is read only from the account's server. A link of a later version (v > 1)
     * is read as far as v1 goes.
     */
    function parseOpenLink(url, route) {
        const q = url.searchParams;
        const v = parseInt(q.get('v') || '0', 10) || 0;
        const server = normalizeServer(q.get('server'));
        const uid = q.get('uid');
        const org = q.get('org');
        const mode = (q.get('mode') || '').toLowerCase();
        const name = (q.get('name') || '').slice(0, 255);
        const id = q.get('file') || (route.indexOf('open/') === 0 ? route.split('/')[1] : '');
        const srcRaw = q.get('src') || '';
        const src = /^\/(api|media)\/[^\s]*$/.test(srcRaw) && srcRaw.indexOf('//') < 0 && srcRaw.indexOf('/../') < 0 ? srcRaw : '';

        if (!id && !src) return null;
        if (id && !/^[0-9]{1,18}$/.test(id)) return null;
        return {
            v: v,
            id: id || null,
            src: id ? '' : src,
            server: server,
            uid: uid && /^[0-9A-Za-z_-]{1,64}$/.test(uid) ? uid : null,
            org: org && /^[0-9]{1,18}$/.test(org) ? org : null,
            mode: mode === 'view' || mode === 'edit' ? mode : '',
            name: name,
        };
    }

    function onLink(link) {
        let url;
        try { url = new URL(link); } catch (e) { return; }
        const route = (url.host + url.pathname).replace(/\/+$/, '');

        if (route === 'auth/callback') {
            finishSignIn(url.searchParams);
        } else
        if (route === 'open' || route.indexOf('open/') === 0) {
            const parsed = parseOpenLink(url, route);
            if (parsed) fire('openlink', parsed);
        }
    }

    // a sign-in still waiting when the start page (re)loads goes on being collected
    setTimeout(watchSignIn, 0);
    setTimeout(refreshCapabilities, 0);
    const capsTimer = setInterval(refreshCapabilities, 60 * 60 * 1000);
    if (capsTimer && capsTimer.unref) capsTimer.unref(); // node (tests): do not keep the process alive

    if (window.sdk && window.sdk.on) {
        window.sdk.on('on_native_message', (cmd, param) => {
            if (cmd === 'worksuite:secret') {
                let reply = null;
                try { reply = JSON.parse(param); } catch (e) { return; }
                const waiting = reply && secretWaiting[reply.req];
                if (reply && typeof reply.store === 'string' && reply.store !== secretStore) {
                    // AUTH-13: "file" when no Secret Service runs on Linux; the page warns about it
                    secretStore = reply.store;
                    try { localStorage.setItem(LS_SECRET_STORE, secretStore); } catch (e) { /* only a hint */ }
                    fire('changed');
                }
                if (waiting) {
                    delete secretWaiting[reply.req];
                    waiting(reply);
                }
            } else
            if (cmd === 'worksuite:broker') {
                let reply = null;
                try { reply = JSON.parse(param); } catch (e) { return; }
                const waiting = reply && brokerWaiting[reply.req];
                if (waiting) {
                    delete brokerWaiting[reply.req];
                    waiting(reply);
                }
            } else
            if (cmd === 'worksuite:link') {
                onLink(param);
            } else
            if (cmd === 'portal:logout' || cmd === 'portal:logout:cancel') {
                // the end of a portal:logout: "portal:logout" <server> once its tabs closed and its cookies went,
                // "portal:logout:cancel" <the request> when the person kept a tab (Windows, Linux)
                const text = String(param || '');
                Object.keys(sessionEnds).forEach(server => {
                    if (cmd === 'portal:logout' ? normalizeServer(text) === server || text === server : text.indexOf(server) >= 0)
                        settleSession(server, cmd === 'portal:logout');
                });
            } else
            if (cmd === 'worksuite:share') {
                // "Share" in a Drive editor tab (DRV-10): {server: the tab's own origin, file}
                let req = null;
                try { req = JSON.parse(param); } catch (e) { return; }
                const server = req && normalizeServer(req.server);
                if (server && req.file && /^[0-9]{1,18}$/.test(String(req.file))) fire('share', { server: server, id: String(req.file) });
            } else
            if (cmd === 'worksuite:desktop') {
                desktopWaiting.slice().forEach(f => f(param));
            } else
            if (cmd === 'worksuite:open') {
                let reply = null;
                try { reply = JSON.parse(param); } catch (e) { return; }
                const waiting = reply && openWaiting[reply.req];
                if (waiting) {
                    delete openWaiting[reply.req];
                    waiting(reply);
                }
            }
        });
    }

    window.WorkSuite = {
        get DEFAULT_SERVER() { return defaultServer(); },
        BUILT_IN_SERVER: DEFAULT_SERVER,
        TYPES: TYPES,
        on: on,
        off: off,
        accounts: accounts,
        active: active,
        setActive: setActive,
        signIn: signIn,
        signInWithDesktop: signInWithDesktop,
        signInWithBroker: signInWithBroker,
        osBroker: osBroker,
        /* WorkSuite Cloud: a Personal account and its cloud */
        CLOUD: CLOUD,
        signInWithCloud: signInWithCloud,
        cloudAllowed: cloudAllowed,
        cloudAccounts: cloudAccounts,
        refreshCloud: refreshCloud,
        signInToWorkspace: signInToWorkspace,
        cloudStorage: cloudStorage,
        signOutCloud: signOutCloud,
        finishWithCode: finishWithCode,
        desktopAccounts: desktopAccounts,
        cancelSignIn: cancelSignIn,
        pendingSignIn: pendingSignIn,
        signOut: signOut,
        remove: signOut,
        signOutOnly: signOutOnly,
        reconnect: reconnect,
        checkServer: checkServer,
        capability: capability,
        has: has,
        refreshCapabilities: refreshCapabilities,
        secretStoreKind: secretStoreKind,
        accessToken: token,
        api: api,
        MIN_SERVER: MIN_SERVER,
        normalizeServer: normalizeServer,
        list: list,
        cached: cached,
        thumbs: thumbs,
        cachedThumbs: cachedThumbs,
        open: open,
        create: create,
        folders: folders,
        details: details,
        star: star,
        requestEdit: requestEdit,
        openInBrowser: openInBrowser,
        rename: rename,
        move: move,
        copy: copy,
        trash: trash,
        untrash: untrash,
        versions: versions,
        restoreVersion: restoreVersion,
        openVersion: openVersion,
        access: fileAccess,
        principals: principals,
        grant: grant,
        changeGrant: changeGrant,
        revokeGrant: revokeGrant,
        fileLink: fileLink,
        companies: companies,
        companyOf: companyOf,
        setCompany: setCompany,
        inCompany: inCompany,
        templates: templates,
        createFromTemplate: createFromTemplate,
        createFolder: createFolder,
        purge: purge,
        preview: preview,
        activity: activity,
        upload: upload,
        _parseOpenLink: (link) => { const u = new URL(link); return parseOpenLink(u, (u.host + u.pathname).replace(/\/+$/, '')); },
        openApp: openApp,
        /* set by the start page (shell.js): (toAccount, fromAccount) -> Promise<boolean> */
        confirmAccountSwitch: null,
        tabOwner: (server) => tabOwners()[server] || null,
        typeOf: typeOf,
        extOf: extOf,
        /* oda-shell: Settings › WorkSuite and offline editing (SHL-08, DOC-07) */
        token: token,
        api: api,
        /* for tests */
        _remember: remember,
        _secretKey: secretKey,
        _sha256Ascii: sha256Ascii,
        _capabilityOf: capabilityOf,
        _compareVersions: compareVersions,
        _onLink: onLink,
        _poll: poll,
    };
}();
