// Unified ingest endpoint: POST /api/ingest (JSON or multipart) and GET /api/ai/usage.
import {
  json, errorResponse, readJson, pickCents, str, parseTags, normalizeOccurredAt, HttpError, base64ToBytes, uuid, nowIso,
} from '../utils.js';
import { extractTransaction, getAiUsage, guessCategoryName } from '../ai.js';
import {
  canStoreBinary, putReceiptObject, makeReceiptRef, deleteReceiptObjects, normalizeMime,
  ALLOWED_RECEIPT_MIME, MAX_RECEIPT_BYTES,
} from '../storage.js';
import { createTransaction, getTransactionFull, itemsFromBody } from './transactions.js';
import { getRate, loadCurrencySettings } from '../fx.js';

const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const MAX_MULTIPART_FILES = 2;
const MAX_MULTIPART_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_MULTIPART_CONTENT_LENGTH = 25 * 1024 * 1024;

const EXT_MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif',
  pdf: 'application/pdf', m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', mp3: 'audio/mpeg', wav: 'audio/wav',
  ogg: 'audio/ogg', flac: 'audio/flac', webm: 'audio/webm', caf: 'audio/x-caf',
};

function inferMime(declared, filename) {
  let mime = normalizeMime(declared);
  if (mime === 'audio/x-m4a' || mime === 'audio/m4a') mime = 'audio/mp4';
  if (!mime || mime === 'application/octet-stream') {
    const ext = /\.([A-Za-z0-9]+)$/.exec(filename || '')?.[1]?.toLowerCase();
    mime = EXT_MIME[ext] || mime;
  }
  return mime;
}

const isFileLike = (v) => v && typeof v === 'object' && typeof v.arrayBuffer === 'function';
const truthyFalse = (v) => v === false || v === 'false' || v === '0' || v === 0;

/** Normalize JSON or multipart into { fields, files: [{ bytes, mime, filename, field }] }. */
async function parseRequest(request) {
  const ct = (request.headers.get('Content-Type') || '').toLowerCase();
  const files = [];
  let fields;
  if (ct.includes('multipart/form-data')) {
    const clRaw = request.headers.get('Content-Length');
    if (clRaw !== null) {
      const cl = Number(clRaw);
      if (Number.isFinite(cl) && cl > MAX_MULTIPART_CONTENT_LENGTH) {
        throw new HttpError(413, 'Multipart payload is too large (max 25 MB)');
      }
    }
    const form = await request.formData();
    fields = {};
    const pendingFiles = [];
    let declaredTotalBytes = 0;
    for (const [k, v] of form.entries()) {
      if (isFileLike(v)) {
        if (v.size === 0) continue;
        if (pendingFiles.length >= MAX_MULTIPART_FILES) {
          throw new HttpError(400, `Too many uploaded files (max ${MAX_MULTIPART_FILES})`);
        }
        if (v.size > MAX_RECEIPT_BYTES) {
          throw new HttpError(413, `${k} is too large (max 10 MB)`);
        }
        declaredTotalBytes += v.size;
        if (declaredTotalBytes > MAX_MULTIPART_TOTAL_BYTES) {
          throw new HttpError(413, 'Total uploaded file size is too large (max 20 MB)');
        }
        pendingFiles.push([k, v]);
      } else {
        fields[k] = v;
      }
    }
    let actualTotalBytes = 0;
    for (const [k, v] of pendingFiles) {
      const bytes = new Uint8Array(await v.arrayBuffer());
      if (bytes.byteLength > MAX_RECEIPT_BYTES) throw new HttpError(413, `${k} is too large (max 10 MB)`);
      actualTotalBytes += bytes.byteLength;
      if (actualTotalBytes > MAX_MULTIPART_TOTAL_BYTES) {
        throw new HttpError(413, 'Total uploaded file size is too large (max 20 MB)');
      }
      files.push({ field: k, bytes, mime: inferMime(v.type, v.name), filename: v.name || null });
    }
  } else {
    fields = await readJson(request);
    let totalBytes = 0;
    for (const [field, mimeKey] of [['image', 'image_mime'], ['file', 'file_mime'], ['audio', 'audio_mime']]) {
      const b64 = fields[`${field}_base64`];
      if (typeof b64 === 'string' && b64) {
        if (files.length >= MAX_MULTIPART_FILES) {
          throw new HttpError(400, `Too many uploaded files (max ${MAX_MULTIPART_FILES})`);
        }
        let bytes;
        try {
          bytes = base64ToBytes(b64.replace(/^data:[^,]*,/, ''));
        } catch {
          throw new HttpError(400, `${field}_base64 is not valid base64`);
        }
        if (bytes.length > MAX_RECEIPT_BYTES) throw new HttpError(413, `${field} is too large (max 10 MB)`);
        totalBytes += bytes.length;
        if (totalBytes > MAX_MULTIPART_TOTAL_BYTES) {
          throw new HttpError(413, 'Total uploaded file size is too large (max 20 MB)');
        }
        files.push({ field, bytes, mime: inferMime(fields[mimeKey], fields[`${field}_filename`] || ''), filename: str(fields[`${field}_filename`], 200) });
      }
    }
  }
  return { fields, files };
}

function normalizedBrand(value) {
  const s = String(value || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
  if (/americanexpress|amex/.test(s) || /^ae(?:\d|$)/.test(s)) return 'amex';
  if (/mastercard|万事达/.test(s) || /^mc(?:\d|$)/.test(s)) return 'mastercard';
  if (/unionpay|银联/.test(s)) return 'unionpay';
  if (/visa|维萨/.test(s)) return 'visa';
  if (/discover/.test(s)) return 'discover';
  if (/jcb/.test(s)) return 'jcb';
  if (/interac/.test(s)) return 'interac';
  return s || null;
}

function matchAccount(accounts, identifiers, { hint = null, brand = null, last4 = null } = {}) {
  const h = str(hint, 80)?.toLowerCase() || '';
  const digits = String(last4 || '').replace(/\D/g, '').slice(-4) || /(\d{4})(?!.*\d)/.exec(h)?.[1] || null;
  const wantedBrand = normalizedBrand(brand || h);
  const fuzzy = (a, value) => {
    const s = String(value || '').toLowerCase();
    return s.length >= 2 && (s.includes(a) || a.includes(s));
  };
  const scored = accounts.map((account) => {
    const aliases = identifiers.filter((identifier) => identifier.account_id === account.id);
    const accountBrand = normalizedBrand(account.card_brand || account.name || account.institution);
    const aliasMatches = !!digits && aliases.filter((x) => x.last4 === digits && (!wantedBrand || !x.brand || normalizedBrand(x.brand) === wantedBrand));
    const lastMatches = !!digits && (account.last4 === digits || aliasMatches.length > 0);
    const brandMatches = !!wantedBrand && accountBrand === wantedBrand;
    const name = String(account.name || '').toLowerCase();
    const institution = String(account.institution || '').toLowerCase();
    const exactName = !!h && name === h;
    const fuzzyName = !!h && (fuzzy(h, name) || fuzzy(h, institution));
    const score = lastMatches && brandMatches ? 120 : aliasMatches.length && brandMatches ? 115 : lastMatches ? 100 : exactName ? 60 : fuzzyName ? 40 : brandMatches ? 25 : 0;
    return { account, score, matched_by_last4: lastMatches };
  }).filter((x) => x.score > 0 && (!digits || x.matched_by_last4))
    .sort((a, b) => b.score - a.score || Number(b.account.is_default) - Number(a.account.is_default));
  if (!scored.length) return { account: null, candidates: [], ambiguous: false };
  const tied = scored.filter((x) => x.score === scored[0].score);
  if (tied.length > 1 && (digits || scored[0].score >= 60)) {
    return { account: null, candidates: tied.map((x) => x.account), ambiguous: true };
  }
  return { account: scored[0].account, candidates: [], ambiguous: false };
}

function matchCategory(categories, name, kind) {
  const n = str(name, 80)?.toLowerCase();
  if (!n) return null;
  const pool = categories.filter((c) => c.kind === kind);
  return pool.find((c) => c.name.toLowerCase() === n || (c.name_en || '').toLowerCase() === n)
    || pool.find((c) => n.includes(c.name.toLowerCase()) || c.name.toLowerCase().includes(n)
      || (c.name_en && (n.includes(c.name_en.toLowerCase()) || c.name_en.toLowerCase().includes(n))))
    || null;
}

async function ingest(ctx) {
  const { request, env, user } = ctx;
  const { fields: f, files } = await parseRequest(request);
  const notices = [];

  // 1. Idempotency check first: duplicates never consume AI quota.
  const idemKey = str(f.idempotency_key, 200);
  if (idemKey) {
    const ex = await env.DB.prepare('SELECT id FROM transactions WHERE user_id = ? AND idempotency_key = ?').bind(user.id, idemKey).first();
    if (ex) return json({ duplicate: true, transaction: await getTransactionFull(env, user.id, ex.id) });
  }

  // 2. Classify uploaded media.
  let audio = null;
  let doc = null;
  for (const file of files) {
    if (file.mime.startsWith('audio/') || file.field === 'audio') {
      if (!audio) audio = file;
    } else if (!doc) {
      doc = file;
    }
  }
  if (audio && audio.bytes.length > MAX_AUDIO_BYTES) throw new HttpError(413, 'audio is too large (max 10 MB)');
  if (doc && !ALLOWED_RECEIPT_MIME.includes(doc.mime)) throw new HttpError(415, `Unsupported file type: ${doc.mime || 'unknown'}`);
  if (audio && !audio.mime.startsWith('audio/')) audio.mime = 'audio/mp4';

  const text = str(f.text, 4000);
  const hasMedia = !!(audio || doc);
  const explicitAmount = pickCents(f, 'amount');
  const explicitMerchant = str(f.merchant, 120);
  const explicitSubtotal = pickCents(f, 'subtotal');
  if (!text && !hasMedia && explicitAmount == null && explicitSubtotal == null) {
    throw new HttpError(400, 'Provide at least one of: text, audio, image/file, or amount');
  }

  const [catRes, accRes, identifierRes] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM categories WHERE user_id = ? ORDER BY sort_order').bind(user.id),
    env.DB.prepare('SELECT * FROM accounts WHERE user_id = ? AND archived = 0 ORDER BY is_default DESC, created_at').bind(user.id),
    env.DB.prepare('SELECT account_id, kind, brand, last4, label FROM account_identifiers WHERE user_id = ?').bind(user.id),
  ]);
  const categories = catRes.results;
  const accounts = accRes.results;
  const identifiers = identifierRes.results;

  // 3. AI / fallback extraction. Skipped when the caller already gave merchant + amount and only free text.
  const needAi = hasMedia || (text && !(explicitMerchant && explicitAmount != null));
  let parsed = null;
  let aiUsed = false;
  let aiNotice = null;
  if (needAi) {
    const r = await extractTransaction(env, user, {
      text,
      audio: audio && { bytes: audio.bytes, mime: audio.mime },
      file: doc && { bytes: doc.bytes, mime: doc.mime },
      categories,
    });
    parsed = r.parsed;
    aiUsed = r.ai_used;
    aiNotice = r.notice;
  }
  const P = parsed || {};

  // 4. Merge: explicit caller fields always win over extracted ones.
  const kind = f.kind === 'income' || f.kind === 'expense' ? f.kind : P.kind || 'expense';
  const pick = (name) => {
    const v = pickCents(f, name);
    return v !== undefined ? v : P[`${name}_cents`] ?? null;
  };
  let occurredAt = null;
  if (f.occurred_at) {
    occurredAt = normalizeOccurredAt(f.occurred_at, user.timezone);
    if (!occurredAt) throw new HttpError(400, 'occurred_at is not a valid date/time');
  } else if (P.occurred_at) occurredAt = P.occurred_at;

  const amount = explicitAmount !== undefined && explicitAmount !== null ? explicitAmount : P.amount_cents ?? null;
  const amountFromParser = !(explicitAmount !== undefined && explicitAmount !== null);
  const currency = (str(f.currency, 3) || P.currency || user.default_currency).toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new HttpError(400, 'currency must be a 3-letter ISO code');
  const manualProvided = f.exchange_rate !== undefined && f.exchange_rate !== null && String(f.exchange_rate).trim() !== '';
  const manualRate = manualProvided ? Number(f.exchange_rate) : null;
  if (manualProvided && (!Number.isFinite(manualRate) || manualRate <= 0)) throw new HttpError(400, 'exchange_rate must be a positive number');
  const currencySettings = await loadCurrencySettings(env, user);
  let rate = 1;
  let fxSource = null;
  let rateDate = null;
  let rateProvider = null;
  let exactBase = null;
  if (currency !== user.default_currency) {
    if (manualProvided) {
      rate = manualRate;
      fxSource = 'manual';
      rateProvider = 'manual';
    } else if (P.settled_currency === user.default_currency && Number.isInteger(P.settled_amount_cents) && P.settled_amount_cents > 0 && Number.isInteger(amount) && amount > 0) {
      rate = P.settled_amount_cents / amount;
      exactBase = P.settled_amount_cents;
      fxSource = 'receipt';
      rateProvider = 'receipt';
    } else if (Number.isFinite(P.receipt_exchange_rate) && P.receipt_exchange_rate >= 1e-6 && P.receipt_exchange_rate <= 1e6) {
      rate = P.receipt_exchange_rate;
      fxSource = 'receipt';
      rateProvider = 'receipt';
    } else if (currencySettings.auto_fx_enabled || currencySettings.manual_rates[`${currency}:${user.default_currency}`] || currencySettings.manual_rates[`${user.default_currency}:${currency}`]) {
      const found = await getRate(env, user, currency, user.default_currency);
      if (found.source !== 'fallback') {
        rate = found.rate;
        fxSource = found.source === 'manual' ? 'manual' : 'auto';
        rateDate = found.rate_date;
        rateProvider = found.source;
        if (found.stale) notices.push('汇率来自过期缓存，请确认金额后再保存。');
      }
    }
    if (!fxSource) notices.push(`未能取得 ${currency} 到 ${user.default_currency} 的汇率，已按 1.0 暂存；请在账单中核对。`);
  }

  let account = null;
  let accountCandidates = [];
  if (f.account_id) {
    account = accounts.find((a) => a.id === f.account_id);
    if (!account) throw new HttpError(400, 'account_id not found');
  } else {
    const found = matchAccount(accounts, identifiers, { hint: f.card || P.account_hint, brand: P.card_brand, last4: P.card_last4 });
    account = found.account;
    accountCandidates = found.candidates;
    const hasLast4Hint = !!P.card_last4 || /\d{4}/.test(String(f.card || P.account_hint || ''));
    if (!account && !found.ambiguous && !hasLast4Hint) account = accounts.find((a) => a.is_default) || accounts[0] || null;
    if (found.ambiguous) notices.push(`卡号匹配到多个账户（${accountCandidates.map((a) => a.name).join('、')}），已留空，请在账单中选择。`);
  }

  let category = null;
  let categorySuggestion = null;
  if (f.category_id) {
    category = categories.find((c) => c.id === f.category_id);
    if (!category) throw new HttpError(400, 'category_id not found');
  } else {
    category = matchCategory(categories, P.category_name, kind)
      || matchCategory(categories, guessCategoryName(`${explicitMerchant || P.merchant || ''} ${text || ''}`, kind), kind)
      || categories.find((c) => c.kind === kind && c.name_en === (kind === 'income' ? 'Other income' : 'Other'))
      || null;
    if (!matchCategory(categories, P.category_name, kind) && P.category_name) categorySuggestion = str(P.category_name, 40);
  }

  const lineItems = f.line_items !== undefined && f.line_items !== ''
    ? itemsFromBody(typeof f.line_items === 'string' ? safeJson(f.line_items) : f.line_items)
    : P.line_items || [];

  const input = {
    kind,
    merchant: explicitMerchant || P.merchant || (hasMedia ? '待补充' : null),
    description: str(f.description, 500) || P.description || null,
    amount_cents: amount,
    currency,
    exchange_rate: rate,
    _base_amount_cents: exactBase,
    fx_source: fxSource,
    exchange_rate_date: rateDate,
    exchange_rate_provider: rateProvider,
    subtotal_cents: pick('subtotal'),
    tax_cents: pick('tax'),
    tax_label: str(f.tax_label, 60) || P.tax_label || (pick('tax') != null ? env.DEFAULT_TAX_LABEL || null : null),
    tip_cents: pick('tip'),
    discount_cents: pick('discount'),
    account_id: account ? account.id : null,
    category_id: category ? category.id : null,
    payment_method: str(f.payment_method, 60) || P.payment_method || null,
    occurred_at: occurredAt,
    source: str(f.source, 30) || (audio ? 'voice' : doc ? 'receipt' : text ? 'text' : 'api'),
    idempotency_key: idemKey,
    tags: [...new Set([...parseTags(f.tags), ...(P.tags || [])])],
    raw_input: str(text || P.transcript, 2000),
    ai_confidence: parsed && (aiUsed || amountFromParser) ? P.confidence : null,
    status: 'confirmed',
    items: lineItems,
    ...reimbursementFields(f),
  };

  // Not enough to build a record?
  const derivable = input.amount_cents == null && input.subtotal_cents != null;
  if (input.amount_cents == null && !derivable) {
    if (hasMedia) {
      // Keep the receipt: save a pending draft the user can complete later.
      input.amount_cents = 0;
      input.status = 'pending';
      notices.push('未能识别金额，已保存为「待确认」草稿，请在账单中补全。');
    } else if (f.auto_save !== undefined && truthyFalse(f.auto_save)) {
      /* draft preview below */
    } else {
      return json({ error: 'Could not determine an amount', draft: draftView(input), ai_used: aiUsed, ai_notice: aiNotice }, 422);
    }
  } else if (amountFromParser && parsed && P.confidence < 0.6) {
    input.status = 'pending';
    notices.push('解析置信度较低，已标记为「待确认」。');
  }
  if (!input.merchant) input.merchant = '未知商户';

  const tipPrompt = input.kind === 'expense' && input.tip_cents == null && !!category && (
    !!category.tip_expected || /餐饮|餐馆|外卖|咖啡|餐厅|restaurant|dining|food delivery|cafe|taxi|rideshare|hair|salon|spa|hotel|service/i.test(`${category.name} ${category.name_en || ''}`)
  );
  if (tipPrompt) notices.push('此类别通常有小费但未识别到，请在网页记录中核对小费金额。');
  if (f.auto_save !== undefined && truthyFalse(f.auto_save)) {
    return json({ draft: draftView(input), ai_used: aiUsed, ai_notice: aiNotice, notices, tip_prompt: tipPrompt, account_match_candidates: accountCandidates.map((a) => ({ id: a.id, name: a.name })) });
  }

  const recognizedRewards = [];
  if (Array.isArray(P.reward_activity)) {
    const { results: rewardAccounts } = await env.DB.prepare('SELECT id, name, reward_type, unit_name FROM reward_accounts WHERE user_id = ? AND archived = 0').bind(user.id).all();
    for (const event of P.reward_activity) {
      const matches = rewardAccounts.filter((r) => event.program_name && r.name.toLowerCase() === event.program_name.toLowerCase() && (event.reward_type === 'cashback' ? r.reward_type === 'cash' : r.reward_type === event.reward_type));
      const reward = matches.length === 1 ? matches[0] : null;
      if (!reward) notices.push(`识别到${event.program_name || '未命名'}${event.unit_name || event.reward_type}变动，但无法唯一匹配积分账户；已保留待关联信息。`);
      let units = event.units == null ? null : event.event_type === 'redeemed' ? -Math.abs(event.units) : event.event_type === 'earned' ? Math.abs(event.units) : event.units;
      if (units == null && reward?.reward_type === 'cash' && event.amount_cents != null) units = event.amount_cents / 100;
      recognizedRewards.push({
        reward_account_id: reward?.id || null,
        reward_type: event.reward_type,
        event_type: event.event_type,
        units,
        amount_cents: event.amount_cents,
        unit_name: reward?.unit_name || event.unit_name,
        note: event.program_name || 'AI识别的奖励活动',
      });
    }
  }

  // 5. Persist receipt (R2 object or external pointer), then the transaction.
  const receipts = [];
  try {
    if (doc) {
      if (canStoreBinary(env)) {
        receipts.push(await putReceiptObject(env, user.id, {
          bytes: doc.bytes, mimeType: doc.mime, filename: doc.filename,
          ocr: aiUsed ? { merchant: P.merchant, amount_cents: P.amount_cents, tax_cents: P.tax_cents, tip_cents: P.tip_cents, line_items: P.line_items } : null,
        }));
      } else {
        notices.push('当前为外部存储模式（或未绑定 R2），小票文件未上传；仅保存识别结果。可通过 receipt_ref_type/receipt_ref_value 关联外部位置。');
      }
    }
    const refType = str(f.receipt_ref_type, 30);
    const refValue = str(f.receipt_ref_value, 2048);
    if (refType || refValue) {
      const ref = makeReceiptRef(user.id, refType, refValue);
      if (!ref) throw new HttpError(400, 'Invalid receipt_ref_type / receipt_ref_value');
      receipts.push(ref);
    }
    const { transaction, duplicate } = await createTransaction(env, user, input, { receipts, recognizedRewards });
    if (duplicate) await deleteReceiptObjects(env, receipts);
    return json({ transaction, duplicate, ai_used: aiUsed, ai_notice: aiNotice, notices, tip_prompt: !duplicate && tipPrompt,
      category_suggestion: !duplicate ? categorySuggestion : null,
      account_match_candidates: accountCandidates.map((a) => ({ id: a.id, name: a.name })) }, duplicate ? 200 : 201);
  } catch (e) {
    await deleteReceiptObjects(env, receipts);
    throw e;
  }
}

const REIMB_STATUSES = ['pending', 'submitted', 'reimbursed'];

/** Optional reimbursement pass-through; absent fields leave ingest behavior unchanged. */
function reimbursementFields(f) {
  const status = str(f.reimbursement_status, 20);
  if (status && !REIMB_STATUSES.includes(status)) throw new HttpError(400, 'reimbursement_status must be pending, submitted, or reimbursed');
  const flagged = f.reimbursable === true || f.reimbursable === 1 || f.reimbursable === '1' || String(f.reimbursable).toLowerCase() === 'true';
  if (!flagged && !status) return {};
  return {
    reimbursable: 1,
    reimbursement_status: status || 'pending',
    reimbursement_source: str(f.reimbursement_source, 60),
    reimbursement_run_id: str(f.reimbursement_run_id, 120),
    reimbursement_external_ref: str(f.reimbursement_external_ref, 200),
  };
}

function safeJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    throw new HttpError(400, 'line_items must be valid JSON');
  }
}

function draftView(i) {
  const { items, ...rest } = i;
  return { ...rest, line_items: items };
}

export async function handleIngestRoutes(ctx) {
  const { request, url, env, user } = ctx;
  if (url.pathname === '/api/ingest') {
    if (request.method !== 'POST') return errorResponse(405, 'Use POST');
    return ingest(ctx);
  }
  if (url.pathname === '/api/ai/usage') {
    if (request.method !== 'GET') return errorResponse(405, 'Method not allowed');
    return json(await getAiUsage(env, user.id));
  }
  return null;
}
