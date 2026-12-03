// Проверка uno-sso.mjs без Immich и без Uno: два маленьких сервера вместо них.
//   node --test apps/immich/uno-sso.test.mjs
// Главное: повторный запуск у уже установленного Immich переключает алгоритм
// подписи, когда Uno сменил ключ входа (RS256 → ES384).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./uno-sso.mjs', import.meta.url));

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

// Immich: хранит настройки, как настоящий (GET/PUT /admin/config).
async function fakeImmich(config) {
  const state = { config, puts: 0 };
  const { server, url } = await listen((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const send = (code, data) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (req.url === '/api/server/ping') return send(200, { res: 'pong' });
      if (req.url === '/api/auth/login') return send(201, { accessToken: 'admin-token' });
      if (req.headers.authorization !== 'Bearer admin-token') return send(401, {});
      if (req.url === '/api/admin/config' && req.method === 'GET') return send(200, state.config);
      if (req.url === '/api/admin/config' && req.method === 'PUT') {
        state.config = JSON.parse(body);
        state.puts++;
        return send(200, state.config);
      }
      send(404, {});
    });
  });
  return { state, url: url + '/api', close: () => server.close() };
}

// Uno: discovery с тем списком алгоритмов, который задан сейчас.
async function fakeUno() {
  const state = { algs: ['RS256'], status: 200 };
  const { server, url } = await listen((req, res) => {
    if (req.url !== '/.well-known/openid-configuration') { res.writeHead(404); return res.end(); }
    res.writeHead(state.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ issuer: url, id_token_signing_alg_values_supported: state.algs }));
  });
  return { state, url, close: () => server.close() };
}

function run(immich, issuer) {
  return new Promise((resolve) => {
    execFile(process.execPath, [script], {
      env: { PATH: process.env.PATH, IMMICH_API: immich, UNO_OIDC_ISSUER: issuer, UNO_OIDC_CLIENT_ID: 'uno_app_x',
        UNO_OIDC_CLIENT_SECRET: 'secret', OWNER_EMAIL: 'owner@example.com', ADMIN_PASSWORD: 'pw' },
    }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, out: stdout + stderr }));
  });
}

// Настройки Immich из коробки: OAuth выключен, алгоритм RS256.
const fresh = () => ({ oauth: { enabled: false, issuerUrl: '', signingAlgorithm: 'RS256', mobileOverrideEnabled: false }, passwordLogin: { enabled: true } });

test('first install: turns OAuth on with the algorithm Uno signs with', async () => {
  const immich = await fakeImmich(fresh());
  const uno = await fakeUno();
  try {
    const r = await run(immich.url, uno.url);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Sign in with Uno is on/);
    const { oauth, passwordLogin } = immich.state.config;
    assert.equal(oauth.enabled, true);
    assert.equal(oauth.signingAlgorithm, 'RS256');
    assert.equal(oauth.issuerUrl, uno.url);
    assert.equal(oauth.mobileOverrideEnabled, false, 'settings the script does not own are kept');
    assert.equal(passwordLogin.enabled, true);
  } finally { immich.close(); uno.close(); }
});

test('an installed Immich: the next run switches RS256 to ES384 after Uno changed its key', async () => {
  const immich = await fakeImmich(fresh());
  const uno = await fakeUno();
  try {
    await run(immich.url, uno.url);
    assert.equal(immich.state.config.oauth.signingAlgorithm, 'RS256');

    // Uno объявил следующий ключ: подписывает ещё RS256, ES384 — вторым.
    uno.state.algs = ['RS256', 'ES384'];
    await run(immich.url, uno.url);
    assert.equal(immich.state.config.oauth.signingAlgorithm, 'RS256', 'the first algorithm is the one in use');

    // Ключ сменён.
    uno.state.algs = ['ES384'];
    const r = await run(immich.url, uno.url);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Uno signs with ES384 now, was RS256/);
    assert.equal(immich.state.config.oauth.signingAlgorithm, 'ES384');
    assert.equal(immich.state.puts, 3);

    // И обратно, если ключ откатили.
    uno.state.algs = ['RS256'];
    await run(immich.url, uno.url);
    assert.equal(immich.state.config.oauth.signingAlgorithm, 'RS256');
  } finally { immich.close(); uno.close(); }
});

test('Uno does not answer: the algorithm that works now is kept, not reset to RS256', async () => {
  const config = fresh();
  const immich = await fakeImmich(config);
  const uno = await fakeUno();
  try {
    uno.state.algs = ['ES384'];
    await run(immich.url, uno.url);
    assert.equal(immich.state.config.oauth.signingAlgorithm, 'ES384');

    for (const broken of [() => { uno.state.status = 503; }, () => { uno.state.status = 200; uno.state.algs = ['HS256']; },
      () => { uno.state.algs = 'ES384'; }]) {
      broken();
      const r = await run(immich.url, uno.url);
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /could not read the signing algorithm from Uno/);
      assert.equal(immich.state.config.oauth.signingAlgorithm, 'ES384');
      assert.equal(immich.state.config.oauth.enabled, true);
    }
  } finally { immich.close(); uno.close(); }
});

test('Uno does not answer on the first install: RS256, as before', async () => {
  const immich = await fakeImmich(fresh());
  const uno = await fakeUno();
  try {
    uno.state.status = 503;
    await run(immich.url, uno.url);
    assert.equal(immich.state.config.oauth.signingAlgorithm, 'RS256');
    assert.equal(immich.state.config.oauth.enabled, true);
  } finally { immich.close(); uno.close(); }
});

test('OAuth of another provider set by hand is not a source for the algorithm', async () => {
  const config = fresh();
  config.oauth = { ...config.oauth, enabled: true, issuerUrl: 'https://other.example', signingAlgorithm: 'PS512' };
  const immich = await fakeImmich(config);
  const uno = await fakeUno();
  try {
    uno.state.status = 503;
    await run(immich.url, uno.url);
    assert.equal(immich.state.config.oauth.signingAlgorithm, 'RS256');
  } finally { immich.close(); uno.close(); }
});

test('Immich is down or refuses the admin: exit 0, password sign-in still works', async () => {
  const uno = await fakeUno();
  const { server, url } = await listen((req, res) => {
    if (req.url === '/api/server/ping') { res.writeHead(200); return res.end('{}'); }
    res.writeHead(401); res.end('{}');
  });
  try {
    const r = await run(url + '/api', uno.url);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /could not turn on Sign in with Uno/);
  } finally { server.close(); uno.close(); }
});
