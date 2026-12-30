// Reward programs and card identifiers are user scoped. Reward balances never alter cash accounts.
import { json, errorResponse, readJson, uuid, nowIso, str, HttpError } from '../utils.js';
import { createTransaction } from './transactions.js';
import { getRate } from '../fx.js';

const REWARD_TYPES = ['points', 'miles', 'cash'];
const IDENTIFIER_KINDS = ['physical', 'virtual', 'apple_pay', 'google_pay', 'other'];
const FREQUENCIES = ['statement', 'monthly', 'threshold', 'manual'];

async function ownedAccount(db, userId, id) {
  const account = await db.prepare('SELECT * FROM accounts WHERE id = ? AND user_id = ?').bind(id, userId).first();
  if (!account) throw new HttpError(404, 'Account not found');
  return account;
}

async function categoryGroups(ctx) {
  const { request, env, user } = ctx;
  const db = env.DB;
  if (request.method === 'GET') {
    const { results } = await db.prepare('SELECT * FROM category_groups WHERE user_id = ? ORDER BY kind, sort_order, name').bind(user.id).all();
    return json({ groups: results });
  }
  if (request.method !== 'POST') return errorResponse(405, 'Use GET or POST');
  denyToken(ctx);
  const body = await readJson(request);
  const name = str(body.name, 40);
  const kind = body.kind;
  if (!name || !['expense', 'income'].includes(kind)) throw new HttpError(400, 'name and valid kind are required');
  const id = uuid();
  const max = await db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS n FROM category_groups WHERE user_id = ? AND kind = ?').bind(user.id, kind).first();
  try {
    await db.prepare('INSERT INTO category_groups (id, user_id, name, name_en, kind, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(id, user.id, name, str(body.name_en, 40), kind, (max.n || 0) + 1, nowIso()).run();
  } catch (e) {
    if (/UNIQUE/i.test(String(e?.message))) throw new HttpError(409, 'A group with this name already exists');
    throw e;
  }
  return json({ group: await db.prepare('SELECT * FROM category_groups WHERE id = ? AND user_id = ?').bind(id, user.id).first() }, 201);
}

function denyToken(ctx) {
  if (ctx.via === 'token') throw new HttpError(403, 'API tokens cannot manage category groups');
}

async function updateGroup(ctx, id) {
  const { request, env, user } = ctx;
  denyToken(ctx);
  const body = await readJson(request);
  const group = await env.DB.prepare('SELECT * FROM category_groups WHERE id = ? AND user_id = ?').bind(id, user.id).first();
  if (!group) throw new HttpError(404, 'Group not found');
  const name = body.name === undefined ? group.name : str(body.name, 41);
  if (!name || name.length > 40) throw new HttpError(400, 'name must be 1-40 characters');
  const nameEn = body.name_en === undefined ? group.name_en : str(body.name_en, 40);
  const sort = body.sort_order === undefined ? group.sort_order : body.sort_order;
  if (!Number.isInteger(sort) || sort < 0 || sort > 100000) throw new HttpError(400, 'sort_order must be a non-negative integer');
  try {
    await env.DB.prepare('UPDATE category_groups SET name = ?, name_en = ?, sort_order = ? WHERE id = ? AND user_id = ?').bind(name, nameEn, sort, id, user.id).run();
  } catch (e) {
    if (/UNIQUE/i.test(String(e?.message))) throw new HttpError(409, 'A group with this name already exists');
    throw e;
  }
  return json({ group: await env.DB.prepare('SELECT * FROM category_groups WHERE id = ? AND user_id = ?').bind(id, user.id).first() });
}

async function deleteGroup(ctx, id) {
  const { env, user } = ctx;
  denyToken(ctx);
  const group = await env.DB.prepare('SELECT id FROM category_groups WHERE id = ? AND user_id = ?').bind(id, user.id).first();
  if (!group) throw new HttpError(404, 'Group not found');
  await env.DB.batch([
    env.DB.prepare('UPDATE categories SET group_id = NULL WHERE group_id = ? AND user_id = ?').bind(id, user.id),
    env.DB.prepare('DELETE FROM category_groups WHERE id = ? AND user_id = ?').bind(id, user.id),
  ]);
  return json({ ok: true });
}

async function reorderGroups(ctx) {
  const { request, env, user } = ctx;
  denyToken(ctx);
  const body = await readJson(request);
  const ids = body.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > 500 || ids.some((x) => typeof x !== 'string') || new Set(ids).size !== ids.length) {
    throw new HttpError(400, 'ids must be a non-empty array of unique group ids');
  }
  const { results } = await env.DB.prepare('SELECT id FROM category_groups WHERE user_id = ?').bind(user.id).all();
  const owned = new Set(results.map((r) => r.id));
  if (ids.some((x) => !owned.has(x))) throw new HttpError(400, 'ids contains an unknown group');
  const stmts = ids.map((gid, i) => env.DB.prepare('UPDATE category_groups SET sort_order = ? WHERE id = ? AND user_id = ?').bind(i, gid, user.id));
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  return json({ ok: true });
}

async function mergeGroup(ctx, id) {
  const { request, env, user } = ctx;
  denyToken(ctx);
  const body = await readJson(request);
  const targetId = str(body.target_group_id, 64);
  if (!targetId || targetId === id) throw new HttpError(400, 'target_group_id must be a different group');
  const { results } = await env.DB.prepare('SELECT id, kind FROM category_groups WHERE user_id = ? AND id IN (?, ?)').bind(user.id, id, targetId).all();
  const src = results.find((r) => r.id === id);
  const dst = results.find((r) => r.id === targetId);
  if (!src || !dst) throw new HttpError(404, 'Group not found');
  if (src.kind !== dst.kind) throw new HttpError(400, 'Groups must have the same kind');
  await env.DB.batch([
    env.DB.prepare('UPDATE categories SET group_id = ? WHERE group_id = ? AND user_id = ?').bind(targetId, id, user.id),
    env.DB.prepare('DELETE FROM category_groups WHERE id = ? AND user_id = ?').bind(id, user.id),
  ]);
  return json({ ok: true });
}

async function accountIdentifiers(ctx, accountId) {
  const { request, env, user } = ctx;
  await ownedAccount(env.DB, user.id, accountId);
  if (request.method === 'GET') {
    const { results } = await env.DB.prepare('SELECT * FROM account_identifiers WHERE account_id = ? AND user_id = ? ORDER BY created_at')
      .bind(accountId, user.id).all();
    return json({ identifiers: results });
  }
  if (request.method === 'POST') {
    const body = await readJson(request);
    const kind = body.kind || 'other';
    const last4 = String(body.last4 || '').replace(/\D/g, '');
    if (!IDENTIFIER_KINDS.includes(kind) || !/^\d{1,4}$/.test(last4)) throw new HttpError(400, 'kind and 1-4 digit last4 are required');
    const id = uuid();
    try {
      await env.DB.prepare('INSERT INTO account_identifiers (id, user_id, account_id, kind, brand, last4, label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, user.id, accountId, kind, str(body.brand, 30), last4, str(body.label, 60), nowIso()).run();
    } catch (e) {
      if (/UNIQUE/i.test(String(e?.message))) throw new HttpError(409, 'This card identifier already exists');
      throw e;
    }
    return json({ identifier: await env.DB.prepare('SELECT * FROM account_identifiers WHERE id = ? AND user_id = ?').bind(id, user.id).first() }, 201);
  }
  if (request.method === 'DELETE') {
    const id = new URL(request.url).searchParams.get('id');
    if (!id) throw new HttpError(400, 'identifier id is required');
    await env.DB.prepare('DELETE FROM account_identifiers WHERE id = ? AND account_id = ? AND user_id = ?').bind(id, accountId, user.id).run();
    return json({ ok: true });
  }
  return errorResponse(405, 'Method not allowed');
}

async function cardRewards(ctx, accountId) {
  const { request, env, user } = ctx;
  const account = await ownedAccount(env.DB, user.id, accountId);
  if (account.type !== 'credit') throw new HttpError(400, 'Rewards can only be configured on credit cards');
  if (request.method === 'GET') {
    const setting = await env.DB.prepare('SELECT * FROM card_reward_settings WHERE account_id = ? AND user_id = ?').bind(accountId, user.id).first();
    return json({ setting });
  }
  if (request.method !== 'PUT') return errorResponse(405, 'Use GET or PUT');
  const body = await readJson(request);
  const rewardType = body.reward_type || 'none';
  const frequency = body.settlement_frequency || 'statement';
  const destination = body.cash_destination || 'statement_credit';
  if (!['none', 'cashback', 'points'].includes(rewardType) || !FREQUENCIES.includes(frequency) || !['statement_credit', 'account', 'manual'].includes(destination)) {
    throw new HttpError(400, 'invalid reward configuration');
  }
  const cashbackBps = body.cashback_bps == null || body.cashback_bps === '' ? null : Number(body.cashback_bps);
  const pointsRate = body.points_per_currency == null || body.points_per_currency === '' ? null : Number(body.points_per_currency);
  if (rewardType === 'cashback' && (!Number.isInteger(cashbackBps) || cashbackBps < 1 || cashbackBps > 10000)) throw new HttpError(400, 'cashback_bps must be 1..10000');
  if (rewardType === 'points' && (!Number.isFinite(pointsRate) || pointsRate <= 0 || pointsRate > 1000)) throw new HttpError(400, 'points_per_currency must be greater than 0 and at most 1000');
  const rewardAccountId = str(body.reward_account_id, 64);
  if (rewardType === 'points') {
    const reward = rewardAccountId ? await env.DB.prepare('SELECT id, reward_type FROM reward_accounts WHERE id = ? AND user_id = ? AND archived = 0').bind(rewardAccountId, user.id).first() : null;
    if (!reward || !['points', 'miles'].includes(reward.reward_type)) throw new HttpError(400, 'Select a points or miles reward account');
  }
  const destinationAccountId = str(body.destination_account_id, 64);
  if (rewardType === 'cashback' && destination === 'account') {
    const target = destinationAccountId ? await env.DB.prepare('SELECT id, type FROM accounts WHERE id = ? AND user_id = ? AND archived = 0').bind(destinationAccountId, user.id).first() : null;
    if (!target || target.type === 'credit' || target.id === accountId) throw new HttpError(400, 'Select an active non-credit destination account');
  }
  const threshold = body.settlement_threshold_cents == null || body.settlement_threshold_cents === '' ? null : Number(body.settlement_threshold_cents);
  if (frequency === 'threshold' && (!Number.isInteger(threshold) || threshold <= 0)) throw new HttpError(400, 'threshold settlement requires a positive amount in cents');
  await env.DB.prepare(
    `INSERT INTO card_reward_settings (user_id, account_id, reward_type, cashback_bps, points_per_currency, reward_account_id,
       settlement_frequency, settlement_threshold_cents, cash_destination, destination_account_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id, account_id) DO UPDATE SET reward_type=excluded.reward_type, cashback_bps=excluded.cashback_bps,
       points_per_currency=excluded.points_per_currency, reward_account_id=excluded.reward_account_id,
       settlement_frequency=excluded.settlement_frequency, settlement_threshold_cents=excluded.settlement_threshold_cents,
       cash_destination=excluded.cash_destination, destination_account_id=excluded.destination_account_id, updated_at=excluded.updated_at`
  ).bind(user.id, accountId, rewardType, cashbackBps, pointsRate, rewardAccountId, frequency, threshold, destination, destinationAccountId, nowIso()).run();
  return json({ setting: await env.DB.prepare('SELECT * FROM card_reward_settings WHERE account_id = ? AND user_id = ?').bind(accountId, user.id).first() });
}

async function rewardAccounts(ctx, id) {
  const { request, env, user } = ctx;
  const db = env.DB;
  if (!id && request.method === 'GET') {
    const { results } = await db.prepare(
      `SELECT a.*, a.initial_units + COALESCE(SUM(CASE WHEN e.status = 'posted' THEN e.units ELSE 0 END), 0) AS balance_units,
         COUNT(DISTINCT s.account_id) AS linked_card_count
       FROM reward_accounts a LEFT JOIN reward_events e ON e.reward_account_id = a.id AND e.user_id = a.user_id
       LEFT JOIN card_reward_settings s ON s.reward_account_id = a.id AND s.user_id = a.user_id
       WHERE a.user_id = ? GROUP BY a.id ORDER BY a.archived, a.name`
    ).bind(user.id).all();
    return json({ reward_accounts: results });
  }
  if (!id && request.method === 'POST') {
    const body = await readJson(request);
    const name = str(body.name, 60);
    const unitName = str(body.unit_name, 24);
    if (!name || !REWARD_TYPES.includes(body.reward_type) || !unitName) throw new HttpError(400, 'name, reward_type and unit_name are required');
    const opening = Number(body.initial_units || 0);
    if (!Number.isFinite(opening) || Math.abs(opening) > 1e12) throw new HttpError(400, 'initial_units is invalid');
    const rid = uuid();
    const now = nowIso();
    await db.prepare('INSERT INTO reward_accounts (id, user_id, name, reward_type, unit_name, initial_units, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(rid, user.id, name, body.reward_type, unitName, opening, str(body.notes, 500), now, now).run();
    return json({ reward_account: await db.prepare('SELECT * FROM reward_accounts WHERE id = ? AND user_id = ?').bind(rid, user.id).first() }, 201);
  }
  if (id) {
    const current = await db.prepare('SELECT * FROM reward_accounts WHERE id = ? AND user_id = ?').bind(id, user.id).first();
    if (!current) return errorResponse(404, 'Reward account not found');
    if (request.method === 'PATCH' || request.method === 'PUT') {
      const body = await readJson(request);
      const name = body.name === undefined ? current.name : str(body.name, 60);
      const notes = body.notes === undefined ? current.notes : str(body.notes, 500);
      const archived = body.archived === undefined ? current.archived : (body.archived ? 1 : 0);
      if (!name) throw new HttpError(400, 'name is required');
      await db.prepare('UPDATE reward_accounts SET name = ?, notes = ?, archived = ?, updated_at = ? WHERE id = ? AND user_id = ?')
        .bind(name, notes, archived, nowIso(), id, user.id).run();
      return json({ reward_account: await db.prepare('SELECT * FROM reward_accounts WHERE id = ? AND user_id = ?').bind(id, user.id).first() });
    }
  }
  return errorResponse(405, 'Method not allowed');
}

async function rewardEvents(ctx) {
  const { request, env, user, url } = ctx;
  const eventId = url.searchParams.get('id');
  if (request.method === 'PATCH' && eventId) {
    const body = await readJson(request);
    const event = await env.DB.prepare('SELECT id FROM reward_events WHERE id = ? AND user_id = ?').bind(eventId, user.id).first();
    if (!event) return errorResponse(404, 'Reward event not found');
    const rewardId = str(body.reward_account_id, 64);
    if (rewardId) {
      const reward = await env.DB.prepare('SELECT id FROM reward_accounts WHERE id = ? AND user_id = ?').bind(rewardId, user.id).first();
      if (!reward) throw new HttpError(400, 'reward_account_id not found');
    }
    await env.DB.prepare('UPDATE reward_events SET reward_account_id = ? WHERE id = ? AND user_id = ?').bind(rewardId, eventId, user.id).run();
    return json({ ok: true });
  }
  if (request.method === 'GET') {
    const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 50));
    const { results } = await env.DB.prepare(
      `SELECT e.*, r.name AS reward_account_name, a.name AS card_account_name
       FROM reward_events e LEFT JOIN reward_accounts r ON r.id=e.reward_account_id AND r.user_id=e.user_id
       LEFT JOIN accounts a ON a.id=e.card_account_id AND a.user_id=e.user_id
       WHERE e.user_id = ? ORDER BY e.occurred_at DESC, e.created_at DESC LIMIT ?`
    ).bind(user.id, limit).all();
    return json({ reward_events: results });
  }
  if (request.method !== 'POST') return errorResponse(405, 'Use GET or POST');
  const body = await readJson(request);
  const accountId = str(body.reward_account_id, 64);
  const reward = accountId ? await env.DB.prepare('SELECT * FROM reward_accounts WHERE id = ? AND user_id = ? AND archived = 0').bind(accountId, user.id).first() : null;
  const cardId = str(body.card_account_id, 64);
  const card = cardId ? await ownedAccount(env.DB, user.id, cardId) : null;
  const type = body.reward_type || (reward?.reward_type === 'cash' ? 'cashback' : reward?.reward_type);
  const eventType = body.event_type || 'earned';
  if (!['points', 'miles', 'cashback'].includes(type) || !['earned', 'redeemed', 'adjustment', 'settlement'].includes(eventType)) throw new HttpError(400, 'invalid reward event');
  if (reward && !((type === 'cashback' && reward.reward_type === 'cash') || type === reward.reward_type)) throw new HttpError(400, 'reward type does not match the selected reward account');
  const amountCents = body.amount_cents == null || body.amount_cents === '' ? null : Number(body.amount_cents);
  let units = body.units == null || body.units === '' ? null : Number(body.units);
  if (units !== null && (!Number.isFinite(units) || Math.abs(units) > 1e12)) throw new HttpError(400, 'units is invalid');
  if (type === 'cashback' && amountCents === null) throw new HttpError(400, 'cashback event requires amount_cents');
  if (amountCents !== null && (!Number.isSafeInteger(amountCents) || Math.abs(amountCents) > 1e12)) throw new HttpError(400, 'amount_cents is invalid');
  const idemKey = str(body.idempotency_key, 200);
  if (idemKey) {
    const existing = await env.DB.prepare('SELECT * FROM reward_events WHERE user_id = ? AND idempotency_key = ?').bind(user.id, idemKey).first();
    if (existing) return json({ reward_event: existing, duplicate: true });
  }
  if (eventType === 'earned' && units !== null) units = Math.abs(units);
  if ((eventType === 'redeemed' || eventType === 'settlement') && units !== null) units = -Math.abs(units);
  let transactionId = str(body.transaction_id, 64);
  if (eventType === 'settlement') {
    if (!card) throw new HttpError(400, 'settlement requires card_account_id');
    if (!Number.isInteger(amountCents) || amountCents <= 0) throw new HttpError(400, 'settlement requires a positive amount_cents');
    if (!idemKey) throw new HttpError(400, 'settlement requires an idempotency_key');
    const setting = await env.DB.prepare('SELECT * FROM card_reward_settings WHERE account_id = ? AND user_id = ?').bind(cardId, user.id).first();
    if (type === 'cashback' && (!setting || setting.reward_type !== 'cashback')) throw new HttpError(400, 'configure this card’s cashback destination before settling rewards');
    if (setting?.cash_destination === 'statement_credit' && type === 'cashback') {
      const result = await createTransaction(env, user, {
        kind: 'reward_credit', merchant: `返现抵扣 - ${card.name}`, amount_cents: amountCents, currency: card.currency,
        account_id: cardId, occurred_at: body.occurred_at, source: 'reward', idempotency_key: `reward-settlement:${idemKey || uuid()}`,
        tags: ['reward', 'cashback'], status: 'confirmed',
      });
      transactionId = result.transaction.id;
    } else if (setting?.cash_destination === 'account' && type === 'cashback') {
      const target = setting.destination_account_id;
      if (!target) throw new HttpError(400, 'cashback destination account is not configured');
      const destination = await ownedAccount(env.DB, user.id, target);
      const payoutRate = destination.currency === card.currency ? { rate: 1, source: 'same' } : await getRate(env, user, card.currency, destination.currency);
      if (payoutRate.source === 'fallback') throw new HttpError(400, 'cashback payout exchange rate is unavailable');
      const payoutCents = Math.round(amountCents * payoutRate.rate);
      const baseRate = destination.currency === user.default_currency ? { rate: 1, source: 'same' } : await getRate(env, user, destination.currency, user.default_currency);
      if (baseRate.source === 'fallback') throw new HttpError(400, 'cashback payout base currency rate is unavailable');
      const result = await createTransaction(env, user, {
        kind: 'income', merchant: `信用卡返现 - ${card.name}`, amount_cents: payoutCents, currency: destination.currency,
        exchange_rate: baseRate.rate, fx_source: baseRate.source === 'same' ? null : baseRate.source === 'manual' ? 'manual' : 'auto',
        exchange_rate_date: baseRate.rate_date || null, exchange_rate_provider: baseRate.source === 'same' ? null : baseRate.source,
        account_id: target, occurred_at: body.occurred_at, source: 'reward', idempotency_key: `reward-settlement:${idemKey || uuid()}`,
        tags: ['reward', 'cashback'], status: 'confirmed',
      });
      transactionId = result.transaction.id;
    }
  }
  if (transactionId) {
    const ownedTx = await env.DB.prepare('SELECT id FROM transactions WHERE id = ? AND user_id = ?').bind(transactionId, user.id).first();
    if (!ownedTx) throw new HttpError(400, 'transaction_id not found');
  }
  const id = uuid();
  const now = nowIso();
  await env.DB.prepare(
    `INSERT INTO reward_events (id, user_id, reward_account_id, card_account_id, transaction_id, reward_type, event_type,
       status, units, amount_cents, unit_name, note, idempotency_key, occurred_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'posted', ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, user.id, reward?.id || null, cardId, transactionId, type, eventType, units, amountCents,
    reward?.unit_name || str(body.unit_name, 24), str(body.note, 500), idemKey, str(body.occurred_at, 32) || now.slice(0, 19), now).run();
  return json({ reward_event: await env.DB.prepare('SELECT * FROM reward_events WHERE id = ? AND user_id = ?').bind(id, user.id).first() }, 201);
}

export async function handleRewardRoutes(ctx) {
  const { url } = ctx;
  let m = /^\/api\/category-groups$/.exec(url.pathname);
  if (m) return categoryGroups(ctx);
  if (url.pathname === '/api/category-groups/reorder') return ctx.request.method === 'POST' ? reorderGroups(ctx) : errorResponse(405, 'Use POST');
  m = /^\/api\/category-groups\/([^/]+)\/merge$/.exec(url.pathname);
  if (m) return ctx.request.method === 'POST' ? mergeGroup(ctx, m[1]) : errorResponse(405, 'Use POST');
  m = /^\/api\/category-groups\/([^/]+)$/.exec(url.pathname);
  if (m) {
    if (ctx.request.method === 'PUT' || ctx.request.method === 'PATCH') return updateGroup(ctx, m[1]);
    if (ctx.request.method === 'DELETE') return deleteGroup(ctx, m[1]);
    return errorResponse(405, 'Use PUT or DELETE');
  }
  m = /^\/api\/reward-accounts(?:\/([^/]+))?$/.exec(url.pathname);
  if (m) return rewardAccounts(ctx, m[1] || null);
  if (url.pathname === '/api/reward-events') return rewardEvents(ctx);
  m = /^\/api\/accounts\/([^/]+)\/(identifiers|rewards)$/.exec(url.pathname);
  if (m) return m[2] === 'identifiers' ? accountIdentifiers(ctx, m[1]) : cardRewards(ctx, m[1]);
  return null;
}

/** Estimated card rewards are replaced atomically whenever a transaction changes. */
export async function estimatedRewardStmts(env, user, transactionId, input, now) {
  const remove = env.DB.prepare("DELETE FROM reward_events WHERE user_id = ? AND transaction_id = ? AND status = 'estimated'").bind(user.id, transactionId);
  if (input.status !== 'confirmed' || input.kind !== 'expense' || !input.account_id) return [remove];
  const setting = await env.DB.prepare('SELECT * FROM card_reward_settings WHERE account_id = ? AND user_id = ?').bind(input.account_id, user.id).first();
  if (!setting || setting.reward_type === 'none') return [remove];
  const baseCents = Number.isInteger(input.base_amount_cents) ? input.base_amount_cents : Math.round(input.amount_cents * input.exchange_rate);
  let type, units = null, amountCents = null, unitName = null;
  if (setting.reward_type === 'cashback') {
    type = 'cashback';
    amountCents = Math.round(baseCents * setting.cashback_bps / 10000);
  } else {
    const reward = await env.DB.prepare('SELECT unit_name, reward_type FROM reward_accounts WHERE id = ? AND user_id = ? AND archived = 0').bind(setting.reward_account_id, user.id).first();
    if (!reward) return [remove];
    type = reward.reward_type;
    units = Math.round((baseCents / 100) * setting.points_per_currency * 1000) / 1000;
    unitName = reward.unit_name;
  }
  if ((amountCents ?? units ?? 0) <= 0) return [remove];
  return [remove, env.DB.prepare(
    `INSERT INTO reward_events (id, user_id, reward_account_id, card_account_id, transaction_id, reward_type, event_type,
       status, units, amount_cents, unit_name, note, idempotency_key, occurred_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'earned', 'estimated', ?, ?, ?, 'Estimated from card earn rate', ?, ?, ?)`
  ).bind(uuid(), user.id, setting.reward_account_id, input.account_id, transactionId, type, units, amountCents, unitName,
    `estimate:${transactionId}`, input.occurred_at, now)];
}

/** Save AI-extracted issuer activity in the same D1 batch as its purchase (stored as 'estimated' until confirmed). */
export function recognizedRewardStmts(env, user, transactionId, input, events, now) {
  return (events || []).map((event, index) => env.DB.prepare(
    `INSERT INTO reward_events (id, user_id, reward_account_id, card_account_id, transaction_id, reward_type,
       event_type, status, units, amount_cents, unit_name, note, idempotency_key, occurred_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'estimated', ?, ?, ?, ?, ?, ?, ?)`
  ).bind(uuid(), user.id, event.reward_account_id || null, input.account_id || null, transactionId, event.reward_type,
    event.event_type, event.units, event.amount_cents, event.unit_name, event.note || 'AI识别的奖励活动',
    `reward-ingest:${transactionId}:${index}`, input.occurred_at, now));
}
