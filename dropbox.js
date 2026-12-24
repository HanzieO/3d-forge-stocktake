/* Dropbox client for the stock-take app.
   Real mode: PKCE OAuth, no app secret, CORS-safe API calls.
   Mock mode: local fake used for testing without a Dropbox login. */
(function (global) {
  const TOKEN_URL = 'https://api.dropboxapi.com/oauth2/token';
  const AUTH_URL = 'https://www.dropbox.com/oauth2/authorize';
  const API = 'https://api.dropboxapi.com/2';
  const CONTENT = 'https://content.dropboxapi.com/2';
  const SCOPES = ['files.metadata.read', 'files.content.write'];
  const MOCK_KEY = '3dforge_dropbox_mock_v1';

  function b64url(bytes) {
    let s = '';
    bytes.forEach((b) => { s += String.fromCharCode(b); });
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function randomVerifier() {
    const bytes = new Uint8Array(64);
    crypto.getRandomValues(bytes);
    return b64url(bytes).slice(0, 128);
  }

  async function sha256Bytes(data) {
    const buf = data instanceof ArrayBuffer ? data : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    return new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  }

  async function sha256Hex(data) {
    const bytes = await sha256Bytes(data);
    return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function dropboxContentHash(bytes) {
    const block = 4 * 1024 * 1024;
    if (!bytes.length) return sha256Hex(new Uint8Array());
    const hashes = [];
    for (let i = 0; i < bytes.length; i += block) {
      hashes.push(await sha256Bytes(bytes.subarray(i, Math.min(i + block, bytes.length))));
    }
    const joined = new Uint8Array(hashes.length * 32);
    hashes.forEach((h, i) => joined.set(h, i * 32));
    return sha256Hex(joined);
  }

  async function pkceChallenge(verifier) {
    const digest = await sha256Bytes(new TextEncoder().encode(verifier));
    return b64url(digest);
  }

  function corsUrl(base, argObj, token) {
    const url = new URL(base);
    if (argObj !== undefined) url.searchParams.set('arg', JSON.stringify(argObj));
    if (token) url.searchParams.set('authorization', 'Bearer ' + token);
    url.searchParams.set('reject_cors_preflight', 'true');
    return url.toString();
  }

  async function parseDropboxResponse(res) {
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) { json = { error_summary: text }; }
    if (!res.ok) {
      const err = new Error((json && (json.error_summary || json.error_description || json.error)) || ('Dropbox HTTP ' + res.status));
      err.status = res.status;
      err.body = json;
      throw err;
    }
    return json;
  }

  function loadMock() {
    try {
      const raw = localStorage.getItem(MOCK_KEY);
      if (raw) return JSON.parse(raw);
    } catch (e) {}
    return { folders: {}, files: {} };
  }

  function saveMock(state) {
    localStorage.setItem(MOCK_KEY, JSON.stringify(state));
  }

  function mockNorm(path) {
    let p = String(path || '').trim();
    if (!p.startsWith('/')) p = '/' + p;
    if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
    return p;
  }

  const MockDropbox = {
    isMock: true,
    reset() { saveMock({ folders: { '/': true }, files: {} }); },
    snapshot() { return loadMock(); },
    async ensureFolder(path) {
      const state = loadMock();
      const parts = mockNorm(path).split('/').filter(Boolean);
      let cur = '';
      parts.forEach((part) => {
        cur += '/' + part;
        state.folders[cur] = true;
      });
      saveMock(state);
    },
    async listFolder(path) {
      const state = loadMock();
      const folder = mockNorm(path);
      if (!state.folders[folder] && folder !== '/') {
        const err = new Error('path/not_found/');
        err.status = 409;
        throw err;
      }
      const prefix = folder === '/' ? '/' : folder + '/';
      const entries = [];
      Object.keys(state.files).forEach((p) => {
        if (p.startsWith(prefix) && p.slice(prefix.length).indexOf('/') === -1) {
          const f = state.files[p];
          entries.push({
            '.tag': 'file',
            name: p.split('/').pop(),
            path_display: p,
            path_lower: p.toLowerCase(),
            content_hash: f.content_hash,
            size: f.size,
            rev: f.rev
          });
        }
      });
      Object.keys(state.folders).forEach((p) => {
        if (p !== folder && p.startsWith(prefix) && p.slice(prefix.length).indexOf('/') === -1) {
          entries.push({ '.tag': 'folder', name: p.split('/').pop(), path_display: p, path_lower: p.toLowerCase() });
        }
      });
      return entries;
    },
    async getMetadata(path) {
      const state = loadMock();
      const p = mockNorm(path);
      if (state.files[p]) {
        const f = state.files[p];
        return { '.tag': 'file', name: p.split('/').pop(), path_display: p, content_hash: f.content_hash, size: f.size, rev: f.rev };
      }
      if (state.folders[p]) return { '.tag': 'folder', name: p.split('/').pop(), path_display: p };
      const err = new Error('path/not_found/');
      err.status = 409;
      throw err;
    },
    async upload(path, bytes, mode) {
      const state = loadMock();
      const p = mockNorm(path);
      const parent = p.slice(0, p.lastIndexOf('/')) || '/';
      if (parent !== '/' && !state.folders[parent]) {
        const err = new Error('path/not_found/');
        err.status = 409;
        throw err;
      }
      const hash = await dropboxContentHash(bytes);
      const existing = state.files[p];
      if (existing) {
        if (existing.content_hash === hash) {
          return { name: p.split('/').pop(), path_display: p, content_hash: hash, size: bytes.length, rev: existing.rev };
        }
        if (mode !== 'overwrite') {
          const err = new Error('path/conflict/file/');
          err.status = 409;
          throw err;
        }
      }
      const rev = Math.random().toString(16).slice(2, 12);
      state.files[p] = { content_hash: hash, size: bytes.length, rev }; 
      saveMock(state);
      return { name: p.split('/').pop(), path_display: p, content_hash: hash, size: bytes.length, rev };
    },
    async move(fromPath, toPath) {
      const state = loadMock();
      const from = mockNorm(fromPath);
      const to = mockNorm(toPath);
      if (!state.files[from]) {
        const err = new Error('from_lookup/not_found/');
        err.status = 409;
        throw err;
      }
      if (state.files[to] && to !== from) {
        const err = new Error('to/conflict/file/');
        err.status = 409;
        throw err;
      }
      state.files[to] = state.files[from];
      if (to !== from) delete state.files[from];
      saveMock(state);
      return { metadata: { path_display: to, content_hash: state.files[to].content_hash } };
    },
    async delete(path) {
      const state = loadMock();
      const p = mockNorm(path);
      if (!state.files[p]) {
        const err = new Error('path_lookup/not_found/');
        err.status = 409;
        throw err;
      }
      const meta = state.files[p];
      delete state.files[p];
      saveMock(state);
      return { metadata: { path_display: p, content_hash: meta.content_hash } };
    }
  };

  function createRealClient(getToken) {
    async function rpc(route, arg) {
      const token = await getToken();
      const res = await fetch(corsUrl(API + route, arg, token), {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=dropbox-cors-hack' },
        body: arg === undefined ? '' : JSON.stringify(arg)
      });
      return parseDropboxResponse(res);
    }

    return {
      isMock: false,
      async ensureFolder(path) {
        const parts = mockNorm(path).split('/').filter(Boolean);
        let cur = '';
        for (const part of parts) {
          cur += '/' + part;
          try {
            await rpc('/files/get_metadata', { path: cur });
          } catch (e) {
            await rpc('/files/create_folder_v2', { path: cur, autorename: false });
          }
        }
      },
      async listFolder(path) {
        const entries = [];
        let result = await rpc('/files/list_folder', { path: mockNorm(path), recursive: false });
        entries.push.apply(entries, result.entries || []);
        while (result.has_more) {
          result = await rpc('/files/list_folder/continue', { cursor: result.cursor });
          entries.push.apply(entries, result.entries || []);
        }
        return entries;
      },
      async getMetadata(path) {
        return rpc('/files/get_metadata', { path: mockNorm(path) });
      },
      async upload(path, bytes, mode) {
        const token = await getToken();
        const hash = await dropboxContentHash(bytes);
        const arg = {
          path: mockNorm(path),
          mode: mode || 'add',
          autorename: false,
          mute: true,
          strict_conflict: true,
          content_hash: hash
        };
        const res = await fetch(corsUrl(CONTENT + '/files/upload', arg, token), {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain; charset=dropbox-cors-hack' },
          body: bytes
        });
        return parseDropboxResponse(res);
      },
      async move(fromPath, toPath) {
        return rpc('/files/move_v2', {
          from_path: mockNorm(fromPath),
          to_path: mockNorm(toPath),
          autorename: false,
          allow_shared_folder: false
        });
      },
      async delete(path) {
        return rpc('/files/delete_v2', { path: mockNorm(path) });
      }
    };
  }

  async function startPkce(appKey, redirectUri) {
    const verifier = randomVerifier();
    const challenge = await pkceChallenge(verifier);
    const state = randomVerifier().slice(0, 24);
    sessionStorage.setItem('3dforge_pkce_verifier', verifier);
    sessionStorage.setItem('3dforge_pkce_state', state);
    localStorage.setItem('3dforge_pkce_verifier', verifier);
    localStorage.setItem('3dforge_pkce_state', state);
    const url = new URL(AUTH_URL);
    url.searchParams.set('client_id', appKey);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('token_access_type', 'offline');
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('state', state);
    url.searchParams.set('scope', SCOPES.join(' '));
    window.location.href = url.toString();
  }

  async function finishPkce(appKey, redirectUri, params) {
    const code = params.get('code');
    const state = params.get('state');
    const expected = sessionStorage.getItem('3dforge_pkce_state') || localStorage.getItem('3dforge_pkce_state');
    const verifier = sessionStorage.getItem('3dforge_pkce_verifier') || localStorage.getItem('3dforge_pkce_verifier');
    if (!code) throw new Error('Dropbox did not return an authorization code.');
    if (expected && state && expected !== state) throw new Error('Dropbox sign-in state mismatch. Try connecting again.');
    if (!verifier) throw new Error('Missing PKCE verifier. Try connecting again.');
    const body = new URLSearchParams();
    body.set('code', code);
    body.set('grant_type', 'authorization_code');
    body.set('client_id', appKey);
    body.set('code_verifier', verifier);
    body.set('redirect_uri', redirectUri);
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body
    });
    const json = await parseDropboxResponse(res);
    sessionStorage.removeItem('3dforge_pkce_verifier');
    sessionStorage.removeItem('3dforge_pkce_state');
    localStorage.removeItem('3dforge_pkce_verifier');
    localStorage.removeItem('3dforge_pkce_state');
    return json;
  }

  async function refreshAccessToken(appKey, refreshToken) {
    const body = new URLSearchParams();
    body.set('grant_type', 'refresh_token');
    body.set('refresh_token', refreshToken);
    body.set('client_id', appKey);
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body
    });
    return parseDropboxResponse(res);
  }

  async function revokeToken(token) {
    try {
      await fetch(corsUrl(API + '/auth/token/revoke', undefined, token), {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=dropbox-cors-hack' }
      });
    } catch (e) {}
  }

  global.DropboxStocktake = {
    SCOPES,
    MockDropbox,
    createRealClient,
    startPkce,
    finishPkce,
    refreshAccessToken,
    revokeToken,
    dropboxContentHash,
    sha256Hex
  };
})(window);
