// Isolated smoke tests for admin-configurable Step-up Auth (passcode + cookie + lockout + replacing DELETE_MY_DATA).
// Runs against an ephemeral local wrangler dev instance (see scripts/run-smoke.sh). Zero dependencies.
const BASE = process.env.SMOKE_BASE;
if (!BASE || !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(BASE)) throw new Error('SMOKE_BASE must be a local dev URL');

let failed = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${msg}`); if (!cond) failed++; };

async function http(path, { method = 'GET', body, token, cookie } = {}) {
  const headers = { Origin: BASE };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  const setCookie = res.headers.get('set-cookie') || '';
  return { status: res.status, data, text, setCookie };
}

// 1. Initial status with STEPUP_PASSCODE_ENABLED=true
let r = await http('/api/settings/stepup');
ok(r.status === 200 && r.data.stepup.stepup_required === true && r.data.stepup.passcode_enabled === true && r.data.stepup.passcode_configured === false && r.data.stepup.stepup_active === false, '1) stepup status shows passcode_enabled & unconfigured');

// 2. High-risk actions blocked before passcode configured (even if legacy confirm: DELETE_MY_DATA is sent)
r = await http('/api/tokens', { method: 'POST', body: { name: 'stepup-blocked' } });
ok(r.status === 403 && r.data.stepup_required === true && r.data.code === 'STEPUP_REQUIRED', '2) POST /api/tokens blocked (403 STEPUP_REQUIRED) before stepup');
r = await http('/api/export/database');
ok(r.status === 403 && r.data.stepup_required === true && r.data.code === 'STEPUP_REQUIRED', '2) GET /api/export/database blocked (403 STEPUP_REQUIRED) before stepup');
r = await http('/api/settings/wipe', { method: 'POST', body: { confirm: 'DELETE_MY_DATA' } });
ok(r.status === 403 && r.data.stepup_required === true, '2) wipe blocked (403) when stepup required & not verified');
r = await http('/api/export/vault', { method: 'POST', body: { include_ledger: false } });
ok(r.status === 403 && r.data.stepup_required === true, '2) vault export blocked (403) before stepup');
r = await http('/api/settings/ai', { method: 'PUT', body: { gemini_api_key: 'AIzaSmokeTestKey1234567890' } });
ok(r.status === 403 && r.data.stepup_required === true, '2) AI key write blocked (403) before stepup');

// 3. Passcode validation & initial setup
ok((await http('/api/settings/stepup/passcode', { method: 'PUT', body: { passcode: 'short' } })).status === 400, '3) short passcode (<8 chars) rejected (400)');
r = await http('/api/settings/stepup/passcode', { method: 'PUT', body: { passcode: 'Passcode-Alpha-1!' } });
ok(r.status === 200 && r.data.ok === true && r.data.stepup.passcode_configured === true, '3) initial passcode configured');

// Now create a token using inline step-up passcode and verify token restrictions & rotation
const tokenRes = await http('/api/tokens', { method: 'POST', body: { name: 'stepup-smoke', stepup_passcode: 'Passcode-Alpha-1!' } });
const T = tokenRes.data.token;
const tokenId = tokenRes.data.id;
ok(tokenRes.status === 201 && !!T && T.startsWith('jgz_'), '3) POST /api/tokens succeeds (201) with inline stepup_passcode');
ok((await http('/api/settings/stepup', { token: T })).status === 403, '3) Bearer API token cannot query stepup settings');
ok((await http('/api/settings/stepup/passcode', { method: 'PUT', token: T, body: { passcode: 'ValidPass123!' } })).status === 403, '3) Bearer token cannot set passcode');
r = await http(`/api/tokens/${tokenId}/rotate`, { method: 'POST', body: {} });
ok(r.status === 403 && r.data.stepup_required === true && r.data.code === 'STEPUP_REQUIRED', '3) POST /api/tokens/:id/rotate blocked (403 STEPUP_REQUIRED) without stepup');
r = await http(`/api/tokens/${tokenId}/rotate`, { method: 'POST', body: { stepup_passcode: 'Passcode-Alpha-1!' } });
ok(r.status === 200 && !!r.data.token && r.data.replaced_token_id === tokenId, '3) POST /api/tokens/:id/rotate succeeds (200) with inline stepup_passcode');

// 4. Wrong passcode rejected; inline passcode succeeds without DELETE_MY_DATA; non-key AI settings unaffected
r = await http('/api/settings/ai', { method: 'PUT', body: { quota_limit: 40 } });
ok(r.status === 200 && r.data.settings && r.data.settings.quota_limit === 40, '4) non-key AI settings update succeeds without stepup');
r = await http('/api/export/vault', { method: 'POST', body: { include_ledger: false, stepup_passcode: 'WrongPasscode!' } });
ok(r.status === 403 && r.data.remaining_attempts === 4, '4) wrong inline passcode rejected (403) & decrements attempts');
r = await http('/api/export/personal-vault', { method: 'POST', body: { include_ledger: false } });
ok(r.status === 403 && r.data.stepup_required === true, '4) /api/export/personal-vault blocked (403) before stepup');
r = await http('/api/export/vault', { method: 'POST', body: { include_ledger: false, stepup_passcode: 'Passcode-Alpha-1!' } });
const exportedVault = r.data;
ok(r.status === 200 && exportedVault.format === 'jotledger-vault-v1', '4) valid inline passcode unlocks vault export');
r = await http('/api/import/vault', { method: 'POST', body: { vault: exportedVault, preview: true } });
ok(r.status === 200 && r.data.preview === true, '4) vault import preview allowed without stepup');
r = await http('/api/import/vault', { method: 'POST', body: { vault: exportedVault } });
ok(r.status === 403 && r.data.stepup_required === true, '4) vault import restore blocked (403) without stepup');
r = await http('/api/import/vault', { method: 'POST', body: { vault: exportedVault, stepup_passcode: 'Passcode-Alpha-1!' } });
ok(r.status === 200 && r.data.ok === true, '4) vault import restore succeeds with inline passcode');
r = await http('/api/settings/ai', { method: 'PUT', body: { gemini_api_key: 'AIzaSmokeTestKey1234567890', stepup_passcode: 'Passcode-Alpha-1!' } });
ok(r.status === 200 && r.data.settings && r.data.settings.has_user_key === true, '4) valid inline passcode unlocks AI key save');
r = await http('/api/settings/ai', { method: 'PUT', body: { clear_api_key: true } });
ok(r.status === 403 && r.data.stepup_required === true, '4) clear_api_key blocked (403) without stepup');
r = await http('/api/settings/ai', { method: 'PUT', body: { clear_api_key: true, stepup_passcode: 'Passcode-Alpha-1!' } });
ok(r.status === 200 && r.data.settings && r.data.settings.has_user_key === false, '4) clear_api_key succeeds with inline passcode');
r = await http('/api/settings/wipe', { method: 'POST', body: { stepup_passcode: 'Passcode-Alpha-1!', reseed_defaults: true } });
ok(r.status === 200 && r.data.ok === true, '4) valid inline passcode unlocks wipe WITHOUT DELETE_MY_DATA');

// 5. Verify endpoint issues signed HttpOnly jgz_stepup cookie that unlocks high-risk actions (incl. DB export/import)
r = await http('/api/auth/stepup/verify', { method: 'POST', body: { passcode: 'Passcode-Alpha-1!' } });
const cookiePair = r.setCookie.split(';')[0];
ok(r.status === 200 && r.data.ok === true && r.data.cookie_issued === true && cookiePair.startsWith('jgz_stepup='), '5) /api/auth/stepup/verify issues jgz_stepup cookie');
r = await http('/api/settings/stepup', { cookie: cookiePair });
ok(r.status === 200 && r.data.stepup.stepup_active === true && r.data.stepup.stepup_method === 'passcode', '5) /api/settings/stepup reports active cookie');
r = await http('/api/export/database');
ok(r.status === 403 && r.data.stepup_required === true && r.data.code === 'STEPUP_REQUIRED', '5) GET /api/export/database blocked (403 STEPUP_REQUIRED) without cookie');
r = await http('/api/export/database', { cookie: cookiePair });
const exportedDb = r.data;
ok(r.status === 200 && exportedDb && exportedDb.format === 'jotledger-db-v1', '5) GET /api/export/database succeeds (200) with jgz_stepup cookie');
r = await http('/api/import/database', { method: 'POST', body: { ...exportedDb, preview: true } });
ok(r.status === 200 && r.data.preview === true, '5) POST /api/import/database preview allowed without stepup');
r = await http('/api/import/database', { method: 'POST', body: exportedDb });
ok(r.status === 403 && r.data.stepup_required === true && r.data.code === 'STEPUP_REQUIRED', '5) POST /api/import/database restore blocked (403 STEPUP_REQUIRED) without stepup');
r = await http('/api/import/database', { method: 'POST', cookie: cookiePair, body: exportedDb });
ok(r.status === 200 && r.data.ok === true, '5) POST /api/import/database restore succeeds (200) with jgz_stepup cookie');
r = await http('/api/settings/wipe', { method: 'POST', cookie: cookiePair, body: { reseed_defaults: true } });
ok(r.status === 200 && r.data.ok === true, '5) wipe succeeds with jgz_stepup cookie (no passcode or DELETE_MY_DATA needed)');

// 6. Updating & deleting passcode require current_passcode (when no cookie) or active cookie
ok((await http('/api/settings/stepup/passcode', { method: 'PUT', body: { passcode: 'Passcode-Beta-2!' } })).status === 403, '6) changing passcode without current_passcode/cookie rejected (403)');
r = await http('/api/settings/stepup/passcode', { method: 'PUT', body: { current_passcode: 'Wrong-Current!', passcode: 'Passcode-Beta-2!' } });
ok(r.status === 403 && r.data.remaining_attempts === 4, '6) wrong current_passcode returns 403 with remaining_attempts');
r = await http('/api/settings/stepup/passcode', { method: 'PUT', body: { current_passcode: 'Passcode-Alpha-1!', passcode: 'Passcode-Beta-2!' } });
ok(r.status === 200 && r.data.ok === true && r.data.stepup.stepup_active === false && /jgz_stepup=.*Max-Age=0/i.test(r.setCookie), '6) changing passcode succeeds and clears jgz_stepup cookie (L2)');
r = await http('/api/settings/stepup/passcode', { method: 'DELETE', body: { current_passcode: 'Passcode-Beta-2!' } });
ok(r.status === 200 && r.data.ok === true && r.data.stepup.passcode_configured === false && /Max-Age=0/i.test(r.setCookie), '6) deleting passcode clears DB row & jgz_stepup cookie');
r = await http('/api/settings/stepup/passcode', { method: 'PUT', body: { passcode: 'Passcode-Gamma-3!' } });
ok(r.status === 200 && r.data.ok === true, '6) re-enrolling passcode succeeds');

// 7. Lockout after 5 consecutive failed attempts (429)
for (let i = 0; i < 4; i++) {
  r = await http('/api/auth/stepup/verify', { method: 'POST', body: { passcode: 'Wrong-Pass-999' } });
  ok(r.status === 403, `7) wrong attempt ${i + 1}/5 -> 403`);
}
r = await http('/api/auth/stepup/verify', { method: 'POST', body: { passcode: 'Wrong-Pass-999' } });
ok(r.status === 429 && !!r.data.locked_until, '7) 5th wrong attempt triggers 429 lockout');
r = await http('/api/auth/stepup/verify', { method: 'POST', body: { passcode: 'Passcode-Gamma-3!' } });
ok(r.status === 429, '7) locked account rejects even correct passcode until lockout expires');

console.log(failed ? `\n${failed} STEPUP FAILED` : '\nALL STEPUP SMOKE TESTS PASSED');
process.exit(failed ? 1 : 0);
