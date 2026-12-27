// Smoke tests against an ISOLATED local wrangler dev instance (see scripts/run-smoke.sh). Zero dependencies.
import { readFileSync } from 'node:fs';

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
const T = (await http('/api/tokens', { method: 'POST', body: { name: 'smoke' } })).data.token;
ok(!!T && T.startsWith('jgz_'), 'setup: accounts and API token created');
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
const q1 = OQ.enqueueOfflineItem({ endpoint: '/api/ingest', body: { text: 'coffee 3.00', api_token: 'jgz_leak', Authorization: 'x', meta: { nested_secret: 's3cr3t' } }, label: 'coffee' });
ok(q1.item.idempotency_key.startsWith('offline:') && !q1.duplicate, '8) enqueue auto-generates offline:<uuid> key');
ok(!/jgz_leak|Authorization|s3cr3t/.test(mem.get(`${OQ.QUEUE_KEY}:user-a`)), '8) top-level and nested secrets stripped from stored queue');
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

// 9. account data wipe (last: destructive, ephemeral DB only)
r = await http('/api/settings/stepup');
ok(r.status === 200 && r.data.stepup.stepup_required === false && r.data.stepup.passcode_enabled === false, '9) default mode keeps stepup disabled (DELETE_MY_DATA compatible)');
ok((await http('/api/settings/wipe', { method: 'POST', token: T, body: { confirm: 'DELETE_MY_DATA' } })).status === 403, '9) wipe refuses API token (403)');
ok((await http('/api/settings/wipe', { method: 'POST', body: {} })).status === 400, '9) wipe without confirm -> 400');
ok((await http('/api/settings/wipe', { method: 'POST', body: { confirm: 'yes' } })).status === 400, '9) wipe with wrong confirm -> 400');
ok((await txCount()) > 0, '9) data exists before wipe');
r = await http('/api/settings/wipe', { method: 'POST', body: { confirm: 'DELETE_MY_DATA', include_ai_settings: true } });
ok(r.status === 200 && r.data.ok === true, '9) wipe with DELETE_MY_DATA -> 200');
ok((await http('/api/accounts')).data.accounts.length === 0, '9) accounts emptied');
t = await tool(T, 'list_transactions', {});
ok(!t.isError && t.payload.total === 0 && t.payload.transactions.length === 0, '9) list_transactions emptied (token still valid)');
ok((await http('/api/categories')).data.categories.length === 0, '9) categories emptied');
r = await http('/api/settings/wipe', { method: 'POST', body: { confirm: 'DELETE_MY_DATA', reseed_defaults: true } });
ok(r.status === 200 && (await http('/api/accounts')).data.accounts.length === 1, '9) reseed_defaults recreates default account');

console.log(failed ? `\n${failed} FAILED` : '\nALL SMOKE TESTS PASSED');
process.exit(failed ? 1 : 0);
