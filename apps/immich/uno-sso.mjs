// Вход в Immich через аккаунт Uno: включает OAuth в системных настройках
// Immich (через API админа, а не файлом — иначе настройки в интерфейсе стали бы
// только для чтения). Идемпотентно, на каждом `compose up`. Без
// UNO_OIDC_CLIENT_ID (консоль без входа через Uno) — ничего не делает.
// Владелец попадает в админа по email (Immich связывает OAuth с существующим
// пользователем с тем же email); приглашённые заводятся сами (autoRegister).
// Запасной вход паролем: <адрес>/auth/login?autoLaunch=0
//
// Алгоритм подписи id_token Immich берёт не из ключей Uno, а из своей
// настройки signingAlgorithm и токен с другим alg отвергает. Поэтому алгоритм
// читаем у Uno (discovery, id_token_signing_alg_values_supported: первым идёт
// тот, которым Uno подписывает сейчас) на каждом запуске: сменился ключ входа
// Uno (RS256 → ES384, 03.12.2026) — следующий `compose up` переключит Immich
// сам. Immich читает настройку на каждом входе, перезапуск не нужен.
const env = process.env;
// IMMICH_API — только для теста (uno-sso.test.mjs).
const B = env.IMMICH_API || 'http://immich-server:2283/api';
// Алгоритмы, которыми Uno подписывает id_token (fishcode internal/sso).
const KNOWN_ALGS = ['RS256', 'ES384', 'ES512'];
if (!env.UNO_OIDC_CLIENT_ID || !env.UNO_OIDC_CLIENT_SECRET) {
  console.log('uno-sso: Sign in with Uno is not configured for this install');
  process.exit(0);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(method, path, token, body) {
  const res = await fetch(B + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}
// Чем Uno подписывает id_token сейчас. Не узнали (Uno не ответил, ответ без
// списка) — null: настройку не трогаем, а при первой установке ставим RS256.
async function unoSigningAlg() {
  try {
    const res = await fetch(env.UNO_OIDC_ISSUER.replace(/\/+$/, '') + '/.well-known/openid-configuration', {
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`answered ${res.status}`);
    const algs = (await res.json()).id_token_signing_alg_values_supported;
    const alg = Array.isArray(algs) ? algs.find((a) => KNOWN_ALGS.includes(a)) : undefined;
    if (!alg) throw new Error('lists no algorithm this script knows');
    return alg;
  } catch (e) {
    console.error(`uno-sso: could not read the signing algorithm from Uno (${e.message}); keeping the current one`);
    return null;
  }
}
// Сбой настройки SSO не должен закрыть приложение: front ждёт этот шаг, и
// упавший шаг оставил бы адрес без ответа. Не вышло — вход паролем, exit 0.
try {
for (let i = 0; ; i++) {
  try { await call('GET', '/server/ping'); break; } catch (e) {
    if (i > 300) throw new Error('immich did not start in 10 minutes');
    await sleep(2000);
  }
}
const login = await call('POST', '/auth/login', null, { email: env.OWNER_EMAIL, password: env.ADMIN_PASSWORD });
const cfg = await call('GET', '/admin/config', login.accessToken);
// Прежнее значение годится, только если его ставили мы (тот же issuer):
// у Immich из коробки там RS256, чужую настройку не наследуем.
const ours = cfg.oauth?.enabled && cfg.oauth?.issuerUrl === env.UNO_OIDC_ISSUER;
const signingAlgorithm = (await unoSigningAlg()) || (ours && cfg.oauth.signingAlgorithm) || 'RS256';
if (ours && cfg.oauth.signingAlgorithm !== signingAlgorithm) {
  console.log(`uno-sso: Uno signs with ${signingAlgorithm} now, was ${cfg.oauth.signingAlgorithm}`);
}
cfg.oauth = {
  ...cfg.oauth,
  enabled: true,
  issuerUrl: env.UNO_OIDC_ISSUER,
  clientId: env.UNO_OIDC_CLIENT_ID,
  clientSecret: env.UNO_OIDC_CLIENT_SECRET,
  scope: 'openid email profile',
  tokenEndpointAuthMethod: 'client_secret_post',
  signingAlgorithm,
  autoRegister: true,
  autoLaunch: true,
  buttonText: 'Sign in with Uno',
};
cfg.passwordLogin = { ...cfg.passwordLogin, enabled: true };
await call('PUT', '/admin/config', login.accessToken, cfg);
console.log('uno-sso: Sign in with Uno is on');
} catch (e) {
  console.error(`uno-sso: could not turn on Sign in with Uno (password sign-in still works): ${e.message}`);
}
