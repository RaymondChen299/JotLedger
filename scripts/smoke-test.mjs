// Smoke tests against an ISOLATED local wrangler dev instance (see scripts/run-smoke.sh). Zero dependencies.
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { sendNotify, signNotifyPayload } from '../src/notify.js';
import { encryptAtRest, decryptAtRest, sealApiKey, openApiKey } from '../src/crypto.js';
import { signSessionCookieValue, verifySessionCookieValue, authenticate, handleAuthRoutes } from '../src/auth.js';
import { normalizeParsed } from '../src/ai.js';
import { recognizedRewardStmts } from '../src/routes/rewards.js';

const BASE = process.env.SMOKE_BASE;
if (!BASE || !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(BASE)) throw new Error('SMOKE_BASE must be a local dev URL');
let failed = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${msg}`); if (!cond) failed++; };

async function http(path, { method = 'GET', body, token, raw } = {}) {
  const headers = { Origin: BASE };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : (raw ? body : JSON.stringify(body)) });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: res.status, data, text, headers: res.headers };
}

let rpcId = 1;
async function rpc(token, method, params) {
  return http('/api/mcp', { method: 'POST', token, body: { jsonrpc: '2.0', id: rpcId++, method, params } });
}
async function tool(token, name, args = {}) {
  const r = await rpc(token, 'tools/call', { name, arguments: args });
  const result = r.data && r.data.result;
  let payload = null;
  if (result && result.content && result.content[0]) { try { payload = JSON.parse(result.content[0].text); } catch { payload = result.content[0].text; } }
  return { http: r.status, isError: result ? result.isError : null, payload, text: result ? result.content?.[0]?.text : r.text };
}

// ---- setup (browser-session style, single-user mode) ----
const checking = (await http('/api/accounts', { method: 'POST', body: { name: 'Smoke Checking', type: 'checking', balance: '1000.00' } })).data.account;
const savings = (await http('/api/accounts', { method: 'POST', body: { name: 'Smoke Savings', type: 'savings', balance: '500.00' } })).data.account;
const rTokInit = await http('/api/tokens', { method: 'POST', body: { name: 'smoke' } });
const T = rTokInit.data.token;
ok(!!T && T.startsWith('jgz_') && !!rTokInit.data.expires_at && rTokInit.data.days_remaining === 180, 'setup: accounts and 180-day API token created');
const balance = async (id) => (await http('/api/accounts')).data.accounts.find((a) => a.id === id).balance_cents;
const txCount = async () => (await http('/api/transactions?limit=1')).data.total;

// 1. HTTP semantics
ok((await http('/api/mcp', { method: 'POST', token: 'jgz_invalid', body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status === 401, '1) invalid bearer POST /api/mcp -> 401');
for (const m of ['GET', 'DELETE']) {
  const r = await http('/api/mcp', { method: m, token: T });
  ok(r.status === 405 && r.headers.get('allow') === 'POST', `1) ${m} /api/mcp -> 405 with Allow: POST`);
}

// 2. protocol
let r = await rpc(T, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
ok(r.status === 200 && r.data.result.protocolVersion === '2025-06-18' && r.data.result.serverInfo.name === 'jotledger' && r.data.result.capabilities.tools, '2) initialize echoes protocolVersion');
r = await rpc(T, 'initialize', {});
ok(r.data.result.protocolVersion === '2025-03-26', '2) initialize default protocolVersion');
r = await http('/api/mcp', { method: 'POST', token: T, body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
ok(r.status === 202 && r.text === '', '2) notifications/initialized -> 202 empty');
r = await rpc(T, 'ping');
ok(r.status === 200 && Object.keys(r.data.result).length === 0, '2) ping -> {}');
r = await rpc(T, 'tools/list');
const names = (r.data.result.tools || []).map((t) => t.name).sort();
ok(JSON.stringify(names) === JSON.stringify(['create_transfer', 'get_monthly_summary', 'ingest_transaction', 'list_accounts_and_categories', 'list_transactions']), '2) tools/list has the 5 tools');
ok(r.data.result.tools.every((t) => t.inputSchema && t.inputSchema.type === 'object' && t.inputSchema.properties), '2) every tool has an inputSchema');
ok(!JSON.stringify(r.data.result.tools).match(/settings\/ai|vault|api_tokens/i), '2) no settings/vault/token tools exposed');
r = await rpc(T, 'tools/call', { name: 'nope', arguments: {} });
ok(r.status === 200 && r.data.error, '2) unknown tool -> JSON-RPC error');

// 3. accounts & categories
let t = await tool(T, 'list_accounts_and_categories');
ok(!t.isError && t.payload.accounts.some((a) => a.id === checking.id) && t.payload.categories.length > 0 && Array.isArray(t.payload.reward_accounts) && Array.isArray(t.payload.category_groups), '3) list_accounts_and_categories');
const foodish = t.payload.categories.find((c) => c.kind === 'expense');

// 4. ingest draft vs save
const before = await balance(checking.id);
const n0 = await txCount();
const usage0 = JSON.stringify((await http('/api/ai/usage')).data);
t = await tool(T, 'ingest_transaction', { merchant: 'Draft Cafe', amount: '12.34', account_id: checking.id });
ok(!t.isError && t.payload.draft && t.payload.saved === false, '4) ingest without auto_save returns draft');
ok(await balance(checking.id) === before && await txCount() === n0, '4) draft did not write or change balance');
t = await tool(T, 'ingest_transaction', { merchant: 'Draft Cafe', amount: '12.34', account_id: checking.id, auto_save: false });
ok(!t.isError && t.payload.draft && await txCount() === n0, '4) auto_save:false stays draft');
const args = { merchant: 'Saved Cafe', amount: '20.00', account_id: checking.id, category_id: foodish.id, text: 'secret raw note', idempotency_key: 'smoke-ingest-1', auto_save: true };
t = await tool(T, 'ingest_transaction', args);
ok(!t.isError && t.payload.saved === true && t.payload.duplicate === false && t.payload.ai_used === false, '4) auto_save:true saves without Gemini');
ok(await balance(checking.id) === before - 2000, '4) balance deducted once');
t = await tool(T, 'ingest_transaction', args);
ok(!t.isError && t.payload.duplicate === true && await balance(checking.id) === before - 2000 && await txCount() === n0 + 1, '4) replay idempotent');
ok(JSON.stringify((await http('/api/ai/usage')).data) === usage0, '4) AI usage unchanged (Gemini skipped)');
t = await tool(T, 'ingest_transaction', { auto_save: true });
ok(t.http === 200 && t.isError === true, '4) validation error -> isError tool result (HTTP 200)');
t = await tool(T, 'ingest_transaction', { merchant: 'X', amount: '1.00', account_id: 'not-mine', auto_save: true });
ok(t.http === 200 && t.isError === true, '4) bad account_id -> isError tool result');

// 5. transfer
const sBefore = await balance(savings.id);
const cBefore = await balance(checking.id);
t = await tool(T, 'create_transfer', { account_id: checking.id, to_account_id: savings.id, amount: '100.00', idempotency_key: 'smoke-xfer-1' });
ok(!t.isError && t.payload.transaction.kind === 'transfer', '5) create_transfer');
ok(await balance(checking.id) === cBefore - 10000 && await balance(savings.id) === sBefore + 10000, '5) both balances updated atomically');
t = await tool(T, 'create_transfer', { account_id: checking.id, to_account_id: savings.id, amount: '100.00', idempotency_key: 'smoke-xfer-1' });
ok(t.payload.duplicate === true && await balance(checking.id) === cBefore - 10000, '5) transfer replay idempotent');
t = await tool(T, 'create_transfer', { account_id: checking.id, amount: '1.00' });
ok(t.isError === true, '5) missing to_account_id -> isError');

// 6. list + summary
t = await tool(T, 'list_transactions', { limit: 100 });
ok(!t.isError && t.payload.transactions.length >= 2 && !t.text.includes('raw_input') && !t.text.includes('secret raw note'), '6) list_transactions omits raw_input');
t = await tool(T, 'list_transactions', { kind: 'transfer', status: 'confirmed', limit: 5 });
ok(!t.isError && t.payload.transactions.length === 1 && t.payload.transactions[0].kind === 'transfer', '6) list_transactions kind/status filters');
t = await tool(T, 'list_transactions', { limit: 500 });
ok(t.isError === true, '6) limit > 100 rejected');
t = await tool(T, 'get_monthly_summary');
ok(!t.isError && t.payload.expense_cents >= 2000 && Array.isArray(t.payload.by_category) && Array.isArray(t.payload.budgets) && t.payload.transfer_count === 1, '6) get_monthly_summary');

// 7. vault crypto + plaintext-over-TLS flow
const src = readFileSync(new URL('../public/vault-crypto.js', import.meta.url), 'utf8');
const V = await import(`data:text/javascript;base64,${Buffer.from(src).toString('base64')}`);
const payload = { exported_at: new Date().toISOString(), data: { hello: 'wörld', n: 1 } };
const env1 = await V.encryptVaultClient(payload, 'correct horse battery');
ok(env1.format === 'jotledger-vault-v1' && env1.encrypted === true && env1.kdf === 'PBKDF2-SHA256' && env1.iterations === 310000 && env1.salt_b64 && env1.iv_b64 && env1.ciphertext_b64, '7) envelope format (310000 PBKDF2 iterations)');
ok(JSON.stringify(await V.decryptVaultClient(env1, 'correct horse battery')) === JSON.stringify(payload), '7) encrypt -> decrypt round trip');
let wrong = false;
try { await V.decryptVaultClient(env1, 'wrong passphrase!'); } catch { wrong = true; }
ok(wrong, '7) wrong passphrase fails');

r = await http('/api/export/vault', { method: 'POST', body: { include_ledger: false } });
ok(r.status === 200 && r.data.format === 'jotledger-vault-v1' && r.data.encrypted === false && r.data.data, '7) /api/export/vault returns plaintext vault');
ok((await http('/api/export/vault', { method: 'POST', body: { passphrase: 'abcdefgh1' } })).status === 400, '7) export refuses a passphrase (never sent to Worker)');
ok((await http('/api/export/vault', { method: 'POST', token: T, body: {} })).status === 403, '7) vault export refuses API token');
const vaultEnc = await V.encryptVaultClient({ exported_at: r.data.exported_at, data: r.data.data }, 'correct horse battery');
const back = await V.decryptVaultClient(vaultEnc, 'correct horse battery');
const plainVault = { format: 'jotledger-vault-v1', encrypted: false, exported_at: back.exported_at, data: back.data };
r = await http('/api/import/vault', { method: 'POST', body: { vault: plainVault, preview: true } });
ok(r.status === 200 && r.data.preview === true, '7) /api/import/vault preview (decrypted in browser)');
r = await http('/api/import/vault', { method: 'POST', body: { vault: plainVault } });
ok(r.status === 200 && r.data.ok !== false, '7) /api/import/vault restore');
// Worker must refuse heavy PBKDF2 (error 1102 protection), incl. a 2,000,000-iteration hostile payload.
for (const iterations of [310000, 2000000]) {
  const t0 = Date.now();
  r = await http('/api/import/vault', { method: 'POST', body: { vault: { ...vaultEnc, iterations }, passphrase: 'correct horse battery' } });
  ok(r.status === 400 && /browser/i.test(r.data.error) && Date.now() - t0 < 3000, `7) Worker rejects ${iterations} server-side PBKDF2 iterations (400, fast)`);
}
ok((await http('/api/import/personal-vault', { method: 'POST', body: { vault: plainVault, preview: true } })).status === 200, '7) legacy /api/*/personal-vault alias still works');

// 8. offline queue (public/offline-queue.js)
const OQ = await import(`data:text/javascript;base64,${Buffer.from(readFileSync(new URL('../public/offline-queue.js', import.meta.url), 'utf8')).toString('base64')}`);
const mem = new Map();
OQ.setQueueStorage({ getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) });
OQ.setQueueUser('user-a');
const q1 = OQ.enqueueOfflineItem({ endpoint: '/api/ingest', body: { text: 'coffee 3.00', api_token: 'jgz_leak', Authorization: 'x', passcode: 'p1', current_passcode: 'p2', new_passcode: 'p3', meta: { nested_secret: 's3cr3t', stepup_passcode: 'p4' } }, label: 'coffee' });
ok(q1.item.idempotency_key.startsWith('offline:') && !q1.duplicate, '8) enqueue auto-generates offline:<uuid> key');
ok(!/jgz_leak|Authorization|s3cr3t|passcode|\bp1\b|\bp2\b|\bp3\b|\bp4\b/.test(mem.get(`${OQ.QUEUE_KEY}:user-a`)), '8) top-level and nested secrets/passcodes stripped from stored queue');
OQ.setQueueUser('user-b');
ok(OQ.listOfflineQueue().length === 0, '8) queue isolated per user_id');
OQ.setQueueUser('user-a');
ok(OQ.enqueueOfflineItem({ endpoint: '/api/ingest', body: { text: 'dup' }, idempotency_key: q1.item.idempotency_key }).duplicate === true && OQ.listOfflineQueue().length === 1, '8) dedup by idempotency_key');
let badEndpoint = false;
try { OQ.enqueueOfflineItem({ endpoint: '/api/tokens', body: {} }); } catch { badEndpoint = true; }
ok(badEndpoint, '8) disallowed endpoint rejected');
let badArrayBody = false;
try { OQ.enqueueOfflineItem({ endpoint: '/api/ingest', body: ['nope'] }); } catch { badArrayBody = true; }
ok(badArrayBody, '8) array body rejected');
OQ.enqueueOfflineItem({ endpoint: '/api/transactions', body: { kind: 'expense', merchant: 'Queued', amount: '4.00', account_id: checking.id }, idempotency_key: 'smoke-offline-2' });
let fl = await OQ.flushOfflineQueue(async () => { throw Object.assign(new Error('net'), { status: 0 }); });
ok(fl.sent === 0 && fl.remaining === 2, '8) transient (network) failure keeps items queued');
for (const code of [401, 408, 429, 503]) {
  fl = await OQ.flushOfflineQueue(async () => { throw Object.assign(new Error(`http ${code}`), { status: code }); });
  ok(fl.remaining === 2, `8) ${code} keeps items queued`);
}
const oqBefore = await balance(checking.id);
fl = await OQ.flushOfflineQueue(async (item) => {
  const res = await http(item.endpoint, { method: 'POST', body: item.body });
  if (res.status >= 400) throw Object.assign(new Error(res.text), { status: res.status });
  return { duplicate: !!res.data.duplicate };
});
ok(fl.sent === 2 && fl.remaining === 0 && OQ.listOfflineQueue().length === 0, '8) success removes items');
ok(await balance(checking.id) === oqBefore - 400, '8) replayed once (queued transactions item applied)');
OQ.enqueueOfflineItem({ endpoint: '/api/transactions', body: { kind: 'expense', merchant: 'Queued', amount: '4.00', account_id: checking.id }, idempotency_key: 'smoke-offline-2' });
OQ.enqueueOfflineItem({ endpoint: '/api/transactions', body: { kind: 'bogus', merchant: 'Bad', amount: '1.00' }, idempotency_key: 'smoke-offline-bad' });
fl = await OQ.flushOfflineQueue(async (item) => {
  const res = await http(item.endpoint, { method: 'POST', body: item.body });
  if (res.status >= 400) throw Object.assign(new Error(res.text), { status: res.status });
  return { duplicate: !!res.data.duplicate };
});
ok(fl.skipped === 1 && fl.failed === 1 && fl.remaining === 0, '8) duplicate counted skipped, 4xx dropped as failed');
ok(await balance(checking.id) === oqBefore - 400, '8) duplicate replay did not double-deduct');
for (let i = 0; i < 50; i++) OQ.enqueueOfflineItem({ endpoint: '/api/ingest', body: { text: `x${i}` } });
let full = false;
try { OQ.enqueueOfflineItem({ endpoint: '/api/ingest', body: { text: 'overflow' } }); } catch { full = true; }
ok(full && OQ.listOfflineQueue().length === 50, '8) queue capped at 50');
OQ.clearOfflineQueue();
ok(OQ.listOfflineQueue().length === 0, '8) clearOfflineQueue');

// 10. category groups, tags, reimbursement submit, CSV columns
ok((await http('/api/category-groups', { method: 'POST', token: T, body: { name: 'TokGrp', kind: 'expense' } })).status === 403, '10) group create refuses API token');
const gMk = async (name, kind = 'expense') => (await http('/api/category-groups', { method: 'POST', body: { name, kind } })).data.group;
const gA = await gMk('Smoke A'); const gB = await gMk('Smoke B'); const gI = await gMk('Smoke Inc', 'income');
r = await http(`/api/category-groups/${gA.id}`, { method: 'PUT', body: { name: 'Smoke A2', name_en: 'A2' } });
ok(r.status === 200 && r.data.group.name === 'Smoke A2', '10) group rename');
ok((await http(`/api/category-groups/${gA.id}`, { method: 'PUT', body: { name: '' } })).status === 400, '10) group empty name -> 400');
ok((await http(`/api/category-groups/${gA.id}`, { method: 'PUT', token: T, body: { name: 'x' } })).status === 403, '10) group edit refuses API token');
ok((await http('/api/category-groups/reorder', { method: 'POST', token: T, body: { ids: [gB.id, gA.id] } })).status === 403, '10) group reorder refuses API token');
ok((await http(`/api/category-groups/${gA.id}/merge`, { method: 'POST', token: T, body: { target_group_id: gB.id } })).status === 403, '10) group merge refuses API token');
ok((await http(`/api/category-groups/${gA.id}`, { method: 'DELETE', token: T })).status === 403, '10) group delete refuses API token');
r = await http('/api/category-groups/reorder', { method: 'POST', body: { ids: [gB.id, gA.id] } });
let groups = (await http('/api/category-groups')).data.groups;
ok(r.status === 200 && groups.find((g) => g.id === gB.id).sort_order === 0 && groups.find((g) => g.id === gA.id).sort_order === 1, '10) group reorder');
ok((await http('/api/category-groups/reorder', { method: 'POST', body: { ids: ['nope'] } })).status === 400, '10) reorder unknown id -> 400');
const catA = (await http('/api/categories', { method: 'POST', body: { name: 'Smoke CatA', kind: 'expense', group_id: gA.id } })).data.category;
const catB = (await http('/api/categories', { method: 'POST', body: { name: 'Smoke CatB', kind: 'expense', group_id: gB.id } })).data.category;
ok(!!catA && !!catB, '10) categories created in groups');
await http('/api/budgets', { method: 'POST', body: { category_id: catA.id, limit: '100.00', period: 'monthly' } });
const mk = (extra) => http('/api/transactions', { method: 'POST', body: { kind: 'expense', merchant: 'GroupTx', amount: '10.00', account_id: checking.id, tags: ['smoke-old', 'smoke-new'].slice(0, 1), ...extra } });
await mk({ category_id: catA.id }); await mk({ category_id: catB.id, amount: '5.00', tags: ['smoke-new'] });
await mk({ category_id: catB.id, amount: '7.00', status: 'pending', tags: ['smoke-pending'] });
r = await http('/api/summary');
const gs = r.data.by_category_group || [];
ok(Array.isArray(gs) && gs.some((g) => g.group_id === gA.id && g.total_cents === 1000 && g.group_budget_cents === 10000) && gs.some((g) => g.group_id === gB.id && g.total_cents === 500 && g.group_budget_cents === null), '10) summary by_category_group with budget');
r = await http(`/api/category-groups/${gA.id}/merge`, { method: 'POST', body: { target_group_id: gI.id } });
ok(r.status === 400, '10) merge kind mismatch -> 400');
ok((await http(`/api/category-groups/${gA.id}/merge`, { method: 'POST', body: { target_group_id: gA.id } })).status === 400, '10) merge into self -> 400');
r = await http(`/api/category-groups/${gA.id}/merge`, { method: 'POST', body: { target_group_id: gB.id } });
const cats = (await http('/api/categories')).data.categories;
groups = (await http('/api/category-groups')).data.groups;
ok(r.status === 200 && cats.find((c) => c.id === catA.id).group_id === gB.id && !groups.some((g) => g.id === gA.id), '10) group merge moves categories and deletes source');
r = await http(`/api/category-groups/${gB.id}`, { method: 'DELETE' });
ok(r.status === 200 && (await http('/api/categories')).data.categories.find((c) => c.id === catB.id).group_id === null, '10) group delete ungroups categories');
r = await http('/api/summary');
ok((r.data.by_category_group || []).some((g) => g.group_id === null && g.name === '未分组' && g.total_cents >= 1500), '10) ungrouped rolls into 未分组');

r = await http('/api/tags');
ok(r.status === 200 && r.data.tags.some((x) => x.name === 'smoke-new' && x.count >= 1) && r.data.tags.some((x) => x.name === 'smoke-old'), '10) tags list');
ok(r.data.tags.find((x) => x.name === 'smoke-pending')?.total_cents === 0, '10) tags total_cents excludes pending expenses');
ok((await http('/api/tags/rename')).status === 405, '10) GET /api/tags/rename -> 405');
ok((await http('/api/tags/rename', { method: 'POST', token: T, body: { from: 'smoke-old', to: 'x' } })).status === 403, '10) tag rename refuses API token');
ok((await http('/api/tags', { method: 'DELETE', token: T, body: { name: 'smoke-old' } })).status === 403, '10) tag delete refuses API token');
ok((await http('/api/tags/rename', { method: 'POST', body: { from: 'a', to: 'a' } })).status === 400, '10) tag rename same -> 400');
ok((await http('/api/tags/rename', { method: 'POST', body: { from: 'smoke-old', to: 'bad tag' } })).status === 400, '10) tag rename rejects whitespace -> 400');
ok((await http('/api/tags/rename', { method: 'POST', body: { from: 'smoke-old', to: 'a'.repeat(33) } })).status === 400, '10) tag rename rejects >32 chars -> 400');
r = await http('/api/tags/rename', { method: 'POST', body: { from: 'smoke-old', to: 'smoke-new' } });
const tl = (await http('/api/tags')).data.tags;
ok(r.status === 200 && r.data.updated >= 1 && !tl.some((x) => x.name === 'smoke-old') && tl.find((x) => x.name === 'smoke-new').count >= 2, '10) tag rename merges into existing');
r = await http('/api/tags', { method: 'DELETE', body: { name: 'smoke-new' } });
ok(r.status === 200 && r.data.updated >= 2 && !(await http('/api/tags')).data.tags.some((x) => x.name === 'smoke-new'), '10) tag delete');

const rid = 'smoke-submit-run';
r = await http('/api/reimbursements/import', { method: 'POST', body: { source: 'smoke', run_id: rid, items: [{ external_ref: 'sub-1', amount: '12.00', merchant: 'Submit A' }, { external_ref: 'sub-2', amount: '8.00', merchant: '=Submit B' }] } });
const subIds = r.data.results.map((x) => x.transaction_id);
ok((await http('/api/reimbursements/submit', { method: 'POST', body: {} })).status === 400, '10) submit requires selector');
r = await http('/api/reimbursements/submit', { method: 'POST', token: T, body: { run_id: rid, transaction_ids: [subIds[0]] } });
ok(r.status === 200 && r.data.updated === 1 && r.data.transaction_ids[0] === subIds[0], '10) submit allows API token and AND-combines selectors');
r = await http('/api/reimbursements/submit', { method: 'POST', body: { run_id: rid } });
ok(r.data.updated === 1 && r.data.transaction_ids[0] === subIds[1], '10) submit moves remaining pending only (idempotent)');
r = await http('/api/reimbursements/submit', { method: 'POST', body: { run_id: rid } });
ok(r.data.updated === 0, '10) submit replay updates nothing');
await http('/api/reimbursements/confirm', { method: 'POST', body: { confirmation_source: 'manual', transaction_ids: [subIds[0]] } });
r = await http('/api/reimbursements/submit', { method: 'POST', body: { transaction_ids: subIds } });
ok(r.data.updated === 0 && (await http(`/api/transactions/${subIds[0]}`)).data.transaction.reimbursement_status === 'reimbursed', '10) submit never downgrades reimbursed');
const month = new Date().toISOString().slice(0, 7);
r = await http(`/api/export/csv?month=${month}&reimbursement_run_id=${rid}`);
ok(r.status === 200 && /reimbursable,reimbursement_status,reimbursement_run_id,reimbursement_confirmation_source,reimbursement_confirmed_at/.test(r.text.split('\r\n')[0]) && r.text.includes(',1,reimbursed,') && r.text.includes(',1,submitted,'), '10) CSV has reimbursement columns');
ok(r.text.includes("'=Submit B"), '10) CSV still sanitizes formulas');

// 11. H1 Bearer allowlist, token 180-day lifecycle, rotate, revoke, self-renewal & Notifybot signing
ok((await http(`/api/export/csv?month=${month}`, { token: T })).status === 403, '11) H1: Bearer token blocked on GET /api/export/csv (403)');
ok((await http('/api/accounts', { method: 'POST', token: T, body: { name: 'TokAcc', type: 'cash' } })).status === 403, '11) H1: Bearer token blocked on POST /api/accounts (403)');
ok((await http(`/api/transactions/${subIds[0]}`, { method: 'PUT', token: T, body: { merchant: 'Hack' } })).status === 403, '11) H1: Bearer token blocked on PUT /api/transactions/:id (403)');
ok((await http(`/api/transactions/${subIds[0]}`, { method: 'DELETE', token: T })).status === 403, '11) H1: Bearer token blocked on DELETE /api/transactions/:id (403)');
ok((await http('/api/receipts/00000000-0000-0000-0000-000000000000', { method: 'GET', token: T })).status === 403, '11) H1: Bearer token blocked on GET /api/receipts/:id (403)');
ok((await http('/api/receipts/00000000-0000-0000-0000-000000000000', { method: 'DELETE', token: T })).status === 403, '11) H1: Bearer token blocked on DELETE /api/receipts/:id (403)');
ok((await http('/api/export/database', { token: T })).status === 403, '11) H1: Bearer token blocked on GET /api/export/database (403)');
ok((await http('/api/tokens', { token: T })).status === 403, '11) H1: Bearer token blocked on GET /api/tokens (403)');
ok((await http('/api/accounts', { token: T })).status === 200, '11) H1: Bearer token allowed on GET /api/accounts');
ok((await http('/api/ai/usage', { token: T })).status === 200, '11) H1: Bearer token allowed on GET /api/ai/usage');
ok((await http('/api/auth/me', { token: T })).status === 200, '11) H1: Bearer token allowed on GET /api/auth/me');
r = await http('/api/ingest', { method: 'POST', token: T, body: { merchant: 'Token Ingest Cafe', amount: '5.50', account_id: checking.id, idempotency_key: 'smoke-tok-ingest-1' } });
ok((r.status === 200 || r.status === 201) && !!r.data.transaction, '11) H1: Bearer token allowed on POST /api/ingest');
r = await http('/api/reimbursements/import', { method: 'POST', token: T, body: { source: 'smoke-tok', run_id: 'smoke-tok-run', items: [{ external_ref: 'tok-reimb-1', amount: '6.00', merchant: 'Tok Reimb' }] } });
ok((r.status === 200 || r.status === 201) && r.data.results?.length === 1, '11) H1: Bearer token allowed on POST /api/reimbursements/import');
const tokReimbId = r.data.results[0].transaction_id;
ok((await http('/api/reimbursements/confirm', { method: 'POST', token: T, body: { confirmation_source: 'auto_callback', transaction_ids: [tokReimbId] } })).status === 200, '11) H1: Bearer token allowed on POST /api/reimbursements/confirm');

// Token lifecycle: current info, renewal window enforcement, short-TTL self-renewal, panel rotate, revoke
r = await http('/api/tokens/current', { token: T });
ok(r.status === 200 && r.data.id === rTokInit.data.id && r.data.days_remaining === 180 && r.data.renewable === false && r.data.renew_window_days === 60, '11) GET /api/tokens/current returns 180-day metadata (not yet renewable)');
r = await http('/api/tokens/renew', { method: 'POST', token: T });
ok(r.status === 400 && r.data.renewable === false && r.data.days_remaining === 180 && r.data.renew_window_days === 60, '11) POST /api/tokens/renew rejected (400) outside 60-day window');

const shortRes = await http('/api/tokens', { method: 'POST', body: { name: 'short-shortcut', ttl_days: 30 } });
ok(shortRes.status === 201 && shortRes.data.days_remaining === 30, '11) short 30-day token created');
const tokenList = (await http('/api/tokens')).data.tokens;
const shortEntry = tokenList.find((x) => x.id === shortRes.data.id);
ok(shortEntry && shortEntry.status === 'expiring_soon' && shortEntry.days_remaining === 30 && shortEntry.reminder_stage === 0, '11) GET /api/tokens shows expiring_soon status for 30-day token');
r = await http('/api/tokens/current', { token: shortRes.data.token });
ok(r.status === 200 && r.data.renewable === true && r.data.days_remaining === 30, '11) short token reports renewable:true');
const renewedRes = await http('/api/tokens/renew', { method: 'POST', token: shortRes.data.token });
ok(renewedRes.status === 200 && renewedRes.data.token?.startsWith('jgz_') && renewedRes.data.replaced_token_id === shortRes.data.id && renewedRes.data.days_remaining === 180, '11) POST /api/tokens/renew succeeds within 60-day window and issues 180-day token');
ok((await http('/api/tokens/current', { token: shortRes.data.token })).status === 401, '11) old token revoked immediately after self-renewal (401)');
r = await http('/api/tokens/current', { token: renewedRes.data.token });
ok(r.status === 200 && r.data.id === renewedRes.data.id && r.data.renewable === false, '11) renewed token is active with fresh 180-day TTL');

const rotatedRes = await http(`/api/tokens/${renewedRes.data.id}/rotate`, { method: 'POST', body: {} });
ok(rotatedRes.status === 200 && rotatedRes.data.token?.startsWith('jgz_') && rotatedRes.data.replaced_token_id === renewedRes.data.id && rotatedRes.data.days_remaining === 180, '11) POST /api/tokens/:id/rotate issues replacement 180-day token');
ok((await http('/api/tokens/current', { token: renewedRes.data.token })).status === 401, '11) previous token revoked after panel rotate (401)');
ok((await http('/api/tokens/current', { token: rotatedRes.data.token })).status === 200, '11) rotated token works immediately');

r = await http(`/api/tokens/${rotatedRes.data.id}`, { method: 'DELETE' });
ok(r.status === 200 && r.data.ok === true, '11) DELETE /api/tokens/:id revokes token');
ok((await http('/api/tokens/current', { token: rotatedRes.data.token })).status === 401, '11) revoked token rejected (401)');
const afterRevoke = (await http('/api/tokens')).data.tokens.find((x) => x.id === rotatedRes.data.id);
ok(afterRevoke && afterRevoke.status === 'revoked', '11) GET /api/tokens reports revoked status');

// Notifybot client (offline unit check)
const notifySkip = await sendNotify({}, { title: 'Test', content: 'Body' });
ok(notifySkip.ok === false && notifySkip.skipped === true && notifySkip.reason === 'not_configured', '11) Notifybot skips cleanly when unconfigured');
const sigGot = await signNotifyPayload('unit-secret', '1700000000', '{"title":"hi"}');
const sigExp = createHmac('sha256', 'unit-secret').update('1700000000.{"title":"hi"}').digest('hex');
ok(sigGot === sigExp, '11) Notifybot Web Crypto HMAC-SHA256 matches canonical digest');

// 12. Step 2: H2 server AI quota ceiling & model allowlist, usage preservation, M5 multipart caps
r = await http('/api/settings/ai', { method: 'PUT', body: { primary_model: 'gemini-2.5-pro' } });
ok(r.status === 400, '12) H2: disallowed primary_model (gemini-2.5-pro) rejected without BYOK (400)');
r = await http('/api/settings/ai', { method: 'PUT', body: { fallback_model: 'gemini-4-hydrogen' } });
ok(r.status === 400, '12) H2: disallowed fallback_model rejected without BYOK (400)');
r = await http('/api/settings/ai', { method: 'PUT', body: { primary_model: 'gemini-2.5-flash', quota_limit: 999999, fallback_quota_limit: 999999 } });
ok(r.status === 200 && r.data.settings.primary_model === 'gemini-2.5-flash' && r.data.settings.quota_limit === 50 && r.data.settings.fallback_quota_limit === 50, '12) H2: allowed server model accepted and quota_limit/fallback_quota_limit clamped to aiDailyMax (50)');
r = await http('/api/settings/ai', { method: 'PUT', body: { gemini_api_key: 'AIzaSmokeByokTestKey1234567890', primary_model: 'gemini-2.5-pro', quota_limit: 200 } });
ok(r.status === 200 && r.data.settings.has_user_key === true && r.data.settings.primary_model === 'gemini-2.5-pro' && r.data.settings.quota_limit === 200, '12) H2: BYOK allows custom model and higher quota_limit');
r = await http('/api/settings/ai', { method: 'PUT', body: { clear_api_key: true } });
ok(r.status === 200 && r.data.settings.has_user_key === false && r.data.settings.primary_model !== 'gemini-2.5-pro' && r.data.settings.quota_limit <= 50, '12) H2: clearing BYOK sanitizes model back to allowlist and clamps quota_limit');
r = await http('/api/import/database', { method: 'POST', body: {
  format: 'jotledger-db-v1',
  ai_usage_periods: [{ period_key: 'daily:2026-12-27T00', user_id: 'smoke', primary_used: 0, fallback_used: 0, last_model: 'x', updated_at: new Date().toISOString() }],
  ai_usage_daily: [{ date_utc: '2026-12-27', user_id: 'smoke', used_requests: 0, updated_at: new Date().toISOString() }],
} });
ok(r.status === 200 && r.data.imported.ai_usage_periods === 0 && r.data.imported.ai_usage_daily === 0, '12) H2: DB import never overwrites ai_usage_periods / ai_usage_daily');

// M5: multipart file count (>2 -> 400) and size cap (>10MB -> 413)
{
  const fd3 = new FormData();
  fd3.append('image', new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), 'a.png');
  fd3.append('file', new Blob([new Uint8Array([4, 5, 6])], { type: 'image/png' }), 'b.png');
  fd3.append('audio', new Blob([new Uint8Array([7, 8, 9])], { type: 'audio/mp4' }), 'c.m4a');
  const res3 = await fetch(`${BASE}/api/ingest`, { method: 'POST', headers: { Origin: BASE }, body: fd3 });
  ok(res3.status === 400, '12) M5: multipart upload with >2 files rejected (400)');

  const fdBig = new FormData();
  fdBig.append('image', new Blob([new Uint8Array(10 * 1024 * 1024 + 1024)], { type: 'image/png' }), 'big.png');
  const resBig = await fetch(`${BASE}/api/ingest`, { method: 'POST', headers: { Origin: BASE }, body: fdBig });
  ok(resBig.status === 413, '12) M5: oversized multipart upload (>10 MB) rejected (413)');
}

// 13. Step 3: M1 enc:v2 AAD & fail-closed, M2 logout CSRF, M3 orig_iat 30d cap & session_version revocation
{
  const encEnv = { AUTH_MODE: 'access', SETTINGS_ENCRYPTION_KEY: 'test-encryption-key-at-least-16' };
  const sealedV2 = await sealApiKey(encEnv, 'AIzaSecretKeyForUserA', 'user-a');
  ok(sealedV2.startsWith('enc:v2:'), '13) M1: sealApiKey emits enc:v2 with userId AAD');
  ok((await openApiKey(encEnv, sealedV2, 'user-a')) === 'AIzaSecretKeyForUserA', '13) M1: enc:v2 decrypts with matching userId AAD');
  ok((await openApiKey(encEnv, sealedV2, 'user-b')) === null, '13) M1: enc:v2 rejects mismatched userId AAD');
  const legacyV1 = await encryptAtRest('AIzaLegacyV1Key', encEnv.SETTINGS_ENCRYPTION_KEY);
  ok(legacyV1.startsWith('enc:v1:') && (await openApiKey(encEnv, legacyV1, 'user-a')) === 'AIzaLegacyV1Key', '13) M1: legacy enc:v1 remains decryptable');
  let accessFailed = false;
  try { await sealApiKey({ AUTH_MODE: 'access' }, 'AIzaNoKey', 'user-a'); } catch { accessFailed = true; }
  ok(accessFailed, '13) M1: access mode without encryption key fails closed (throws)');
  let entraFailed = false;
  try { await sealApiKey({ AUTH_MODE: 'entra', SETTINGS_ENCRYPTION_KEY: 'short' }, 'AIzaShort', 'user-a'); } catch { entraFailed = true; }
  ok(entraFailed, '13) M1: entra mode with <16-char key fails closed (throws)');
  ok((await sealApiKey({ AUTH_MODE: 'single' }, 'AIzaDevPlain', 'user-a')) === 'plain:AIzaDevPlain', '13) M1: single mode retains dev plain: fallback');
}

// M2: live HTTP logout CSRF checks
{
  const rGet = await http('/api/auth/logout', { method: 'GET' });
  ok(rGet.status === 405 && rGet.headers.get('allow') === 'POST', '13) M2: GET /api/auth/logout -> 405 with Allow: POST');
  const rDel = await http('/api/auth/logout', { method: 'DELETE' });
  ok(rDel.status === 405 && rDel.headers.get('allow') === 'POST', '13) M2: DELETE /api/auth/logout -> 405 with Allow: POST');
  const rBadOrigin = await fetch(`${BASE}/api/auth/logout`, { method: 'POST', headers: { Origin: 'https://evil.example.com' } });
  ok(rBadOrigin.status === 403, '13) M2: POST /api/auth/logout with cross-origin Origin -> 403');
  const rTokLogout = await http('/api/auth/logout', { method: 'POST', token: T });
  ok(rTokLogout.status === 403, '13) M2: POST /api/auth/logout rejects Bearer token (403)');
  const rGoodLogout = await fetch(`${BASE}/api/auth/logout`, { method: 'POST', headers: { Origin: BASE } });
  const setCookie = rGoodLogout.headers.get('set-cookie') || '';
  ok(rGoodLogout.status === 200 && /jgz_session=.*Max-Age=0/i.test(setCookie) && /jgz_stepup=.*Max-Age=0/i.test(setCookie), '13) M2: same-origin POST /api/auth/logout -> 200 and clears session & stepup cookies');
}

// M3: absolute 30-day orig_iat cap & server-side session_version revocation
{
  const mockUser = { id: 'entra_u1', email: 'u1@example.com', display_name: 'U1', auth_provider: 'entra', default_currency: 'CAD', timezone: 'UTC', session_version: 1 };
  const mockDb = {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() {
              if (/SELECT \* FROM users WHERE id = \?/i.test(sql) && args[0] === mockUser.id) return { ...mockUser };
              return null;
            },
            async run() {
              if (/UPDATE users SET session_version/i.test(sql) && args[1] === mockUser.id) {
                mockUser.session_version += 1;
                return { meta: { changes: 1 } };
              }
              return { meta: { changes: 0 } };
            },
          };
        },
      };
    },
  };
  const entraEnv = { AUTH_MODE: 'entra', SESSION_SECRET: 'entra-test-session-secret-0123456789', DB: mockDb };
  const nowSec = Math.floor(Date.now() / 1000);
  const validTok = await signSessionCookieValue(entraEnv, { uid: mockUser.id, sv: 1, origIat: nowSec, now: nowSec });
  const verified = await verifySessionCookieValue(entraEnv, validTok, nowSec + 60);
  ok(verified && verified.uid === mockUser.id && verified.sv === 1 && verified.orig_iat === nowSec, '13) M3: signed jgz_session carries orig_iat & sv');
  const expiredAbsTok = await signSessionCookieValue(entraEnv, { uid: mockUser.id, sv: 1, origIat: nowSec - 29 * 86400, now: nowSec });
  ok((await verifySessionCookieValue(entraEnv, expiredAbsTok, nowSec + 2 * 86400)) === null, '13) M3: session rejected once now - orig_iat > 30 days');
  const reqValid = new Request('https://ledger.example.com/api/auth/me', { headers: { Cookie: `jgz_session=${validTok}` } });
  const authOk = await authenticate(reqValid, entraEnv);
  ok(authOk && authOk.via === 'session' && authOk.user.id === mockUser.id, '13) M3: valid jgz_session authenticates when sv matches');
  const logoutReq = new Request('https://ledger.example.com/api/auth/logout', {
    method: 'POST',
    headers: { Origin: 'https://ledger.example.com', Cookie: `jgz_session=${validTok}` },
  });
  const logoutRes = await handleAuthRoutes(logoutReq, entraEnv, new URL(logoutReq.url));
  ok(logoutRes && logoutRes.status === 200 && mockUser.session_version === 2, '13) M3: POST /api/auth/logout increments users.session_version');
  const authAfterLogout = await authenticate(reqValid, entraEnv);
  ok(authAfterLogout === null, '13) M3: old jgz_session cookie rejected immediately after logout (sv mismatch)');
  const meAfterLogout = await handleAuthRoutes(reqValid, entraEnv, new URL(reqValid.url));
  ok(meAfterLogout && /jgz_session=.*Max-Age=0/i.test(meAfterLogout.headers.get('set-cookie') || ''), '13) M3: rejected jgz_session cookie is cleared via Set-Cookie Max-Age=0');
}

// 14. Step 4: M4 AI reward bounds & estimated status, M7 cooldown 429, L1 receipt import validation, L3 Object.hasOwn
{
  const normBad = normalizeParsed({
    kind: 'expense', merchant: 'Test', amount: 10, currency: 'USD',
    receipt_exchange_rate: 1e9,
    reward_activity: [
      { reward_type: 'points', event_type: 'earned', units: -10 },
      { reward_type: 'points', event_type: 'earned', units: 2e9 },
      { reward_type: 'points', event_type: 'earned', units: 500, unit_name: 'pts' },
    ],
  }, { tz: 'UTC', defaultCurrency: 'CAD' });
  ok(normBad.receipt_exchange_rate === null, '14) M4: out-of-range receipt_exchange_rate (>1e6) normalized to null');
  const normTiny = normalizeParsed({ kind: 'expense', merchant: 'Test', amount: 10, currency: 'USD', receipt_exchange_rate: 1e-9 }, { tz: 'UTC', defaultCurrency: 'CAD' });
  ok(normTiny.receipt_exchange_rate === null, '14) M4: out-of-range receipt_exchange_rate (<1e-6) normalized to null');
  const normOk = normalizeParsed({ kind: 'expense', merchant: 'Test', amount: 10, currency: 'USD', receipt_exchange_rate: 1.35 }, { tz: 'UTC', defaultCurrency: 'CAD' });
  ok(normOk.receipt_exchange_rate === 1.35, '14) M4: valid receipt_exchange_rate preserved');
  ok(normBad.reward_activity.length === 1 && normBad.reward_activity[0].units === 500, '14) M4: negative and >1e9 reward units filtered out; valid units kept');
  let capturedSql = '';
  const stubEnv = { DB: { prepare(sql) { capturedSql = sql; return { bind: () => ({ sql }) }; } } };
  recognizedRewardStmts(stubEnv, { id: 'u1' }, 'tx1', { account_id: 'a1', occurred_at: '2026-12-27T00:00:00' }, normBad.reward_activity, new Date().toISOString());
  ok(/'estimated'/.test(capturedSql) && !/'posted'/.test(capturedSql), '14) M4: AI-extracted reward events stored as estimated (never posted)');

  // M7: per-user cooldown on /api/settings/ai/test
  const test1 = await http('/api/settings/ai/test', { method: 'POST' });
  const test2 = await http('/api/settings/ai/test', { method: 'POST' });
  ok(test1.status === 200 && test2.status === 429 && Number(test2.headers.get('retry-after')) >= 1, '14) M7: /api/settings/ai/test enforces per-user cooldown (429 + Retry-After)');

  // L1 & L3: receipt MIME/URI/path traversal validation & prototype-safe account_map
  const now = new Date().toISOString();
  const rImp = await http('/api/import/database', { method: 'POST', body: {
    format: 'jotledger-db-v1',
    accounts: [{ id: 'toString', name: 'Proto Safe', type: 'cash', currency: 'CAD', balance_cents: 0, is_default: 0, archived: 0, created_at: now, updated_at: now }],
    receipts: [
      { id: 'rcpt-bad-mime', transaction_id: null, storage_type: 'r2', storage_key: 'smoke/2026/12/x.html', mime_type: 'text/html', created_at: now },
      { id: 'rcpt-bad-uri', transaction_id: null, storage_type: 'external_url', storage_key: 'javascript:alert(1)', mime_type: null, created_at: now },
      { id: 'rcpt-bad-trav', transaction_id: null, storage_type: 'r2', storage_key: 'smoke/../other/x.jpg', mime_type: 'image/jpeg', created_at: now },
      { id: 'rcpt-good', transaction_id: null, storage_type: 'r2', storage_key: 'smoke/2026/12/ok.jpg', mime_type: 'image/jpeg', created_at: now },
    ],
  } });
  ok(rImp.status === 200 && rImp.data.imported.receipts === 1 && rImp.data.imported.skipped.receipts === 3, '14) L1 & L3: importLedger skips invalid MIME/URI/traversal receipts and handles prototype keys safely');
}

// 9. account data wipe (last: destructive, ephemeral DB only)
r = await http('/api/settings/stepup');
ok(r.status === 200 && r.data.stepup.stepup_required === false && r.data.stepup.passcode_enabled === false, '9) default mode keeps stepup disabled (DELETE_MY_DATA compatible)');
ok((await http('/api/settings/wipe', { method: 'POST', token: T, body: { confirm: 'DELETE_MY_DATA' } })).status === 403, '9) wipe refuses API token (403)');
ok((await http('/api/settings/wipe', { method: 'POST', body: {} })).status === 400, '9) wipe without confirm -> 400');
ok((await http('/api/settings/wipe', { method: 'POST', body: { confirm: 'yes' } })).status === 400, '9) wipe with wrong confirm -> 400');
ok((await txCount()) > 0, '9) data exists before wipe');
r = await http('/api/settings/wipe', { method: 'POST', body: { confirm: 'DELETE_MY_DATA', include_ai_settings: true } });
ok(r.status === 200 && r.data.ok === true && !r.data.wiped.includes('ai_usage_periods') && !r.data.wiped.includes('ai_usage_daily'), '9) wipe with DELETE_MY_DATA -> 200 (preserves ai_usage tables)');
ok((await http('/api/accounts')).data.accounts.length === 0, '9) accounts emptied');
t = await tool(T, 'list_transactions', {});
ok(!t.isError && t.payload.total === 0 && t.payload.transactions.length === 0, '9) list_transactions emptied (token still valid)');
ok((await http('/api/categories')).data.categories.length === 0, '9) categories emptied');
r = await http('/api/settings/wipe', { method: 'POST', body: { confirm: 'DELETE_MY_DATA', reseed_defaults: true } });
ok(r.status === 200 && (await http('/api/accounts')).data.accounts.length === 1, '9) reseed_defaults recreates default account');

console.log(failed ? `\n${failed} FAILED` : '\nALL SMOKE TESTS PASSED');
process.exit(failed ? 1 : 0);
