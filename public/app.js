/* 记个账 JotLedger — iOS-first PWA. Vanilla JS, no build step.
   Security: all dynamic content is inserted via textContent / DOM APIs (never innerHTML). */
'use strict';

const S = {
  me: null,
  accounts: [],
  categories: [],
  categoryGroups: [],
  rewardAccounts: [],
  tab: 'overview',
  month: monthOf(new Date()),
  billsMonth: monthOf(new Date()),
  q: '',
  addMode: 'text',
  idem: null,
};

// ---------- tiny helpers ----------
function monthOf(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
function shiftMonth(m, delta) {
  const [y, mo] = m.split('-').map(Number);
  return monthOf(new Date(y, mo - 1 + delta, 1));
}
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'selected' || k === 'disabled' || k === 'open') el[k] = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
const $ = (sel) => document.querySelector(sel);
const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); };

class ApiError extends Error {
  constructor(msg, status, data) { super(msg); this.status = status; this.data = data; }
}

async function api(path, { method = 'GET', body, form } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  const opts = { method, credentials: 'same-origin', redirect: 'manual', signal: controller.signal, headers: { Accept: 'application/json' } };
  if (form) opts.body = form;
  else if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res, raw;
  try {
    res = await fetch(path, opts);
    raw = await res.text();
  }
  catch (e) {
    clearTimeout(timer);
    throw new ApiError(e && e.name === 'AbortError' ? '请求超时，请检查连接后重试' : '无法连接服务器，请检查网络后重试', 0);
  }
  clearTimeout(timer);
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    reauthenticate();
    throw new ApiError('登录已过期，正在重新连接', 401);
  }
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.toLowerCase().includes('application/json')) {
    if (res.ok || res.status === 401 || res.status === 403) {
      reauthenticate();
      throw new ApiError('认证状态已失效，正在重新连接', 401);
    }
    throw new ApiError(`服务器暂时不可用 (${res.status || 'network'})`, res.status || 503);
  }
  let data = null;
  try { data = JSON.parse(raw); } catch { /* non-JSON */ }
  if (res.status === 401) {
    if (data && data.auth_mode === 'entra' && data.login_url) startEntraLogin(data.login_url);
    else reauthenticate(data);
    throw new ApiError('未登录', 401, data);
  }
  if (!res.ok) throw new ApiError((data && data.error) || res.statusText, res.status, data);
  return data;
}

// ---------- offline queue ----------
const OQ = () => window.OfflineQueue;
let queueBanner = null;
let flushTimer = null;
function refreshQueueBanner() {
  const n = OQ() ? OQ().listOfflineQueue().length : 0;
  if (queueBanner) { queueBanner.remove(); queueBanner = null; }
  if (!n) return;
  queueBanner = h('div', { class: 'offline-pill' }, h('span', { text: `离线队列 ${n} 条` }),
    h('button', { text: '立即同步', onclick: () => flushQueue(true) }));
  document.body.append(queueBanner);
}
async function flushQueue(manual = false) {
  if (!OQ() || !OQ().listOfflineQueue().length || !S.me || !S.me.authenticated) return;
  if (!navigator.onLine) { if (manual) toast('当前离线，恢复网络后会自动同步'); return; }
  const r = await OQ().flushOfflineQueue(async (item) => {
    const res = await api(item.endpoint, { method: 'POST', body: item.body });
    return { duplicate: !!(res && res.duplicate) };
  });
  refreshQueueBanner();
  if (r.sent || r.skipped || r.failed) {
    toast(`离线记录已同步 ${r.sent + r.skipped} 条${r.failed ? `，${r.failed} 条因数据无效被丢弃` : ''}`);
    if (r.sent) render();
  } else if (manual && r.remaining) toast('同步未完成，稍后重试');
}
function scheduleFlush() { clearTimeout(flushTimer); flushTimer = setTimeout(() => flushQueue(false), 1500); }
window.addEventListener('online', scheduleFlush);
document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleFlush(); });
/** POST that falls back to the offline queue when the network is unavailable. Returns null when queued. */
async function postOrQueue(endpoint, body, label) {
  const queue = () => {
    OQ().enqueueOfflineItem({ endpoint, body, label, idempotency_key: body.idempotency_key });
    S.idem = null;
    refreshQueueBanner();
    toast('已加入离线队列，恢复网络后自动同步');
    render();
    return null;
  };
  if (OQ() && !navigator.onLine) return queue();
  try {
    return await api(endpoint, { method: 'POST', body });
  } catch (e) {
    if (OQ() && e.status === 0) return queue();
    throw e;
  }
}

function curCode() { return (S.me && S.me.user && S.me.user.default_currency) || 'CAD'; }
function money(cents, cur) {
  const c = cur || curCode();
  const v = (Number(cents) || 0) / 100;
  try { return new Intl.NumberFormat('zh-CN', { style: 'currency', currency: c }).format(v); }
  catch { return `${v.toFixed(2)} ${c}`; }
}
function cents2input(c) { return c === null || c === undefined ? '' : (c / 100).toFixed(2); }

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}
async function guard(fn) {
  try { return await fn(); }
  catch (e) { if (e.status !== 401) toast(e.message || '出错了'); return undefined; }
}

function showLogin(data) {
  if ($('#login')) return;
  const url = (data && data.login_url) || '/api/auth/login';
  document.body.append(h('div', { id: 'login' },
    h('h2', { text: '记个账' }),
    h('p', { class: 'muted', text: '请登录以继续' }),
    data && data.login_url
      ? h('a', { class: 'btn', href: url, text: '使用 Microsoft 账号登录' })
      : h('div', {},
        h('p', { class: 'muted', text: '登录状态已失效。请重新通过 Cloudflare Access 登录。' }),
        h('button', { class: 'btn', text: '重新连接', onclick: () => { sessionStorage.removeItem('jotledger.reauth'); location.assign(`${location.origin}${location.pathname}${location.hash}`); } }))));
}

function reauthenticate(data = null) {
  if (data && data.auth_mode === 'entra' && data.login_url) return startEntraLogin(data.login_url);
  const key = 'jotledger.reauth';
  const prior = Number(sessionStorage.getItem(key) || 0);
  if (Date.now() - prior < 30000) { showLogin(data); return; }
  sessionStorage.setItem(key, String(Date.now()));
  location.assign(`${location.origin}${location.pathname}${location.hash}`);
}

function startEntraLogin(loginUrl) {
  const target = new URL(loginUrl, location.origin);
  if (target.origin !== location.origin) return showLogin(null);
  target.searchParams.set('return_to', `${location.pathname}${location.hash}`);
  location.replace(target.toString());
}

// ---------- drawer ----------
function openDrawer(title, content) {
  closeDrawer();
  const root = $('#drawer-root');
  root.append(
    h('div', { class: 'scrim', onclick: closeDrawer }),
    h('section', { class: 'drawer', role: 'dialog', 'aria-label': title },
      h('header', {}, h('h3', { text: title }), h('button', { text: '关闭', onclick: closeDrawer })),
      content));
}
function closeDrawer() { clear($('#drawer-root')); }

// ---------- form helpers ----------
function field(label, input) { return h('label', { class: 'field' }, h('span', { text: label }), input); }
function sel(options, value, props) {
  const s = h('select', props || {});
  for (const [v, t] of options) s.append(h('option', { value: v, text: t, selected: String(v) === String(value ?? '') }));
  return s;
}
function accountOptions(withBlank = true) {
  return [...(withBlank ? [['', '自动匹配/默认']] : []),
    ...S.accounts.map((a) => [a.id, a.name + (a.last4 ? ` ·${a.last4}` : '')])];
}
function categoryOptions(kind, withBlank = true) {
  return [...(withBlank ? [['', '自动识别']] : []),
    ...S.categories.filter((c) => !kind || c.kind === kind).map((c) => [c.id, categoryLabel(c)])];
}
function categoryLabel(c) {
  const parent = S.categories.find((x) => x.id === c.parent_id);
  return [c.group_name || parent?.group_name, parent?.name, c.icon, c.name].filter(Boolean).join(' / ');
}
function toLocalInput(iso) { return iso ? iso.slice(0, 16) : ''; }
function fromLocalInput(v) { return v ? `${v}:00` : ''; }

function itemsEditor(initial) {
  const wrap = h('div', {});
  const rows = h('div', {});
  const add = (it = {}) => {
    const row = h('div', { class: 'itemrow' },
      h('input', { placeholder: '品名', value: it.name || '', 'data-k': 'name', maxlength: 100 }),
      h('input', { placeholder: '数量', inputmode: 'decimal', value: it.quantity ?? 1, 'data-k': 'quantity' }),
      h('input', { placeholder: '小计', inputmode: 'decimal', value: it.total_cents !== undefined ? cents2input(it.total_cents) : '', 'data-k': 'total' }),
      h('button', { type: 'button', text: '✕', 'aria-label': '删除', onclick: () => row.remove() }));
    rows.append(row);
  };
  (initial || []).forEach(add);
  wrap.append(rows, h('button', { class: 'btn secondary small', type: 'button', text: '＋ 添加明细', onclick: () => add() }));
  return {
    el: wrap,
    get() {
      return [...rows.children].map((r) => {
        const g = (k) => r.querySelector(`[data-k="${k}"]`).value.trim();
        return { name: g('name'), quantity: g('quantity') || 1, total: g('total') };
      }).filter((i) => i.name && i.total !== '');
    },
  };
}

// ---------- navigation ----------
const TITLES = { overview: '总览', add: '记一笔', bills: '账单', accounts: '账户', settings: '设置' };
function go(tab) {
  S.tab = tab;
  if (location.hash !== `#/${tab}`) history.replaceState(null, '', `#/${tab}`);
  document.querySelectorAll('#tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $('#title').textContent = TITLES[tab];
  clear($('#topbar-actions'));
  render();
}
async function render() {
  const view = $('#view');
  const fn = { overview: viewOverview, add: viewAdd, bills: viewBills, accounts: viewAccounts, settings: viewSettings }[S.tab];
  clear(view);
  await guard(() => fn(view));
}
async function loadRefs() {
  const [a, c, groups, rewards] = await Promise.all([api('/api/accounts'), api('/api/categories'), api('/api/category-groups'), api('/api/reward-accounts')]);
  S.accounts = a.accounts;
  S.categories = c.categories;
  S.categoryGroups = groups.groups;
  S.rewardAccounts = rewards.reward_accounts;
}

// ---------- 总览 ----------
async function viewOverview(view) {
  const [sum, recent] = await Promise.all([
    api(`/api/summary?month=${S.month}`),
    api(`/api/transactions?month=${S.month}&limit=8`),
  ]);
  const cur = sum.currency;
  view.append(
    h('div', { class: 'monthbar' },
      h('button', { text: '‹', 'aria-label': '上月', onclick: () => { S.month = shiftMonth(S.month, -1); render(); } }),
      h('span', { text: S.month.replace('-', ' 年 ') + ' 月' }),
      h('button', { text: '›', 'aria-label': '下月', onclick: () => { S.month = shiftMonth(S.month, 1); render(); } })),
    h('div', { class: 'stats' },
      stat('本月支出', money(sum.expense_cents, cur), 'expense'),
      stat('本月收入', money(sum.income_cents, cur), 'income'),
      stat('税费 (GST/税)', money(sum.tax_cents, cur)),
      stat('小费', money(sum.tip_cents, cur))));

  // category share
  const catCard = h('div', { class: 'card' }, h('h2', { text: '支出分类占比' }));
  if (!sum.by_category.length) catCard.append(h('p', { class: 'muted', text: '本月还没有支出记录' }));
  for (const c of sum.by_category) {
    const fill = h('i', {});
    fill.style.width = `${Math.max(2, c.percent)}%`;
    if (c.color) fill.style.background = c.color;
    catCard.append(h('div', { class: 'catrow' },
      h('div', { class: 'row between' },
        h('span', { text: `${c.icon || '📦'} ${c.name}` }),
        h('span', { class: 'small muted', text: `${money(c.total_cents, cur)} · ${c.percent}%` })),
      h('div', { class: 'bar' }, fill)));
  }
  if ((sum.by_category_group || []).length) {
    const gCard = h('div', { class: 'card' }, h('h2', { text: '分类组支出' }));
    for (const g of sum.by_category_group) {
      const fill = h('i', {});
      fill.style.width = `${Math.max(2, g.percent)}%`;
      const budget = g.group_budget_cents;
      let over = false;
      const row = h('div', { class: 'catrow' },
        h('div', { class: 'row between' },
          h('span', { text: g.name }),
          h('span', { class: 'small muted', text: `${money(g.total_cents, cur)} · ${g.percent}%${budget ? ` / 预算 ${money(budget, cur)}` : ''}` })),
        h('div', { class: 'bar' }, fill));
      if (budget) {
        over = g.total_cents > budget;
        const bfill = h('i', {});
        bfill.style.width = `${Math.min(100, Math.round((g.total_cents / budget) * 100))}%`;
        if (over) bfill.style.background = 'var(--warn)';
        row.append(h('div', { class: 'bar' }, bfill));
      }
      gCard.append(row);
    }
    view.append(gCard);
  }
  view.append(catCard);

  // budgets
  if (sum.budgets.length) {
    const b = h('div', { class: 'card' }, h('h2', { text: '本月预算' }));
    for (const x of sum.budgets) {
      const category = S.categories.find((c) => c.id === x.category_id);
      const name = x.category_id ? (category ? categoryLabel(category) : '分类') : '总预算';
      const pct = Math.min(100, Math.round((x.spent_cents / x.limit_cents) * 100));
      const fill = h('i', {});
      fill.style.width = `${pct}%`;
      fill.style.background = pct >= 100 ? 'var(--expense)' : pct >= 80 ? 'var(--warn)' : 'var(--income)';
      b.append(h('div', { class: 'catrow' },
        h('div', { class: 'row between' }, h('span', { text: name }),
          h('span', { class: 'small muted', text: `${money(x.spent_cents, cur)} / ${money(x.limit_cents, cur)}` })),
        h('div', { class: 'bar' }, fill)));
    }
    view.append(b);
  }

  // daily trend
  if (sum.daily.length) {
    const max = Math.max(...sum.daily.map((d) => d.expense_cents), 1);
    const trend = h('div', { class: 'trend' });
    for (const d of sum.daily) {
      const bar = h('i', { title: `${d.date} ${money(d.expense_cents, cur)}` });
      bar.style.height = `${Math.max(4, (d.expense_cents / max) * 100)}%`;
      trend.append(bar);
    }
    view.append(h('div', { class: 'card' }, h('h2', { text: '每日支出' }), trend));
  }

  view.append(h('div', { class: 'daylabel' }, h('span', { text: '最近记录' }),
    h('a', { href: '#/bills', class: 'small', text: '全部账单 ›', onclick: (e) => { e.preventDefault(); go('bills'); } })));
  view.append(txList(recent.transactions));
}
function stat(label, value, cls) {
  return h('div', { class: 'stat' }, h('div', { class: 'label', text: label }), h('div', { class: `value ${cls || ''}`, text: value }));
}
function txList(list) {
  const box = h('div', { class: 'list' });
  if (!list.length) box.append(h('div', { class: 'item' }, h('span', { class: 'muted', text: '暂无记录' })));
  for (const t of list) box.append(txRow(t));
  return box;
}
function fmtUtc(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
}
function reimbBadge(t) {
  if (!t.reimbursable) return null;
  if (t.reimbursement_status === 'pending') return h('span', { class: 'badge reimb-pending', text: '待报销' });
  if (t.reimbursement_status === 'submitted') return h('span', { class: 'badge reimb-pending', text: '报销中' });
  if (t.reimbursement_status === 'reimbursed') {
    return t.reimbursement_confirmation_source === 'manual'
      ? h('span', { class: 'badge reimb-manual', text: '已报销 · 手动确认' })
      : h('span', { class: 'badge reimb-auto', text: '已报销 · 自动回调' });
  }
  return null;
}
async function confirmReimbursement(t, after) {
  await guard(async () => {
    await api('/api/reimbursements/confirm', { method: 'POST', body: { confirmation_source: 'manual', transaction_ids: [t.id] } });
    toast('已记录手动确认');
    after();
  });
}
async function submitReimbursement(ids, after) {
  await guard(async () => {
    const r = await api('/api/reimbursements/submit', { method: 'POST', body: { transaction_ids: ids } });
    toast(`已标记 ${r.updated} 笔为报销中`);
    after();
  });
}
async function confirmReimbursementBatch(ids, after) {
  if (!ids.length) return;
  if (!confirm(`确认这 ${ids.length} 笔已报销？`)) return;
  await guard(async () => {
    for (let i = 0; i < ids.length; i += 50) {
      await api('/api/reimbursements/confirm', { method: 'POST', body: { confirmation_source: 'manual', transaction_ids: ids.slice(i, i + 50) } });
    }
    toast(`已手动确认 ${ids.length} 笔`);
    after();
  });
}
function reimbBlock(t) {
  if (!t.reimbursable) return null;
  const meta = [];
  if (t.reimbursement_status === 'reimbursed') {
    if (t.reimbursement_confirmed_at) meta.push(`确认于 ${fmtUtc(t.reimbursement_confirmed_at)}`);
    if (t.reimbursement_confirmed_by) meta.push(`确认人 ${t.reimbursement_confirmed_by}`);
  }
  if (t.reimbursement_run_id) meta.push(`run_id ${t.reimbursement_run_id}`);
  if (t.reimbursement_source) meta.push(`来源 ${t.reimbursement_source}`);
  if (t.reimbursement_external_ref) meta.push(`ref ${t.reimbursement_external_ref}`);
  const reopen = () => { closeDrawer(); render(); };
  return h('div', { class: 'card reimb-block' },
    h('div', {}, reimbBadge(t)),
    meta.length ? h('div', { class: 'small muted', text: meta.join(' · ') }) : null,
    t.reimbursement_note ? h('div', { class: 'small muted', text: `备注：${t.reimbursement_note}` }) : null,
    t.reimbursement_status === 'pending'
      ? h('button', { class: 'btn secondary', text: '标记为报销中', onclick: () => submitReimbursement([t.id], reopen) }) : null,
    t.reimbursement_status === 'pending' || t.reimbursement_status === 'submitted'
      ? h('button', { class: 'btn secondary', text: '手动确认已报销', onclick: () => confirmReimbursement(t, reopen) }) : null,
    t.reimbursement_status === 'reimbursed' && t.reimbursement_confirmation_source === 'auto_callback'
      ? h('button', { class: 'btn secondary small', text: '手动复核', onclick: () => confirmReimbursement(t, reopen) }) : null);
}
function txRow(t) {
  const sign = t.kind === 'income' || t.kind === 'reward_credit' ? '+' : t.kind === 'transfer' ? '↔' : '-';
  return h('div', { class: 'item', onclick: () => openTxDrawer(t.id) },
    h('div', { class: 'ico', text: t.kind === 'transfer' ? '🔁' : t.kind === 'reward_credit' ? '🎁' : t.category_icon || (t.kind === 'income' ? '💰' : '🧾') }),
    h('div', { class: 'grow' },
      h('div', { class: 'ellipsis' }, t.merchant,
        t.status === 'pending' ? h('span', { class: 'badge', text: '待确认' }) : null,
        reimbBadge(t),
        t.receipt_count ? h('span', { class: 'badge gray', text: '📎' }) : null),
      h('div', { class: 'small muted ellipsis', text: [t.occurred_at.slice(5, 16).replace('T', ' '), t.kind === 'transfer' ? `${t.account_name || '账户'} → ${t.to_account_name || '账户'}` : t.category_name, t.kind === 'transfer' && t.to_amount_cents ? `${money(t.to_amount_cents, t.to_currency)}` : null].filter(Boolean).join(' · ') })),
    h('div', { class: `amt ${t.kind === 'income' || t.kind === 'reward_credit' ? 'income' : t.kind === 'transfer' ? '' : 'expense'}`, text: `${sign}${money(t.amount_cents, t.currency)}` }));
}

// ---------- 记一笔 ----------
const MODES = [['text', '智能文本'], ['image', '拍图/小票'], ['voice', '语音'], ['manual', '手动明细']];

function extrasBlock(open) {
  const f = {};
  const mk = (name, el) => { f[name] = el; return el; };
  const taxDefault = 'GST 5%';
  const el = h('details', { class: 'more', open },
    h('summary', { text: '更多选项：税前 / 税费 / 小费 / 账户 / 分类 / 标签 / 外部照片引用' }),
    h('div', { class: 'grid2' },
      field('税前小计', mk('subtotal', h('input', { inputmode: 'decimal', placeholder: '0.00' }))),
      field('税费', mk('tax', h('input', { inputmode: 'decimal', placeholder: '0.00' })))),
    h('div', { class: 'grid2' },
      field('税种', mk('tax_label', h('input', { placeholder: taxDefault, maxlength: 40 }))),
      field('小费', mk('tip', h('input', { inputmode: 'decimal', placeholder: '0.00' })))),
    h('div', { class: 'grid2' },
      field('折扣', mk('discount', h('input', { inputmode: 'decimal', placeholder: '0.00' }))),
      field('币种', mk('currency', h('input', { placeholder: curCode(), maxlength: 3, autocapitalize: 'characters' })))),
    field('汇率（非默认币种时填写）', mk('exchange_rate', h('input', { inputmode: 'decimal', placeholder: '1.0' }))),
    h('div', { class: 'grid2' },
      field('账户', mk('account_id', sel(accountOptions(), ''))),
      field('分类', mk('category_id', sel(categoryOptions(null), '')))),
    field('日期时间（留空=现在）', mk('occurred_at', h('input', { type: 'datetime-local' }))),
    field('标签（空格或逗号分隔）', mk('tags', h('input', { placeholder: '出差 报销' }))),
    h('div', { class: 'grid2' },
      field('照片引用类型', mk('receipt_ref_type', sel([['', '无'], ['ios_photo_id', 'iOS 照片 ID'], ['external_url', '外部链接'], ['webdav', 'WebDAV'], ['nas_sftp', 'NAS / sFTP']], ''))),
      field('照片引用内容', mk('receipt_ref_value', h('input', { placeholder: 'URL / 路径 / 照片 ID' })))));
  return {
    el,
    values() {
      const o = {};
      for (const [k, input] of Object.entries(f)) {
        const v = input.value.trim();
        if (!v) continue;
        o[k] = k === 'occurred_at' ? fromLocalInput(v) : k === 'currency' ? v.toUpperCase() : v;
      }
      return o;
    },
  };
}

async function viewAdd(view) {
  await loadRefs();
  S.idem = S.idem || crypto.randomUUID();
  const seg = h('div', { class: 'seg' });
  for (const [k, label] of MODES) {
    seg.append(h('button', { class: S.addMode === k ? 'active' : '', text: label, onclick: () => { S.addMode = k; render(); } }));
  }
  const body = h('div', {});
  view.append(seg, body);
  ({ text: modeText, image: modeImage, voice: modeVoice, manual: modeManual })[S.addMode](body);
}

function resultCard(container, res) {
  clear(container);
  const t = res.transaction;
  container.append(h('div', { class: 'card' },
    res.duplicate ? h('div', { class: 'notice', text: '检测到重复提交，已返回已有记录。' }) : h('div', { class: 'notice ok', text: '✅ 已记录' }),
    res.ai_notice ? h('div', { class: 'notice', text: res.ai_notice.message }) : null,
    ...(res.notices || []).map((n) => h('div', { class: 'notice', text: n })),
    h('div', { class: 'row between' }, h('strong', { text: t.merchant }),
      h('strong', { class: t.kind === 'income' ? 'income' : 'expense', text: money(t.amount_cents, t.currency) })),
    h('div', { class: 'small muted', text: [t.occurred_at.replace('T', ' ').slice(0, 16), t.category_name, t.account_name].filter(Boolean).join(' · ') }),
    h('div', { class: 'btnrow' },
      res.category_suggestion ? h('button', { class: 'btn secondary', text: `＋ 添加分类“${res.category_suggestion}”`, onclick: () => guard(async () => {
        const existing = S.categories.find((c) => c.kind === t.kind && c.name.toLowerCase() === res.category_suggestion.toLowerCase());
        const group = S.categoryGroups.find((g) => g.kind === t.kind);
        const category = existing || (await api('/api/categories', { method: 'POST', body: { name: res.category_suggestion, kind: t.kind, group_id: group?.id || null } })).category;
        await api(`/api/transactions/${t.id}`, { method: 'PATCH', body: { category_id: category.id } });
        toast('分类已添加并应用'); await loadRefs(); render();
      }) }) : null,
      h('button', { class: 'btn secondary', text: '编辑', onclick: () => openTxDrawer(t.id) }),
      h('button', { class: 'btn', text: '再记一笔', onclick: () => render() }))));
}

function submitButton(label, onrun, resultBox) {
  const btn = h('button', { class: 'btn block', type: 'button', text: label });
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = '处理中…';
    try {
      const res = await onrun();
      if (res?.account_match_candidates?.length && res.transaction) {
        const choices = res.account_match_candidates.map((a, i) => `${i + 1}. ${a.name}`).join('\n');
        const selected = Number(prompt(`小票中的卡号匹配到多个账户，请选择：\n${choices}\n输入序号，0 表示暂不关联。`));
        const chosen = res.account_match_candidates[selected - 1];
        if (chosen) {
          res.transaction = (await api(`/api/transactions/${res.transaction.id}`, { method: 'PATCH', body: { account_id: chosen.id } })).transaction;
          res.notices = (res.notices || []).filter((n) => !n.startsWith('卡号匹配到多个账户'));
        }
      }
      if (res?.tip_prompt && res.transaction) {
        const entered = prompt('这个消费类别通常会有小费。小票没有明确显示小费时，请填写小费金额；留空可跳过。', '');
        if (entered !== null && entered.trim() !== '') {
          const tip = Number(entered.replace(/[$,\s]/g, ''));
          if (!Number.isFinite(tip) || tip < 0) throw new Error('小费金额无效');
          const tipCents = Math.round(tip * 100);
          const addTipToTotal = tipCents > 0 && confirm(
            `当前账单总额为 ${money(res.transaction.amount_cents, res.transaction.currency)}。\n\nPOS 小票金额还没包含这笔小费时，选择“确定”把小费加到账面总额。\n总额已经包含小费时，选择“取消”只保存小费拆分，避免重复计入。`
          );
          const body = { tip: (tipCents / 100).toFixed(2) };
          if (addTipToTotal) body.amount = ((res.transaction.amount_cents + tipCents) / 100).toFixed(2);
          res.transaction = (await api(`/api/transactions/${res.transaction.id}`, { method: 'PATCH', body })).transaction;
        }
      }
      if (res) { S.idem = null; resultCard(resultBox, res); }
    } catch (e) {
      if (e.status === 422 && e.data && e.data.draft) toast('未能识别金额，请在“手动明细”中补全');
      else if (e.status !== 401) toast(e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  });
  return btn;
}

function modeText(body) {
  const ta = h('textarea', { placeholder: '例如：昨天在 Costco 买菜 86.4 刀，含 GST 3.2，Visa 尾号 1234\n或：Starbucks 5.75 小费 1', maxlength: 4000 });
  const extras = extrasBlock(false);
  const out = h('div', {});
  body.append(h('div', { class: 'card' }, ta, extras.el,
    submitButton('智能识别并记账', async () => {
      if (!ta.value.trim()) throw new Error('请输入内容');
      return postOrQueue('/api/ingest', { text: ta.value.trim(), source: 'pwa_text', idempotency_key: S.idem, ...extras.values() }, ta.value.trim().slice(0, 30));
    }, out)), out);
}

function modeImage(body) {
  const camera = h('input', { type: 'file', accept: 'image/*', capture: 'environment', class: 'hidden' });
  const lib = h('input', { type: 'file', accept: 'image/*,application/pdf,.heic,.pdf', class: 'hidden' });
  const prev = h('div', {});
  let file = null;
  const pick = (e) => {
    file = e.target.files[0] || null;
    clear(prev);
    if (!file) return;
    if (file.type.startsWith('image/') && file.type !== 'image/heic' && file.type !== 'image/heif') {
      prev.append(h('img', { class: 'preview', src: URL.createObjectURL(file), alt: '小票预览' }));
    }
    prev.append(h('p', { class: 'small muted', text: `${file.name || '已选择'} · ${(file.size / 1024).toFixed(0)} KB` }));
  };
  camera.addEventListener('change', pick);
  lib.addEventListener('change', pick);
  const extras = extrasBlock(false);
  const out = h('div', {});
  body.append(h('div', { class: 'card' },
    h('div', { class: 'btnrow' },
      h('button', { class: 'btn secondary', type: 'button', text: '📷 拍照', onclick: () => camera.click() }),
      h('button', { class: 'btn secondary', type: 'button', text: '🖼️ 相册 / PDF', onclick: () => lib.click() })),
    camera, lib, prev, extras.el,
    submitButton('识别小票并记账', async () => {
      if (!file) throw new Error('请先选择小票图片或 PDF');
      const form = new FormData();
      form.append('image', file, file.name || 'receipt');
      form.append('source', 'pwa_receipt');
      form.append('idempotency_key', S.idem);
      for (const [k, v] of Object.entries(extras.values())) form.append(k, v);
      return api('/api/ingest', { method: 'POST', form });
    }, out)), out);
}

function modeVoice(body) {
  const timer = h('div', { class: 'rec-timer', text: '00:00' });
  const player = h('audio', { controls: true, class: 'hidden' });
  const recBtn = h('button', { class: 'btn block', type: 'button', text: '🎙️ 开始录音' });
  let mr = null, chunks = [], blob = null, mime = '', t0 = 0, tick = null, stream = null;
  const stop = () => { if (mr && mr.state !== 'inactive') mr.stop(); };
  recBtn.addEventListener('click', async () => {
    if (mr && mr.state === 'recording') { stop(); return; }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch { toast('无法访问麦克风，请在系统设置中允许'); return; }
    mime = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'].find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
    chunks = [];
    mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    mr.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    mr.onstop = () => {
      clearInterval(tick);
      stream.getTracks().forEach((t) => t.stop());
      blob = new Blob(chunks, { type: mr.mimeType || mime || 'audio/mp4' });
      player.src = URL.createObjectURL(blob);
      player.classList.remove('hidden');
      recBtn.textContent = '🎙️ 重新录音';
    };
    mr.start();
    t0 = Date.now();
    recBtn.textContent = '⏹ 停止录音';
    tick = setInterval(() => {
      const s = Math.floor((Date.now() - t0) / 1000);
      timer.textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
      if (s >= 90) stop();
    }, 250);
  });
  const extras = extrasBlock(false);
  const out = h('div', {});
  body.append(h('div', { class: 'card' },
    h('p', { class: 'small muted', text: '说一句话即可，如：“今天中午在麦当劳花了十二块五，Apple Pay”。' }),
    timer, recBtn, player, extras.el,
    submitButton('识别语音并记账', async () => {
      if (!blob) throw new Error('请先录音');
      const ext = blob.type.includes('webm') ? 'webm' : 'm4a';
      const form = new FormData();
      form.append('audio', blob, `voice.${ext}`);
      form.append('source', 'pwa_voice');
      form.append('idempotency_key', S.idem);
      for (const [k, v] of Object.entries(extras.values())) form.append(k, v);
      return api('/api/ingest', { method: 'POST', form });
    }, out)), out);
}

function modeManual(body) {
  const kind = sel([['expense', '支出'], ['income', '收入']], 'expense');
  const merchant = h('input', { placeholder: '商户 / 事项', maxlength: 120 });
  const amount = h('input', { inputmode: 'decimal', placeholder: '0.00' });
  const desc = h('input', { placeholder: '备注', maxlength: 200 });
  const extras = extrasBlock(true);
  const items = itemsEditor([]);
  const out = h('div', {});
  body.append(h('div', { class: 'card' },
    h('div', { class: 'grid2' }, field('类型', kind), field('金额', amount)),
    field('商户', merchant), field('备注', desc), extras.el,
    h('details', { class: 'more' }, h('summary', { text: '商品明细' }), items.el),
    submitButton('保存', async () => {
      const v = extras.values();
      if (!merchant.value.trim()) throw new Error('请填写商户');
      if (!amount.value.trim() && !v.subtotal) throw new Error('请填写金额');
      const payload = {
        kind: kind.value, merchant: merchant.value.trim(), description: desc.value.trim(),
        source: 'manual', idempotency_key: S.idem, line_items: items.get(), ...v,
      };
      if (amount.value.trim()) payload.amount = amount.value.trim();
      if (v.receipt_ref_type || v.receipt_ref_value) {
        // Receipt refs are only handled by /api/ingest; use it for the manual mode too.
        return postOrQueue('/api/ingest', payload, payload.merchant);
      }
      const r = await postOrQueue('/api/transactions', payload, payload.merchant);
      return r;
    }, out)), out);
}

// ---------- 账单 ----------
async function viewBills(view) {
  await loadRefs();
  const list = h('div', {});
  const more = h('button', { class: 'btn secondary block hidden', text: '加载更多' });
  let offset = 0;
  const PAGE = 50;
  let lastDay = null;
  const loaded = [];
  const batchBtn = h('button', { class: 'btn secondary block hidden', text: '批量手动确认已报销' });
  const refreshBatch = () => {
    const ids = loaded.filter((t) => t.reimbursable && (t.reimbursement_status === 'pending' || t.reimbursement_status === 'submitted')).map((t) => t.id);
    const show = (S.reimbStatus === 'pending' || S.reimbStatus === 'submitted' || !!S.reimbRun) && ids.length > 0;
    batchBtn.classList.toggle('hidden', !show);
    batchBtn.textContent = `批量手动确认已报销（${ids.length} 笔）`;
    batchBtn.onclick = () => confirmReimbursementBatch(ids, () => reload());
  };

  const search = h('input', { type: 'search', placeholder: '搜索商户 / 备注 / 标签', value: S.q });
  let debounce;
  search.addEventListener('input', () => { clearTimeout(debounce); debounce = setTimeout(() => { S.q = search.value.trim(); reload(); }, 300); });
  const month = h('input', { type: 'month', value: S.billsMonth });
  month.addEventListener('change', () => { S.billsMonth = month.value || monthOf(new Date()); reload(); });
  const reimbSel = sel([['', '全部'], ['pending', '待报销'], ['submitted', '报销中'], ['reimbursed', '已报销']], S.reimbStatus || '');
  reimbSel.addEventListener('change', () => { S.reimbStatus = reimbSel.value; reload(); });
  const runInput = h('input', { type: 'search', placeholder: 'run_id', value: S.reimbRun || '' });
  let runDebounce;
  runInput.addEventListener('input', () => { clearTimeout(runDebounce); runDebounce = setTimeout(() => { S.reimbRun = runInput.value.trim(); reload(); }, 300); });
  const csv = h('a', { class: 'btn secondary small', href: `/api/export/csv?month=${S.billsMonth}`, download: '', text: '导出 CSV' });

  async function loadPage() {
    const qs = new URLSearchParams({ month: S.billsMonth, limit: PAGE, offset });
    if (S.q) qs.set('q', S.q);
    if (S.reimbStatus) qs.set('reimbursement_status', S.reimbStatus);
    if (S.reimbRun) qs.set('reimbursement_run_id', S.reimbRun);
    const r = await api(`/api/transactions?${qs}`);
    let box = list.lastElementChild && list.lastElementChild.classList.contains('list') ? list.lastElementChild : null;
    loaded.push(...r.transactions);
    for (const t of r.transactions) {
      const day = t.occurred_at.slice(0, 10);
      if (day !== lastDay) {
        lastDay = day;
        list.append(h('div', { class: 'daylabel' }, h('span', { text: day })));
        box = h('div', { class: 'list' });
        list.append(box);
      }
      box.append(txRow(t));
    }
    offset += r.transactions.length;
    refreshBatch();
    more.classList.toggle('hidden', offset >= r.total);
    if (r.total === 0) list.append(h('div', { class: 'card muted', text: '没有符合条件的记录' }));
  }
  async function reload() {
    clear(list); offset = 0; lastDay = null; loaded.length = 0;
    csv.setAttribute('href', `/api/export/csv?month=${S.billsMonth}`);
    await guard(loadPage);
  }
  more.addEventListener('click', () => guard(loadPage));
  view.append(h('div', { class: 'card' },
    h('div', { class: 'grid2' }, field('月份', month), field('搜索', search)),
    h('div', { class: 'grid2' }, field('报销状态', reimbSel), field('报销批次 run_id', runInput)),
    h('div', { class: 'row between' }, h('span', { class: 'small muted', text: '点击条目可编辑 / 删除' }), csv)),
  batchBtn, list, more);
  await loadPage();
}

async function openTxDrawer(id) {
  await guard(async () => {
    if (!S.accounts.length) await loadRefs();
    const { transaction: t } = await api(`/api/transactions/${id}`);
    const F = {};
    const mk = (n, el) => { F[n] = el; return el; };
    const items = itemsEditor(t.items);
    const kind = mk('kind', sel([['expense', '支出'], ['income', '收入'], ['transfer', '转账 / 换汇'], ['reward_credit', '返现账单抵扣']], t.kind));
    const transferFields = h('div', { class: 'grid3' },
      field('转入账户', mk('to_account_id', sel(accountOptions(false), t.to_account_id))),
      field('转入金额', mk('to_amount', h('input', { inputmode: 'decimal', value: cents2input(t.to_amount_cents) }))),
      field('转入币种', mk('to_currency', h('input', { value: t.to_currency || t.currency, maxlength: 3, autocapitalize: 'characters' }))));
    const syncTransfer = () => { transferFields.classList.toggle('hidden', kind.value !== 'transfer'); };
    kind.addEventListener('change', syncTransfer);
    syncTransfer();
    const wrap = h('div', {},
      h('div', { class: 'grid2' },
        field('类型', kind),
        field('状态', mk('status', sel([['confirmed', '已确认'], ['pending', '待确认']], t.status)))),
      field('商户', mk('merchant', h('input', { value: t.merchant, maxlength: 120 }))),
      h('div', { class: 'grid3' },
        field('金额', mk('amount', h('input', { inputmode: 'decimal', value: cents2input(t.amount_cents) }))),
        field('币种', mk('currency', h('input', { value: t.currency, maxlength: 3, autocapitalize: 'characters' }))),
        field('汇率', mk('exchange_rate', h('input', { inputmode: 'decimal', value: t.exchange_rate })))),
      h('div', { class: 'grid2' },
        field('税前小计', mk('subtotal', h('input', { inputmode: 'decimal', value: cents2input(t.subtotal_cents) }))),
        field('税费', mk('tax', h('input', { inputmode: 'decimal', value: cents2input(t.tax_cents) })))),
      h('div', { class: 'grid3' },
        field('税种', mk('tax_label', h('input', { value: t.tax_label || '' }))),
        field('小费', mk('tip', h('input', { inputmode: 'decimal', value: cents2input(t.tip_cents) }))),
        field('折扣', mk('discount', h('input', { inputmode: 'decimal', value: cents2input(t.discount_cents) })))),
      h('div', { class: 'grid2' },
        field('账户', mk('account_id', sel(accountOptions(), t.account_id))),
        field('分类', mk('category_id', sel(categoryOptions(t.kind), t.category_id)))),
      transferFields,
      field('日期时间', mk('occurred_at', h('input', { type: 'datetime-local', value: toLocalInput(t.occurred_at) }))),
      field('支付方式', mk('payment_method', h('input', { value: t.payment_method || '' }))),
      field('标签', mk('tags', h('input', { value: (t.tags || []).join(' ') }))),
      field('备注', mk('description', h('input', { value: t.description || '', maxlength: 500 }))),
      h('details', { class: 'more', open: t.items.length > 0 }, h('summary', { text: '商品明细' }), items.el),
      receiptsBlock(t),
      reimbBlock(t),
      t.raw_input ? h('p', { class: 'small muted', text: `原始输入：${t.raw_input}` }) : null,
      h('p', { class: 'small muted', text: `来源：${t.source}${t.ai_confidence != null ? ` · AI 置信度 ${Math.round(t.ai_confidence * 100)}%` : ''}` }),
      h('div', { class: 'btnrow' },
        h('button', { class: 'btn danger', text: '删除', onclick: async () => {
          if (!confirm('确定删除这条记录？')) return;
          await guard(async () => { await api(`/api/transactions/${id}`, { method: 'DELETE' }); closeDrawer(); toast('已删除'); render(); });
        } }),
        h('button', { class: 'btn', text: '保存', onclick: () => guard(async () => {
          const g = (n) => F[n].value.trim();
          const body = {
            kind: g('kind'), status: g('status'), merchant: g('merchant'), currency: g('currency').toUpperCase(),
            tax_label: g('tax_label'), account_id: g('account_id') || null, category_id: g('category_id') || null,
            payment_method: g('payment_method'), description: g('description'), tags: g('tags'),
            occurred_at: fromLocalInput(g('occurred_at')), line_items: items.get(),
          };
          for (const n of ['amount', 'subtotal', 'tax', 'tip', 'discount']) body[n] = g(n) === '' ? null : g(n);
          if (g('exchange_rate')) body.exchange_rate = g('exchange_rate');
          if (g('kind') === 'transfer') {
            body.to_account_id = g('to_account_id');
            body.to_currency = g('to_currency').toUpperCase();
            if (g('to_amount')) body.to_amount = g('to_amount');
          }
          await api(`/api/transactions/${id}`, { method: 'PUT', body });
          closeDrawer(); toast('已保存'); render();
        }) })));
    openDrawer('编辑记录', wrap);
  });
}

function receiptsBlock(t) {
  if (!t.receipts || !t.receipts.length) return null;
  const box = h('div', { class: 'card' }, h('h2', { text: '小票 / 附件' }));
  for (const r of t.receipts) {
    const row = h('div', { class: 'row between' });
    if (r.storage_type === 'r2') {
      const isImg = (r.mime_type || '').startsWith('image/') && !/hei[cf]/.test(r.mime_type);
      row.append(isImg ? h('img', { class: 'preview', src: r.url, alt: '小票' }) : h('a', { href: r.url, target: '_blank', rel: 'noopener', text: `打开 ${r.mime_type || '文件'}` }));
    } else {
      const ok = r.storage_type === 'external_url' && /^https?:\/\//i.test(r.ref || '');
      row.append(h('span', { class: 'small ellipsis grow', text: `${r.storage_type}: ` }),
        ok ? h('a', { href: r.ref, target: '_blank', rel: 'noopener noreferrer', text: r.ref }) : h('code', { class: 'small', text: r.ref }));
    }
    row.append(h('button', { class: 'btn small danger', text: '移除', onclick: () => guard(async () => {
      if (!confirm('移除该附件？')) return;
      await api(`/api/receipts/${r.id}`, { method: 'DELETE' }); closeDrawer(); openTxDrawer(t.id);
    }) }));
    box.append(row);
  }
  return box;
}

// ---------- 账户 ----------
const ACCOUNT_TYPES = [['cash', '现金'], ['checking', '储蓄/支票'], ['savings', '储蓄'], ['credit', '信用卡'], ['debit', '借记卡'], ['ewallet', '电子钱包'], ['investment', '投资'], ['other', '其他']];
const SCHEDULES = [['monthly', '每月'], ['weekly', '每周'], ['interval', '每 N 天'], ['yearly', '每年']];

async function viewAccounts(view) {
  await loadRefs();
  const rules = (await api('/api/recurring')).rules;
  const budgets = (await api('/api/budgets')).budgets;

  // accounts
  const accBox = h('div', { class: 'list' });
  for (const a of S.accounts) {
    const info = [a.institution, a.card_brand, a.last4 ? `尾号 ${a.last4}` : null, a.currency,
      a.type === 'credit' && a.payment_due_day ? `还款日 ${a.payment_due_day}` : a.type === 'credit' && a.billing_day ? `账单日 ${a.billing_day}` : null]
      .filter(Boolean).join(' · ');
    const subbalances = (a.balances || []).filter((b) => b.currency !== a.currency).map((b) => money(b.balance_cents, b.currency)).join(' · ');
    accBox.append(h('div', { class: 'item', onclick: () => openAccountDrawer(a) },
      h('div', { class: 'ico', text: a.type === 'credit' ? '💳' : a.type === 'cash' ? '💵' : '🏦' }),
      h('div', { class: 'grow' },
        h('div', { class: 'ellipsis' }, a.name, a.is_default ? h('span', { class: 'badge gray', text: '默认' }) : null),
        h('div', { class: 'small muted', text: info }),
        a.type === 'credit' ? h('div', { class: 'small muted', text: `已用 ${money(a.debt_cents, a.currency)} · 可用 ${a.available_credit_cents == null ? '—' : money(a.available_credit_cents, a.currency)}${a.utilization_pct == null ? '' : ` · 使用率 ${a.utilization_pct}%`}` })
          : a.low_balance_alert ? h('div', { class: 'small', style: 'color:var(--warn)', text: '余额低于提醒值' }) : null,
        subbalances ? h('div', { class: 'small muted', text: subbalances }) : null),
      h('div', { class: 'amt', text: money(a.balance_cents, a.currency) })));
  }
  view.append(h('div', { class: 'daylabel' }, h('span', { text: '银行卡 / 账户' }),
    h('div', { class: 'btnrow' },
      h('button', { class: 'btn secondary small', text: '转账 / 换汇', onclick: () => openTransferDrawer() }),
      h('button', { class: 'btn small', text: '＋ 添加', onclick: () => openAccountDrawer(null) }))), accBox);

  view.append(sectionHead('积分 / 返现账户', '管理奖励', openRewardsDrawer));

  // categories
  const chips = h('div', { class: 'chips' });
  for (const c of S.categories) chips.append(h('span', { class: 'chip', text: `${categoryLabel(c)}${c.tip_expected ? ' · 小费' : ''}${c.kind === 'income' ? ' (收入)' : ''}`, onclick: () => openCategoryDrawer(c) }));
  view.append(sectionHead('分类', '＋ 添加', () => openCategoryDrawer(null)), h('div', { class: 'card' }, chips),
    h('div', { class: 'btnrow' },
      h('button', { class: 'btn secondary small', text: '管理分类组', onclick: () => openGroupsDrawer() }),
      h('button', { class: 'btn secondary small', text: '标签管理', onclick: () => openTagsDrawer() })));

  // budgets
  const bBox = h('div', { class: 'list' });
  for (const b of budgets) {
    bBox.append(h('div', { class: 'item', onclick: () => openBudgetDrawer(b) },
      h('div', { class: 'grow', text: b.category_name || '总预算（所有支出）' }),
      h('div', { class: 'amt', text: `${money(b.limit_cents, b.currency)} / 月` })));
  }
  if (!budgets.length) bBox.append(h('div', { class: 'item' }, h('span', { class: 'muted', text: '尚未设置预算' })));
  view.append(sectionHead('月预算', '＋ 添加', () => openBudgetDrawer(null)), bBox);

  // recurring
  const rBox = h('div', { class: 'list' });
  for (const r of rules) {
    const sched = r.schedule_type === 'monthly' ? `每月 ${r.day_of_month} 日` : r.schedule_type === 'weekly' ? `每周${'日一二三四五六'[r.day_of_week]}` : r.schedule_type === 'interval' ? `每 ${r.interval_days} 天` : r.schedule_type === 'yearly' ? '每年' : r.schedule_type;
    rBox.append(h('div', { class: 'item', onclick: () => openRuleDrawer(r) },
      h('div', { class: 'ico', text: '🔁' }),
      h('div', { class: 'grow' },
        h('div', { class: 'ellipsis' }, r.name, r.enabled ? null : h('span', { class: 'badge gray', text: '已停用' }), r.auto_post ? null : h('span', { class: 'badge', text: '需确认' })),
        h('div', { class: 'small muted', text: `${sched} · 下次 ${r.next_run_date}` })),
      h('div', { class: `amt ${r.kind === 'income' ? 'income' : 'expense'}`, text: money(r.amount_cents, r.currency) })));
  }
  if (!rules.length) rBox.append(h('div', { class: 'item' }, h('span', { class: 'muted', text: '房租、话费、订阅等可设为自动记账' })));
  view.append(sectionHead('周期记账', '＋ 添加', () => openRuleDrawer(null)), rBox,
    h('button', { class: 'btn secondary block', text: '立即执行到期规则', onclick: () => guard(async () => {
      const r = await api('/api/recurring/run', { method: 'POST', body: {} });
      toast(`已生成 ${r.created} 笔`); render();
    }) }));
}
// ---------- 分类组 / 标签管理 ----------
async function openGroupsDrawer() {
  const body = h('div', {});
  openDrawer('管理分类组', body);
  const refresh = async () => {
    const r = await api('/api/category-groups');
    S.categoryGroups = r.groups;
    clear(body);
    const groups = r.groups;
    if (!groups.length) body.append(h('p', { class: 'muted', text: '还没有分类组' }));
    for (const kind of ['expense', 'income']) {
      const list = groups.filter((g) => g.kind === kind);
      if (!list.length) continue;
      body.append(h('div', { class: 'daylabel' }, h('span', { text: kind === 'expense' ? '支出分类组' : '收入分类组' })));
      list.forEach((g, i) => {
        const others = list.filter((x) => x.id !== g.id);
        const mergeSel = sel([['', '合并到…'], ...others.map((x) => [x.id, x.name])], '');
        const act = (fn) => () => guard(async () => { await fn(); await refresh(); render(); });
        const move = (d) => act(async () => {
          const ids = groups.map((x) => x.id);
          const a = ids.indexOf(g.id);
          const b = ids.indexOf(list[i + d].id);
          [ids[a], ids[b]] = [ids[b], ids[a]];
          await api('/api/category-groups/reorder', { method: 'POST', body: { ids } });
        });
        body.append(h('div', { class: 'card' },
          h('div', { class: 'row between' }, h('strong', { text: g.name }),
            h('span', { class: 'btnrow' },
              h('button', { class: 'btn secondary small', text: '↑', disabled: i === 0, 'aria-label': '上移', onclick: move(-1) }),
              h('button', { class: 'btn secondary small', text: '↓', disabled: i === list.length - 1, 'aria-label': '下移', onclick: move(1) }))),
          h('div', { class: 'btnrow' },
            h('button', { class: 'btn secondary small', text: '重命名', onclick: act(async () => {
              const name = prompt('分类组名称', g.name);
              if (name === null || !name.trim()) return;
              await api(`/api/category-groups/${g.id}`, { method: 'PUT', body: { name: name.trim() } });
            }) }),
            mergeSel,
            h('button', { class: 'btn secondary small', text: '合并', onclick: act(async () => {
              if (!mergeSel.value) { toast('请选择目标分类组'); return; }
              if (!confirm(`将「${g.name}」并入所选分类组？`)) return;
              await api(`/api/category-groups/${g.id}/merge`, { method: 'POST', body: { target_group_id: mergeSel.value } });
            }) }),
            h('button', { class: 'btn secondary small', text: '删除', onclick: act(async () => {
              if (!confirm(`删除「${g.name}」？其下分类将变为未分组。`)) return;
              await api(`/api/category-groups/${g.id}`, { method: 'DELETE' });
            }) }))));
      });
    }
  };
  await guard(refresh);
}

async function openTagsDrawer() {
  const body = h('div', {});
  openDrawer('标签管理', body);
  const refresh = async () => {
    const r = await api('/api/tags');
    clear(body);
    if (!r.tags.length) body.append(h('p', { class: 'muted', text: '还没有标签' }));
    for (const tg of r.tags) {
      const act = (fn) => () => guard(async () => { await fn(); await refresh(); });
      body.append(h('div', { class: 'card' },
        h('div', { class: 'row between' }, h('strong', { text: tg.name }), h('span', { class: 'small muted', text: `${tg.count} 笔` })),
        h('div', { class: 'btnrow' },
          h('button', { class: 'btn secondary small', text: '重命名 / 合并', onclick: act(async () => {
            const to = prompt('新标签名（已存在则合并）', tg.name);
            if (to === null || !to.trim() || to.trim() === tg.name) return;
            await api('/api/tags/rename', { method: 'POST', body: { from: tg.name, to: to.trim() } });
          }) }),
          h('button', { class: 'btn secondary small', text: '删除', onclick: act(async () => {
            if (!confirm(`从所有账单中移除标签「${tg.name}」？`)) return;
            await api('/api/tags', { method: 'DELETE', body: { name: tg.name } });
          }) }))));
    }
  };
  await guard(refresh);
}

function sectionHead(title, btnText, onclick) {
  return h('div', { class: 'daylabel' }, h('span', { text: title }), h('a', { href: '#', text: btnText, onclick: (e) => { e.preventDefault(); onclick(); } }));
}

function openTransferDrawer(preset = {}) {
  const eligibleSourceAccounts = preset.to_account_id ? S.accounts.filter((a) => a.id !== preset.to_account_id && a.type !== 'credit') : S.accounts;
  if ((!preset.to_account_id && S.accounts.length < 2) || (preset.to_account_id && !eligibleSourceAccounts.length)) { toast('请先添加可用的来源账户'); return; }
  const source = sel(eligibleSourceAccounts.map((a) => [a.id, a.name + (a.last4 ? ` ·${a.last4}` : '')]), preset.account_id || '');
  const target = sel(accountOptions(false), preset.to_account_id || '');
  const amount = h('input', { inputmode: 'decimal', placeholder: '0.00' });
  const toAmount = h('input', { inputmode: 'decimal', placeholder: '留空时自动按汇率计算' });
  const currency = h('input', { value: S.accounts.find((x) => x.id === preset.account_id)?.currency || curCode(), maxlength: 3, autocapitalize: 'characters' });
  const toCurrency = h('input', { value: S.accounts.find((x) => x.id === preset.to_account_id)?.currency || curCode(), maxlength: 3, autocapitalize: 'characters' });
  const merchant = h('input', { value: preset.merchant || '账户转账', maxlength: 120 });
  const w = h('div', {},
    field('转出账户', source), field('转入账户', target),
    h('div', { class: 'grid2' }, field('转出币种', currency), field('转出金额', amount)),
    h('div', { class: 'grid2' }, field('转入币种', toCurrency), field('转入金额（换汇时可留空）', toAmount)),
    field('说明', merchant),
    h('p', { class: 'small muted', text: '两边余额会在同一账务操作中同步调整。跨币种转账可输入实际到账金额，否则使用缓存汇率。' }),
    h('button', { class: 'btn block', text: '保存转账', onclick: () => guard(async () => {
      if (!source.value || !target.value) throw new Error('请选择转出和转入账户');
      if (source.value === target.value && currency.value.toUpperCase() === toCurrency.value.toUpperCase()) throw new Error('同账户转账需使用不同币种');
      if (!amount.value.trim()) throw new Error('请填写转出金额');
      const body = { kind: 'transfer', merchant: merchant.value.trim() || '账户转账', account_id: source.value,
        to_account_id: target.value, amount: amount.value.trim(), currency: currency.value.trim().toUpperCase(),
        to_currency: toCurrency.value.trim().toUpperCase(), source: 'manual', idempotency_key: crypto.randomUUID() };
      if (toAmount.value.trim()) body.to_amount = toAmount.value.trim();
      await api('/api/transactions', { method: 'POST', body });
      closeDrawer(); toast('转账已保存'); render();
    }) }));
  source.addEventListener('change', () => { const a = S.accounts.find((x) => x.id === source.value); if (a) currency.value = a.currency; });
  target.addEventListener('change', () => { const a = S.accounts.find((x) => x.id === target.value); if (a) toCurrency.value = a.currency; });
  openDrawer('转账 / 换汇', w);
}

function openBalancesDrawer(a) {
  guard(async () => {
    const data = await api(`/api/accounts/${a.id}/balances`);
    const rows = h('div', {});
    const addRow = (currency = '', amount = '') => rows.append(h('div', { class: 'grid2' },
      field('币种', h('input', { value: currency, maxlength: 3, autocapitalize: 'characters', 'data-currency': '' })),
      field('余额', h('input', { inputmode: 'decimal', value: amount, 'data-balance': '' }))));
    for (const b of data.balances) addRow(b.currency, cents2input(b.balance_cents));
    addRow();
    const save = h('button', { class: 'btn block', text: '保存余额', onclick: () => guard(async () => {
      const inputs = [...rows.querySelectorAll('[data-currency]')];
      const amounts = [...rows.querySelectorAll('[data-balance]')];
      const balances = inputs.map((input, i) => ({ currency: input.value.trim().toUpperCase(), balance: amounts[i].value.trim() }))
        .filter((b) => b.currency && b.balance !== '');
      await api(`/api/accounts/${a.id}/balances`, { method: 'PUT', body: { balances } });
      closeDrawer(); toast('余额已校准'); render();
    }) });
    openDrawer(`校准 ${a.name} 的币种余额`, h('div', {}, rows,
      h('p', { class: 'small muted', text: '主币种余额会同步到账户总览。留空的币种行会被忽略。' }), save));
  });
}

function openIdentifiersDrawer(a) {
  guard(async () => {
    const { identifiers } = await api(`/api/accounts/${a.id}/identifiers`);
    const list = h('div', { class: 'list' });
    const renderRows = () => {
      clear(list);
      for (const item of identifiers) list.append(h('div', { class: 'item' },
        h('div', { class: 'grow' }, h('strong', { text: `${item.kind} · ${item.brand || '卡'} · ${item.last4}` }), h('div', { class: 'small muted', text: item.label || '' })),
        h('button', { class: 'btn danger small', text: '移除', onclick: () => guard(async () => {
          await api(`/api/accounts/${a.id}/identifiers?id=${encodeURIComponent(item.id)}`, { method: 'DELETE' });
          identifiers.splice(identifiers.indexOf(item), 1); renderRows();
        }) })));
      if (!identifiers.length) list.append(h('p', { class: 'small muted', text: '尚未添加其他卡号。只保存卡号后四位，不保存完整卡号。' }));
    };
    renderRows();
    const kind = sel([['physical', '实体卡'], ['virtual', '虚拟卡'], ['apple_pay', 'Apple Pay'], ['google_pay', 'Google Pay'], ['other', '其他']]);
    const brand = h('input', { placeholder: 'Visa / Mastercard / Amex' });
    const last4 = h('input', { inputmode: 'numeric', maxlength: 4, placeholder: '后四位' });
    const label = h('input', { maxlength: 60, placeholder: '例如：手机钱包主卡' });
    openDrawer(`${a.name} · 卡号识别项`, h('div', {}, list,
      field('类型', kind), field('卡品牌', brand), field('卡号后四位', last4), field('备注', label),
      h('button', { class: 'btn block', text: '添加识别项', onclick: () => guard(async () => {
        const result = await api(`/api/accounts/${a.id}/identifiers`, { method: 'POST', body: { kind: kind.value, brand: brand.value.trim(), last4: last4.value.trim(), label: label.value.trim() } });
        identifiers.push(result.identifier); renderRows(); last4.value = ''; label.value = '';
      }) })));
  });
}

function openRewardsDrawer() {
  guard(async () => {
    const [accounts, events] = await Promise.all([api('/api/reward-accounts'), api('/api/reward-events?limit=100')]);
    S.rewardAccounts = accounts.reward_accounts;
    const box = h('div', {});
    box.append(h('p', { class: 'small muted', text: '积分、里程与返现独立于现金账户。消费估算仅供参考；账单实际奖励可单独录入和匹配。' }));
    const list = h('div', { class: 'list' });
    for (const reward of accounts.reward_accounts) list.append(h('div', { class: 'item' },
      h('div', { class: 'ico', text: reward.reward_type === 'miles' ? '✈️' : reward.reward_type === 'cash' ? '💵' : '⭐' }),
      h('div', { class: 'grow' }, h('strong', { text: reward.name }), h('div', { class: 'small muted', text: `${reward.balance_units} ${reward.unit_name} · 关联 ${reward.linked_card_count} 张卡` })),
      h('button', { class: 'btn secondary small', text: '归档', onclick: () => guard(async () => { await api(`/api/reward-accounts/${reward.id}`, { method: 'PATCH', body: { archived: true } }); render(); }) })));
    if (!accounts.reward_accounts.length) list.append(h('p', { class: 'small muted', text: '还没有积分或里程账户。' }));
    const add = h('button', { class: 'btn block', text: '＋ 新建奖励账户', onclick: () => guard(async () => {
      const name = prompt('奖励计划名称，例如 Aeroplan'); if (!name?.trim()) return;
      const type = prompt('类型：points / miles / cash', 'points');
      if (!['points', 'miles', 'cash'].includes(type)) throw new Error('类型请输入 points、miles 或 cash');
      const unit = prompt('单位名称，例如 points、miles 或 CAD', type === 'miles' ? 'miles' : type === 'cash' ? 'CAD' : 'points');
      if (!unit?.trim()) return;
      const opening = prompt(`现有余额（${unit}），没有可填 0`, '0');
      await api('/api/reward-accounts', { method: 'POST', body: { name: name.trim(), reward_type: type, unit_name: unit.trim(), initial_units: Number(opening || 0) } });
      openRewardsDrawer();
    }) });
    const addEvent = h('button', { class: 'btn secondary block', text: '记录账单上的实际积分 / 返现', onclick: () => guard(async () => {
      const active = S.rewardAccounts.filter((r) => !r.archived);
      if (!active.length) { toast('请先创建奖励账户'); return; }
      const pick = Number(prompt(`奖励账户序号：\n${active.map((r, i) => `${i + 1}. ${r.name} (${r.unit_name})`).join('\n')}`));
      const reward = active[pick - 1]; if (!reward) return;
      const eventType = prompt('活动类型：earned / redeemed / adjustment', 'earned');
      if (!['earned', 'redeemed', 'adjustment'].includes(eventType)) throw new Error('活动类型无效');
      const value = prompt(`数量（${reward.unit_name}）`, '0');
      if (value === null || !Number.isFinite(Number(value))) return;
      const amount = Number(value);
      const type = reward.reward_type === 'cash' ? 'cashback' : reward.reward_type;
      await api('/api/reward-events', { method: 'POST', body: {
        reward_account_id: reward.id, reward_type: type, event_type: eventType,
        units: amount, amount_cents: reward.reward_type === 'cash' ? Math.round(Math.abs(amount) * 100) : null,
        note: '手动记录账单实际奖励',
      } });
      openRewardsDrawer();
    }) });
    const eventBox = h('div', { class: 'list' });
    for (const event of events.reward_events) {
      eventBox.append(h('div', { class: 'item' },
        h('div', { class: 'grow' }, h('strong', { text: event.reward_account_name || '未关联奖励账户' }),
          h('div', { class: 'small muted', text: `${event.occurred_at.slice(0, 10)} · ${event.event_type} · ${event.units ?? (event.amount_cents == null ? '' : cents2input(event.amount_cents))} ${event.unit_name || ''}${event.status === 'estimated' ? ' · 估算' : ''}` })),
        !event.reward_account_id ? h('button', { class: 'btn secondary small', text: '匹配', onclick: () => guard(async () => {
          const options = S.rewardAccounts.filter((r) => !r.archived && (event.reward_type === 'cashback' ? r.reward_type === 'cash' : r.reward_type === event.reward_type));
          if (!options.length) { toast('请先创建对应类型的奖励账户'); return; }
          const choice = prompt(`输入奖励账户序号：\n${options.map((r, i) => `${i + 1}. ${r.name}`).join('\n')}`);
          const selected = options[Number(choice) - 1];
          if (selected) { await api(`/api/reward-events?id=${encodeURIComponent(event.id)}`, { method: 'PATCH', body: { reward_account_id: selected.id } }); openRewardsDrawer(); }
        }) }) : null));
    }
    box.append(list, add, addEvent, h('h3', { class: 'small', text: '奖励记录与待匹配项' }), eventBox);
    openDrawer('奖励账户', box);
  });
}

async function openAccountDrawer(a) {
  let rewardSetting = null;
  if (a?.type === 'credit') rewardSetting = (await api(`/api/accounts/${a.id}/rewards`)).setting;
  const F = {};
  const mk = (n, el) => { F[n] = el; return el; };
  const rewardBox = h('div', { class: 'card' }, h('h3', { text: '返现与积分' }));
  const rewardType = mk('reward_type', sel([['none', '无'], ['cashback', '现金返现'], ['points', '积分 / 里程']], rewardSetting?.reward_type || 'none'));
  const cashback = mk('cashback_bps', h('input', { inputmode: 'decimal', value: rewardSetting?.cashback_bps != null ? (rewardSetting.cashback_bps / 100).toFixed(2) : '', placeholder: '例如 2.00%' }));
  const pointsRate = mk('points_per_currency', h('input', { inputmode: 'decimal', value: rewardSetting?.points_per_currency ?? '', placeholder: '每消费 1 单位货币获得积分' }));
  const rewardAccount = mk('reward_account_id', sel([['', '选择独立积分账户'], ...S.rewardAccounts.filter((r) => !r.archived && r.reward_type !== 'cash').map((r) => [r.id, `${r.name} · ${r.unit_name}`])], rewardSetting?.reward_account_id || ''));
  const frequency = mk('settlement_frequency', sel([['statement', '随账单'], ['monthly', '每月'], ['threshold', '达到门槛'], ['manual', '手动']], rewardSetting?.settlement_frequency || 'statement'));
  const threshold = mk('settlement_threshold', h('input', { inputmode: 'decimal', value: rewardSetting?.settlement_threshold_cents == null ? '' : cents2input(rewardSetting.settlement_threshold_cents), placeholder: '现金返现门槛' }));
  const destination = mk('cash_destination', sel([['statement_credit', '抵扣当前信用卡账单'], ['account', '返还到其他账户'], ['manual', '手动记录']], rewardSetting?.cash_destination || 'statement_credit'));
  const destinationAccount = mk('destination_account_id', sel([['', '选择非信用卡账户'], ...S.accounts.filter((x) => x.id !== a?.id && x.type !== 'credit').map((x) => [x.id, x.name])], rewardSetting?.destination_account_id || ''));
  rewardBox.append(field('奖励类型', rewardType), field('现金返现率 (%)', cashback), field('积分赚取率', pointsRate), field('积分账户', rewardAccount),
    field('结算频率', frequency), field('现金返现门槛', threshold), field('返还方式', destination), field('返还账户', destinationAccount),
    h('p', { class: 'small muted', text: '消费返现先作为估算；账单显示的实际积分需单独记录。积分账户不改变现金余额。' }));
  const syncRewardFields = () => {
    const isCash = rewardType.value === 'cashback';
    const isPoints = rewardType.value === 'points';
    cashback.disabled = !isCash; pointsRate.disabled = !isPoints; rewardAccount.disabled = !isPoints;
    destination.disabled = !isCash; destinationAccount.disabled = !isCash || destination.value !== 'account';
    threshold.disabled = !isCash || frequency.value !== 'threshold';
  };
  rewardType.addEventListener('change', syncRewardFields);
  frequency.addEventListener('change', syncRewardFields);
  destination.addEventListener('change', syncRewardFields);
  syncRewardFields();
  const rewardWrap = h('div', { class: a && a.type !== 'credit' ? 'hidden' : '' }, rewardBox);
  const accountType = mk('type', sel(ACCOUNT_TYPES, a ? a.type : 'credit'));
  accountType.addEventListener('change', () => rewardWrap.classList.toggle('hidden', accountType.value !== 'credit'));
  const w = h('div', {},
    field('名称', mk('name', h('input', { value: a ? a.name : '', maxlength: 60, placeholder: '例如：RBC Visa' }))),
    h('div', { class: 'grid2' },
      field('类型', accountType),
      field('币种', mk('currency', h('input', { value: a ? a.currency : curCode(), maxlength: 3, autocapitalize: 'characters' })))),
    h('div', { class: 'grid2' },
      field('银行 / 机构', mk('institution', h('input', { value: a ? a.institution || '' : '' }))),
      field('卡品牌', mk('card_brand', h('input', { value: a ? a.card_brand || '' : '', placeholder: 'Visa / Mastercard / Amex' }))),
      field('卡号后四位', mk('last4', h('input', { value: a ? a.last4 || '' : '', inputmode: 'numeric', maxlength: 4 })))),
    h('div', { class: 'grid2' },
      field('信用额度', mk('credit_limit', h('input', { inputmode: 'decimal', value: a ? cents2input(a.credit_limit_cents) : '' }))),
      field('账单日 (1-31)', mk('billing_day', h('input', { inputmode: 'numeric', value: a && a.billing_day ? a.billing_day : '' }))),
      field('还款日 (1-31)', mk('payment_due_day', h('input', { inputmode: 'numeric', value: a && a.payment_due_day ? a.payment_due_day : '' })))),
    field('当前余额（信用卡欠款为负数）', mk('balance', h('input', { inputmode: 'decimal', value: a ? cents2input(a.balance_cents) : '0.00' }))),
    h('label', { class: 'row field' }, mk('is_multicurrency', h('input', { type: 'checkbox', checked: a && a.is_multicurrency })), h('span', { text: '启用多币种余额' })),
    field('低余额提醒', mk('low_balance_alert', h('input', { inputmode: 'decimal', value: a ? cents2input(a.low_balance_alert_cents) : '', placeholder: '留空关闭提醒' }))),
    h('h3', { class: 'small', text: '信用卡自动还款' }),
    h('label', { class: 'row field' }, mk('autopay_enabled', h('input', { type: 'checkbox', checked: a && a.autopay_enabled })), h('span', { text: '启用到期自动还款' })),
    field('还款来源账户', mk('autopay_source_account_id', sel(accountOptions(), a ? a.autopay_source_account_id : ''))),
    field('还款方式', mk('autopay_mode', sel([['full', '全额还款'], ['fixed', '固定金额']], a ? a.autopay_mode : 'full'))),
    field('固定还款金额', mk('autopay_fixed', h('input', { inputmode: 'decimal', value: a ? cents2input(a.autopay_fixed_cents) : '' }))),
    h('h3', { class: 'small', text: '储蓄账户计息' }),
    h('label', { class: 'row field' }, mk('interest_enabled', h('input', { type: 'checkbox', checked: a && a.interest_enabled })), h('span', { text: '启用自动计息' })),
    h('div', { class: 'grid3' },
      field('年化利率 (%)', mk('annual_interest_rate', h('input', { inputmode: 'decimal', value: a ? a.annual_interest_rate ?? '' : '' }))),
      field('计息方式', mk('interest_compounding', sel([['daily', '每日复利'], ['monthly', '按月'], ['yearly', '按年']], a ? a.interest_compounding : 'monthly'))),
      field('付息日 (1-31)', mk('interest_payout_day', h('input', { inputmode: 'numeric', value: a ? a.interest_payout_day ?? '' : '' })))),
    rewardWrap,
    a ? h('button', { class: 'btn secondary block', text: '管理虚拟卡 / Apple Pay 后四位', onclick: () => openIdentifiersDrawer(a) }) : null,
    h('label', { class: 'row field' }, mk('is_default', h('input', { type: 'checkbox', checked: a && a.is_default })), h('span', { text: '设为默认账户' })),
    a && a.is_multicurrency ? h('button', { class: 'btn secondary block', text: '校准各币种余额', onclick: () => openBalancesDrawer(a) }) : null,
    a && a.type === 'credit' ? h('button', { class: 'btn secondary block', text: '立即还款', onclick: () => guard(async () => {
      if (!a.autopay_source_account_id) { closeDrawer(); openTransferDrawer({ to_account_id: a.id, merchant: `偿还 ${a.name}` }); return; }
      if (!confirm(`从已绑定账户偿还 ${money(a.debt_cents, a.currency)}？`)) return;
      await api(`/api/accounts/${a.id}/repay`, { method: 'POST', body: {} }); closeDrawer(); toast('还款已记录'); render();
    }) }) : null,
    a && a.type === 'credit' ? h('button', { class: 'btn secondary block', text: '记录实际现金返现结算', onclick: () => guard(async () => {
      const amount = prompt('输入发卡行账单确认的现金返现金额；消费估算不会自动结算。');
      if (amount === null || !amount.trim()) return;
      const dollars = Number(amount.replace(/[$,\s]/g, ''));
      if (!Number.isFinite(dollars) || dollars <= 0) throw new Error('返现金额无效');
      const date = prompt('结算日期（YYYY-MM-DD）', new Date().toISOString().slice(0, 10));
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('结算日期无效');
      const result = await api('/api/reward-events', { method: 'POST', body: {
        reward_type: 'cashback', event_type: 'settlement', card_account_id: a.id, amount_cents: Math.round(dollars * 100),
        occurred_at: `${date}T12:00:00`, idempotency_key: `reward-settlement:${a.id}:${date}`,
        note: '按发卡行实际账单确认的返现',
      } });
      closeDrawer(); toast(result.duplicate ? '该日期返现已记录' : '返现结算已记录'); render();
    }) }) : null,
    a && a.type !== 'credit' && a.interest_enabled ? h('button', { class: 'btn secondary block', text: '立即结息', onclick: () => guard(async () => {
      await api(`/api/accounts/${a.id}/post-interest`, { method: 'POST', body: {} }); closeDrawer(); toast('利息已记录'); render();
    }) }) : null,
    h('div', { class: 'btnrow' },
      a ? h('button', { class: 'btn danger', text: '删除', onclick: () => guard(async () => {
        if (!confirm('删除账户？已有账单的账户将被归档而非删除。')) return;
        const r = await api(`/api/accounts/${a.id}`, { method: 'DELETE' });
        closeDrawer(); toast(r.archived ? '已归档' : '已删除'); render();
      }) }) : null,
      h('button', { class: 'btn', text: '保存', onclick: () => guard(async () => {
        const g = (n) => F[n].value.trim();
        const body = {
          name: g('name'), type: g('type'), currency: g('currency').toUpperCase(), institution: g('institution'), last4: g('last4'),
          credit_limit: g('credit_limit') || null, billing_day: g('billing_day') || null, balance: g('balance') || '0',
          card_brand: g('card_brand'), payment_due_day: g('payment_due_day') || null, is_default: F.is_default.checked,
          is_multicurrency: F.is_multicurrency.checked, low_balance_alert: g('low_balance_alert') || null,
          autopay_enabled: F.autopay_enabled.checked, autopay_source_account_id: g('autopay_source_account_id') || null,
          autopay_mode: g('autopay_mode'), autopay_fixed: g('autopay_fixed') || null,
          interest_enabled: F.interest_enabled.checked, annual_interest_rate: g('annual_interest_rate') || null,
          interest_compounding: g('interest_compounding'), interest_payout_day: g('interest_payout_day') || null,
        };
        const saved = await api(a ? `/api/accounts/${a.id}` : '/api/accounts', { method: a ? 'PUT' : 'POST', body });
        if (g('type') === 'credit') {
          await api(`/api/accounts/${saved.account.id}/rewards`, { method: 'PUT', body: {
            reward_type: g('reward_type'),
            cashback_bps: g('cashback_bps') ? Math.round(Number(g('cashback_bps')) * 100) : null,
            points_per_currency: g('points_per_currency') || null,
            reward_account_id: g('reward_account_id') || null,
            settlement_frequency: g('settlement_frequency'),
            settlement_threshold_cents: g('settlement_threshold') ? Math.round(Number(g('settlement_threshold')) * 100) : null,
            cash_destination: g('cash_destination'), destination_account_id: g('destination_account_id') || null,
          } });
        }
        closeDrawer(); toast('已保存'); render();
      }) })));
  openDrawer(a ? '编辑账户' : '添加账户', w);
}

function openCategoryDrawer(c) {
  const F = {};
  const mk = (n, el) => { F[n] = el; return el; };
  const kind = mk('kind', sel([['expense', '支出'], ['income', '收入']], c ? c.kind : 'expense'));
  const group = mk('group_id', sel([['', '不设分类组'], ...S.categoryGroups.filter((g) => g.kind === kind.value).map((g) => [g.id, g.name])], c?.group_id || ''));
  const parent = mk('parent_id', sel([['', '顶层分类'], ...S.categories.filter((x) => x.kind === kind.value && !x.parent_id && x.id !== c?.id).map((x) => [x.id, categoryLabel(x)])], c?.parent_id || ''));
  const syncTree = () => {
    const groups = S.categoryGroups.filter((g) => g.kind === kind.value).map((g) => [g.id, g.name]);
    const parents = S.categories.filter((x) => x.kind === kind.value && !x.parent_id && x.id !== c?.id).map((x) => [x.id, categoryLabel(x)]);
    const selectedGroup = group.value; const selectedParent = parent.value;
    clear(group); group.append(h('option', { value: '', text: '不设分类组' }));
    groups.forEach(([id, name]) => group.append(h('option', { value: id, text: name, selected: id === selectedGroup })));
    clear(parent); parent.append(h('option', { value: '', text: '顶层分类' }));
    parents.forEach(([id, name]) => parent.append(h('option', { value: id, text: name, selected: id === selectedParent })));
    group.disabled = !!parent.value;
  };
  kind.addEventListener('change', syncTree);
  parent.addEventListener('change', syncTree);
  const w = h('div', {},
    field('名称', mk('name', h('input', { value: c ? c.name : '', maxlength: 40 }))),
    h('div', { class: 'grid2' },
      field('英文名（可选，便于 AI 匹配）', mk('name_en', h('input', { value: c ? c.name_en || '' : '' }))),
      field('类型', kind), field('分类组', group), field('上级分类', parent)),
    h('label', { class: 'row field' }, mk('tip_expected', h('input', { type: 'checkbox', checked: !!c?.tip_expected })), h('span', { text: '此分类通常会有小费' })),
    h('button', { class: 'btn secondary small', text: '＋ 新建分类组', onclick: () => guard(async () => {
      const name = prompt('分类组名称');
      if (!name?.trim()) return;
      await api('/api/category-groups', { method: 'POST', body: { name: name.trim(), kind: kind.value } });
      const groups = await api('/api/category-groups'); S.categoryGroups = groups.groups; syncTree();
    }) }),
    h('div', { class: 'grid2' },
      field('图标 (emoji)', mk('icon', h('input', { value: c ? c.icon || '' : '', maxlength: 4 }))),
      field('颜色 (#RRGGBB)', mk('color', h('input', { value: c ? c.color || '' : '', maxlength: 7 })))),
    h('div', { class: 'btnrow' },
      c ? h('button', { class: 'btn danger', text: '删除', onclick: () => guard(async () => {
        if (!confirm('删除该分类？相关账单将变为“未分类”。')) return;
        await api(`/api/categories/${c.id}`, { method: 'DELETE' }); closeDrawer(); render();
      }) }) : null,
      h('button', { class: 'btn', text: '保存', onclick: () => guard(async () => {
        const body = Object.fromEntries(Object.entries(F).filter(([k]) => !['kind', 'group_id', 'parent_id', 'tip_expected'].includes(k)).map(([k, el]) => [k, el.value.trim()]));
        body.kind = kind.value; body.group_id = parent.value ? null : (group.value || null); body.parent_id = parent.value || null; body.tip_expected = F.tip_expected.checked;
        await api(c ? `/api/categories/${c.id}` : '/api/categories', { method: c ? 'PUT' : 'POST', body });
        closeDrawer(); toast('已保存'); render();
      }) })));
  openDrawer(c ? '编辑分类' : '添加分类', w);
}

function openBudgetDrawer(b) {
  const cat = sel([['', '总预算（所有支出）'], ...S.categories.filter((c) => c.kind === 'expense').map((c) => [c.id, c.name])], b ? b.category_id || '' : '');
  if (b) cat.disabled = true;
  const limit = h('input', { inputmode: 'decimal', value: b ? cents2input(b.limit_cents) : '', placeholder: '每月上限' });
  openDrawer(b ? '编辑预算' : '添加预算', h('div', {},
    field('范围', cat), field('每月上限', limit),
    h('div', { class: 'btnrow' },
      b ? h('button', { class: 'btn danger', text: '删除', onclick: () => guard(async () => { await api(`/api/budgets/${b.id}`, { method: 'DELETE' }); closeDrawer(); render(); }) }) : null,
      h('button', { class: 'btn', text: '保存', onclick: () => guard(async () => {
        if (b) await api(`/api/budgets/${b.id}`, { method: 'PUT', body: { limit: limit.value.trim() } });
        else await api('/api/budgets', { method: 'POST', body: { category_id: cat.value || null, limit: limit.value.trim() } });
        closeDrawer(); toast('已保存'); render();
      }) }))));
}

function openRuleDrawer(r) {
  const F = {};
  const mk = (n, el) => { F[n] = el; return el; };
  const dow = sel([[0, '周日'], [1, '周一'], [2, '周二'], [3, '周三'], [4, '周四'], [5, '周五'], [6, '周六']], r ? r.day_of_week ?? 1 : 1);
  const w = h('div', {},
    field('名称', mk('name', h('input', { value: r ? r.name : '', placeholder: '房租 / 话费 / Netflix', maxlength: 80 }))),
    h('div', { class: 'grid2' },
      field('类型', mk('kind', sel([['expense', '支出'], ['income', '收入']], r ? r.kind : 'expense'))),
      field('金额', mk('amount', h('input', { inputmode: 'decimal', value: r ? cents2input(r.amount_cents) : '' })))),
    field('商户', mk('merchant', h('input', { value: r ? r.merchant : '', maxlength: 120 }))),
    h('div', { class: 'grid2' },
      field('账户', mk('account_id', sel(accountOptions(), r ? r.account_id : ''))),
      field('分类', mk('category_id', sel(categoryOptions(null), r ? r.category_id : '')))),
    field('币种', mk('currency', h('input', { value: r ? r.currency : curCode(), maxlength: 3, autocapitalize: 'characters' }))),
    h('div', { class: 'grid2' },
      field('周期', mk('schedule_type', sel(SCHEDULES, r ? r.schedule_type : 'monthly'))),
      field('每月几号', mk('day_of_month', h('input', { inputmode: 'numeric', value: r && r.day_of_month ? r.day_of_month : '1' })))),
    h('div', { class: 'grid2' },
      field('每周星期', mk('day_of_week', dow)),
      field('间隔天数', mk('interval_days', h('input', { inputmode: 'numeric', value: r && r.interval_days ? r.interval_days : '' })))),
    field('下次执行日期', mk('next_run_date', h('input', { type: 'date', value: r ? r.next_run_date : '' }))),
    h('label', { class: 'row field' }, mk('auto_post', h('input', { type: 'checkbox', checked: r ? r.auto_post : true })), h('span', { text: '自动入账（关闭则生成「待确认」记录）' })),
    h('label', { class: 'row field' }, mk('enabled', h('input', { type: 'checkbox', checked: r ? r.enabled : true })), h('span', { text: '启用' })),
    h('div', { class: 'btnrow' },
      r ? h('button', { class: 'btn danger', text: '删除', onclick: () => guard(async () => {
        if (!confirm('删除该规则？已生成的账单不受影响。')) return;
        await api(`/api/recurring/${r.id}`, { method: 'DELETE' }); closeDrawer(); render();
      }) }) : null,
      h('button', { class: 'btn', text: '保存', onclick: () => guard(async () => {
        const g = (n) => F[n].value.trim();
        const body = {
          name: g('name'), kind: g('kind'), amount: g('amount'), merchant: g('merchant') || g('name'),
          account_id: g('account_id') || null, category_id: g('category_id') || null, currency: g('currency').toUpperCase(),
          schedule_type: g('schedule_type'), auto_post: F.auto_post.checked, enabled: F.enabled.checked,
        };
        if (g('schedule_type') === 'monthly' || g('schedule_type') === 'yearly') body.day_of_month = g('day_of_month');
        if (g('schedule_type') === 'weekly') body.day_of_week = g('day_of_week');
        if (g('schedule_type') === 'interval') body.interval_days = g('interval_days');
        if (g('next_run_date')) body.next_run_date = g('next_run_date');
        await api(r ? `/api/recurring/${r.id}` : '/api/recurring', { method: r ? 'PUT' : 'POST', body });
        closeDrawer(); toast('已保存'); render();
      }) })));
  openDrawer(r ? '编辑周期规则' : '添加周期规则', w);
}

// ---------- 设置 ----------
const MODE_LABEL = { single: '单人模式', entra: 'Microsoft Entra SSO（多用户）', access: 'Cloudflare Access' };

async function viewSettings(view) {
  const [tokens, stepupRes] = await Promise.all([api('/api/tokens'), api('/api/settings/stepup')]);
  const stepup = stepupRes.stepup;
  const me = S.me;
  const u = me.user || {};
  view.append(h('div', { class: 'card' }, h('h2', { text: '账号与认证' }),
    row('认证模式', MODE_LABEL[me.auth_mode] || me.auth_mode),
    row('当前用户', u.email || u.display_name || u.id),
    row('默认币种 / 时区', `${u.default_currency} · ${u.timezone}`),
    me.auth_mode === 'entra'
      ? h('div', { class: 'btnrow' }, h('button', { class: 'btn secondary', text: '退出登录', onclick: async () => {
        OQ()?.clearOfflineQueue();
        await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
        OQ()?.setQueueUser(null);
        refreshQueueBanner();
        showLogin({ auth_mode: 'entra', login_url: '/api/auth/login' });
      } }))
      : null,
    me.auth_mode === 'single'
      ? h('div', { class: 'notice', text: '单人模式没有登录页：请确保部署地址保密，或在前面加 Cloudflare Access / 改用 Entra 模式。' })
      : null));

  view.append(stepUpCard(stepup));
  await currencySettingsCard(view);
  await aiSettingsCards(view, stepup);

  const tokBox = h('div', { class: 'card' }, h('h2', { text: 'iOS 快捷指令 / 自动化 API Token' }),
    h('p', { class: 'small muted', text: `默认有效期 ${tokens.default_ttl_days || 180} 天，临近到期（剩余 ≤ ${tokens.renew_window_days || 60} 天）可在快捷指令一键续期或在此轮换。` }),
    h('p', { class: 'small muted', text: `接口：POST ${location.origin}/api/ingest · Header: Authorization: Bearer <Token>` }));
  const tokenListWrap = h('div', {});
  const reveal = h('div', {});
  const showNewToken = (r, heading) => {
    clear(reveal);
    const exp = r.expires_at ? ` · 有效期至 ${r.expires_at.slice(0, 10)}` : '';
    reveal.append(
      h('div', { class: 'notice ok', text: `${heading}${exp}。请立即复制保存，之后将无法再次查看：` }),
      h('div', { class: 'token', text: r.token }),
      h('button', { class: 'btn secondary block', text: '复制新 Token', onclick: async () => {
        try { await navigator.clipboard.writeText(r.token); toast('已复制'); } catch { toast('复制失败，请长按选择复制'); }
      } }),
    );
  };
  const tokenStatusBadge = (t) => {
    if (t.status === 'revoked') return h('span', { class: 'badge gray', text: '已注销' });
    if (t.status === 'expired') return h('span', { class: 'badge danger', text: '已过期' });
    if (t.status === 'expiring_soon') return h('span', { class: 'badge', text: `剩余 ${t.days_remaining} 天 · 临期` });
    return h('span', { class: 'badge ok', text: t.days_remaining != null ? `剩余 ${t.days_remaining} 天` : '有效' });
  };
  const renderTokenRows = (list) => {
    clear(tokenListWrap);
    const current = list.filter((t) => !t.revoked_at);
    const revoked = list.filter((t) => !!t.revoked_at);
    for (const t of current) {
      const meta = [
        `创建 ${t.created_at.slice(0, 10)}`,
        t.expires_at ? `到期 ${t.expires_at.slice(0, 10)}` : null,
        t.last_used_at ? `最近使用 ${t.last_used_at.slice(0, 10)}` : '未使用',
      ].filter(Boolean).join(' · ');
      tokenListWrap.append(h('div', { class: 'row between', style: 'margin-bottom:10px;align-items:flex-start' },
        h('div', { class: 'grow' },
          h('div', {}, h('span', { text: t.name }), tokenStatusBadge(t)),
          h('div', { class: 'small muted', text: meta })),
        h('div', { class: 'row', style: 'gap:6px;flex:none' },
          h('button', { class: 'btn small secondary', text: '轮换', onclick: () => guard(async () => {
            if (!confirm(`轮换 “${t.name}”？旧 Token 将立即失效，并生成新的 180 天 Token。`)) return;
            await withStepUp(stepup, '轮换 API Token', async (extra) => {
              const r = await api(`/api/tokens/${t.id}/rotate`, { method: 'POST', body: extra });
              showNewToken(r, `已轮换 “${r.name}”`);
              const refreshed = await api('/api/tokens');
              renderTokenRows(refreshed.tokens);
              toast('Token 已轮换');
            });
          }) }),
          h('button', { class: 'btn small danger', text: '注销', onclick: () => guard(async () => {
            if (!confirm(`注销 “${t.name}”？使用它的快捷指令或脚本将立即失效。`)) return;
            await api(`/api/tokens/${t.id}`, { method: 'DELETE' });
            const refreshed = await api('/api/tokens');
            renderTokenRows(refreshed.tokens);
            toast('Token 已注销');
          }) }))));
    }
    if (!current.length) tokenListWrap.append(h('p', { class: 'muted small', text: '暂无有效 Token' }));
    if (revoked.length) {
      const det = h('details', { class: 'more' }, h('summary', { text: `最近已注销 Token（${revoked.length}）` }));
      for (const t of revoked.slice(0, 10)) {
        det.append(h('div', { class: 'small muted', style: 'margin-bottom:4px', text: `${t.name} · 创建 ${t.created_at.slice(0, 10)} · 注销 ${t.revoked_at.slice(0, 10)}` }));
      }
      tokenListWrap.append(det);
    }
  };
  renderTokenRows(tokens.tokens);
  const nameInput = h('input', { placeholder: 'Token 名称，如 Apple Pay 快捷指令', maxlength: 60 });
  tokBox.append(tokenListWrap, field('新建 Token', nameInput), h('button', { class: 'btn block', text: '创建 Token', onclick: () => guard(async () => {
    await withStepUp(stepup, '创建 API Token', async (extra) => {
      const r = await api('/api/tokens', { method: 'POST', body: { name: nameInput.value.trim() || 'iOS Shortcut', ...extra } });
      nameInput.value = '';
      showNewToken(r, `已创建 “${r.name}”`);
      const refreshed = await api('/api/tokens');
      renderTokenRows(refreshed.tokens);
      toast('Token 已创建');
    });
  }) }), reveal);
  view.append(tokBox);
  view.append(dangerCard(stepup));
  view.append(h('p', { class: 'small muted', text: '记个账 JotLedger · 金额以整数分存储 · 数据仅属于你自己' }));
}

async function currencySettingsCard(view) {
  const { settings } = await api('/api/settings/currency');
  const base = h('input', { value: settings.default_currency, maxlength: 3, autocapitalize: 'characters' });
  const symbols = h('textarea', { rows: 6, spellcheck: 'false', value: Object.entries(settings.symbol_map).map(([k, v]) => `${k}=${v || settings.default_currency}`).join('\n') });
  const manual = h('textarea', { rows: 4, spellcheck: 'false', value: Object.entries(settings.manual_rates).map(([k, v]) => `${k}=${v}`).join('\n') });
  const auto = h('input', { type: 'checkbox', checked: settings.auto_fx_enabled });
  const out = h('div', {});
  view.append(h('div', { class: 'card' }, h('h2', { text: '默认币种与汇率' }),
    field('默认 / 汇总币种', base),
    h('p', { class: 'small muted', text: '已有交易后默认币种会锁定，避免改写历史折算金额的含义。符号每行填写“符号=ISO币种”，较长符号优先匹配。' }),
    field('货币符号映射', symbols),
    field('手动汇率（FROM:TO=汇率）', manual),
    h('label', { class: 'row field' }, auto, h('span', { text: '允许自动获取参考汇率' })),
    h('p', { class: 'small muted', text: '自动汇率采用 Frankfurter v2 官方参考汇率，最长缓存 24 小时；不等同于银行卡实际结算价。手动汇率和收据结算金额优先。' }),
    h('div', { class: 'btnrow' },
      h('button', { class: 'btn', text: '保存币种设置', onclick: () => guard(async () => {
        const parseLines = (value, label) => {
          const result = {};
          for (const line of value.split(/\r?\n/)) {
            const idx = line.indexOf('=');
            if (idx <= 0) continue;
            const key = line.slice(0, idx).trim();
            const val = line.slice(idx + 1).trim();
            if (!key || !val) continue;
            result[key] = label === 'manual' ? Number(val) : val.toUpperCase();
          }
          return result;
        };
        const symbolMap = parseLines(symbols.value, 'symbol');
        const manualRates = parseLines(manual.value, 'manual');
        await api('/api/settings/currency', { method: 'PUT', body: {
          default_currency: base.value.trim().toUpperCase(), symbol_map: symbolMap,
          manual_rates: manualRates, auto_fx_enabled: auto.checked,
        } });
        if (S.me?.user) S.me.user.default_currency = base.value.trim().toUpperCase();
        toast('币种设置已保存'); render();
      }) }),
      h('button', { class: 'btn secondary', text: '刷新参考汇率', onclick: () => guard(async () => {
        const r = await api('/api/fx/refresh', { method: 'POST', body: { base: base.value.trim().toUpperCase() } });
        clear(out); out.append(h('div', { class: 'notice ok', text: `已更新 ${r.count} 个币种，汇率日期 ${r.rate_date || '未知'}` }));
      }) })), out));
}
// ---------- AI 设置 / 备份 ----------
const PRESET_MODELS = ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-4-hydrogen'];
const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

function modelPicker(label, value, blankLabel) {
  const known = PRESET_MODELS.includes(value);
  const opts = [...(blankLabel ? [['', blankLabel]] : []), ...PRESET_MODELS.map((m) => [m, m]), ['__custom', '自定义…']];
  const select = sel(opts, value ? (known ? value : '__custom') : '');
  const custom = h('input', { placeholder: '自定义模型名，如 gemini-3.8-flash', maxlength: 64, value: known ? '' : value || '' });
  const sync = () => custom.classList.toggle('hidden', select.value !== '__custom');
  select.addEventListener('change', sync);
  sync();
  return { el: field(label, h('div', {}, select, custom)), get: () => (select.value === '__custom' ? custom.value.trim() : select.value) };
}

function numInput(value, max) { return h('input', { type: 'number', inputmode: 'numeric', min: 0, max, step: 1, value: String(value) }); }

async function downloadFrom(path, opts, fallbackName) {
  const res = await fetch(path, { credentials: 'same-origin', ...opts });
  if (!res.ok) {
    let d = null;
    try { d = await res.json(); } catch { /* non-JSON */ }
    throw new ApiError((d && d.error) || res.statusText, res.status, d);
  }
  const m = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '');
  const blob = await res.blob();
  const a = h('a', { href: URL.createObjectURL(blob), download: m ? m[1] : fallbackName });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

function pickJsonFile(onload) {
  const input = h('input', { type: 'file', accept: 'application/json,.json', class: 'hidden' });
  input.addEventListener('change', () => guard(async () => {
    const f = input.files && input.files[0];
    input.remove();
    if (!f) return;
    let obj;
    try { obj = JSON.parse(await f.text()); } catch { throw new Error('文件不是有效的 JSON'); }
    await onload(obj);
  }));
  document.body.append(input);
  input.click();
}

function headerIndex(headers, candidates) {
  const normalized = headers.map((v) => String(v || '').trim().toLowerCase());
  const ix = normalized.findIndex((v) => candidates.includes(v));
  return ix < 0 ? null : ix;
}

function cellAt(row, index) { return index === null ? '' : row[index] ?? ''; }
function cellText(value) { return value === null || value === undefined ? '' : String(value).trim(); }

function importDate(value) {
  const text = cellText(value);
  let m = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})(?:日)?(?:T\d{2}:\d{2}:\d{2})?$/.exec(text);
  if (m) return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(text);
  if (m) return `${m[3]}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
  return '';
}

function importTime(value) {
  const text = cellText(value);
  if (text.includes('T')) return importTime(text.slice(text.indexOf('T') + 1));
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return '12:00:00';
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  return m ? `${String(m[1]).padStart(2, '0')}:${m[2]}:${m[3] || '00'}` : '12:00:00';
}

function importAmount(value) {
  if (typeof value === 'number') return value;
  const text = cellText(value).replace(/[,$¥￥€£\s]/g, '').replace(/，/g, ',').replace(/,/g, '');
  return text ? Number(text) : NaN;
}

function parseLedgerWorkbook(sheets) {
  const output = [];
  const warnings = { split: 0, excluded: 0, budgetFlag: 0, missingTime: 0, books: new Set() };
  const kindOf = (value, transferSheet) => {
    const k = cellText(value).toLowerCase();
    if (transferSheet || ['转账', '内部转账', 'transfer'].includes(k)) return 'transfer';
    if (['支出', 'expense', 'expenditure'].includes(k)) return 'expense';
    if (['收入', 'income', 'deposit'].includes(k)) return 'income';
    return '';
  };
  for (let sheetNo = 0; sheetNo < sheets.length; sheetNo++) {
    const sheet = sheets[sheetNo];
    const headerAt = sheet.rows.findIndex((row) => {
      const values = row.map((v) => cellText(v));
      return values.includes('日期') && values.includes('金额') && values.includes('类型');
    });
    if (headerAt < 0) continue;
    const headers = sheet.rows[headerAt].map((v) => cellText(v));
    const ix = {
      date: headerIndex(headers, ['日期', 'date', 'occurred_at']),
      time: headerIndex(headers, ['时间', 'time']),
      kind: headerIndex(headers, ['类型', 'kind', 'type']),
      amount: headerIndex(headers, ['金额', 'amount']),
      account: headerIndex(headers, ['账户', 'account']),
      from: headerIndex(headers, ['转出账户', 'from_account', 'source account']),
      to: headerIndex(headers, ['转入账户', 'to_account', 'destination account']),
      firstCategory: headerIndex(headers, ['一级分类', '大类', 'category']),
      secondCategory: headerIndex(headers, ['二级分类', '小类', 'subcategory']),
      tags: headerIndex(headers, ['标签', 'tags']),
      notes: headerIndex(headers, ['备注', '说明', 'description', 'note']),
      inSummary: headerIndex(headers, ['计入收支', '计入统计']),
      inBudget: headerIndex(headers, ['计入预算']),
      book: headerIndex(headers, ['所属账本', '账本']),
      split: headerIndex(headers, ['分摊明细', '拆分明细']),
    };
    const transferSheet = ix.from !== null && ix.to !== null;
    if (!transferSheet && ix.account === null) continue;
    for (let n = headerAt + 1; n < sheet.rows.length; n++) {
      const raw = sheet.rows[n];
      if (!raw.some((v) => cellText(v))) continue;
      const kind = kindOf(cellAt(raw, ix.kind), transferSheet);
      const date = importDate(cellAt(raw, ix.date));
      const amount = importAmount(cellAt(raw, ix.amount));
      const accountLabel = cellText(cellAt(raw, ix.account));
      const fromLabel = cellText(cellAt(raw, ix.from));
      const toLabel = cellText(cellAt(raw, ix.to));
      const primary = cellText(cellAt(raw, ix.firstCategory));
      const secondary = cellText(cellAt(raw, ix.secondCategory));
      const categoryLabel = [primary, secondary].filter(Boolean).join(' / ');
      const notes = cellText(cellAt(raw, ix.notes));
      const tags = cellText(cellAt(raw, ix.tags)).split(/[，,、;；\s]+/).filter(Boolean).slice(0, 30);
      const book = cellText(cellAt(raw, ix.book));
      const split = cellText(cellAt(raw, ix.split));
      if (!cellText(cellAt(raw, ix.time))) warnings.missingTime++;
      const include = cellText(cellAt(raw, ix.inSummary)).toLowerCase();
      const budget = cellText(cellAt(raw, ix.inBudget)).toLowerCase();
      if (book) warnings.books.add(book);
      if (split) warnings.split++;
      if (budget === '否' || budget === 'no' || budget === 'false') warnings.budgetFlag++;
      const base = {
        sheet: sheet.name,
        sheet_no: sheetNo,
        row_number: raw._rowNumber || n + 1,
        kind,
        amount,
        occurred_at: date ? `${date}T${importTime(cellAt(raw, ix.time))}` : '',
        account_label: accountLabel,
        from_label: fromLabel,
        to_label: toLabel,
        category_label: categoryLabel,
        description: notes,
        tags,
        included: !['否', 'no', 'false'].includes(include.toLowerCase()),
      };
      if (!base.included) {
        warnings.excluded++;
        output.push({ ...base, problem: '源文件设置为不计入收支，已排除' });
        continue;
      }
      if (!kind) base.problem = '无法识别收支类型';
      else if (!date) base.problem = '日期缺失或格式无法识别';
      else if (!Number.isFinite(amount) || amount <= 0) base.problem = '金额必须是正数';
      else if (kind === 'transfer' && (!fromLabel || !toLabel)) base.problem = '转账缺少转出或转入账户';
      else if (kind === 'transfer' && fromLabel === toLabel) base.problem = '转入和转出账户不能相同';
      output.push(base);
    }
  }
  return { rows: output, warnings };
}

function categoryName(category) {
  return categoryLabel(category);
}

function matchImportCategory(label, kind) {
  if (!label) return null;
  const parts = label.split(' / ');
  const candidates = S.categories.filter((c) => c.kind === kind && c.name === parts[parts.length - 1]);
  const exact = candidates.filter((c) => {
    const parent = S.categories.find((p) => p.id === c.parent_id);
    const groupName = c.group_name || parent?.group_name || '';
    const path = [groupName, parent?.name, c.name].filter(Boolean);
    if (parts.length === 1) return c.name === parts[0] && !parent;
    if (parts.length === 2 && parent?.name === parts[0]) return c.name === parts[1];
    return path.length === parts.length && path.every((part, i) => part === parts[i]);
  });
  return exact.length === 1 ? exact[0].id : null;
}

async function sha256File(file) {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function startSpreadsheetImport(file) {
  await loadRefs();
  const rawSheets = await window.JotLedgerXlsx.read(file);
  const parsed = parseLedgerWorkbook(rawSheets);
  if (!parsed.rows.length) throw new Error('没有找到兼容的账单表。需要「日期、类型、金额、账户」列，或「日期、金额、转出账户、转入账户」列。');
  if (parsed.rows.length > 50000) throw new Error('单个文件最多导入 50,000 行');
  const fileHash = await sha256File(file);
  const rows = parsed.rows;
  const usable = rows.filter((r) => !r.problem);
  const accountLabels = [...new Set(usable.flatMap((r) => r.kind === 'transfer' ? [r.from_label, r.to_label] : [r.account_label]).filter(Boolean))];
  const categoryKeys = [...new Map(usable.filter((r) => r.category_label && r.kind !== 'transfer').map((r) => [`${r.kind}\u0000${r.category_label}`, { kind: r.kind, label: r.category_label }])).values()];
  const content = h('div', {});
  const rateBox = h('div', {});
  const transferAmountBox = h('div', {});
  const preview = h('div', {});
  const resultBox = h('div', {});
  const defaultCurrency = h('input', { value: curCode(), maxlength: 3, autocapitalize: 'characters', placeholder: 'CAD' });
  const accountInputs = new Map();
  const categoryInputs = new Map();
  const accountById = new Map(S.accounts.map((a) => [a.id, a]));
  const sourceAccountId = (label) => {
    const control = accountInputs.get(label);
    return control ? (control.value || null) : null;
  };
  const currentPlan = [];
  const lookupRates = new Map();
  const rateInputs = new Map();
  const toAmountInputs = new Map();
  let checked = false;
  const markMappingsChanged = () => { checked = false; clear(preview); };

  const accountBlock = h('div', {});
  if (accountLabels.length) {
    accountBlock.append(h('h3', { class: 'small', text: '账户匹配' }));
    accountBlock.append(h('p', { class: 'small muted', text: '普通交易可不关联账户；转账必须匹配两个现有账户。若文件里的账户尚未建档，请先添加账户再导入。' }));
    for (const label of accountLabels) {
      const match = S.accounts.filter((a) => a.name === label);
      const options = [['', '不关联（转账必须选择）'], ...S.accounts.map((a) => [a.id, `${a.name} · ${a.currency}${a.archived ? ' · 已归档' : ''}`]), ['__create__', `＋ 创建账户“${label}”`]];
      const input = sel(options, match.length === 1 ? match[0].id : '');
      const createBox = h('div', { class: 'card hidden' });
      const newName = h('input', { value: label, maxlength: 60 });
      const newType = sel(ACCOUNT_TYPES, /visa|mastercard|amex|信用卡/i.test(label) ? 'credit' : 'checking');
      const newCurrency = h('input', { value: curCode(), maxlength: 3, autocapitalize: 'characters' });
      const newInstitution = h('input', { placeholder: '银行 / 机构（可空）' });
      const newBrand = h('input', { placeholder: 'Visa / Mastercard / Amex（可空）' });
      const newLast4 = h('input', { inputmode: 'numeric', maxlength: 4, placeholder: '主卡后四位（可空）' });
      const newBalance = h('input', { inputmode: 'decimal', value: '0.00', placeholder: '导入范围之前的期初余额' });
      const newLimit = h('input', { inputmode: 'decimal', placeholder: '信用额度（可空）' });
      const billingDay = h('input', { inputmode: 'numeric', placeholder: '账单日 1-31（可空）' });
      const dueDay = h('input', { inputmode: 'numeric', placeholder: '还款日 1-31（可空）' });
      const lowBalance = h('input', { inputmode: 'decimal', placeholder: '低余额提醒（可空）' });
      const multiCurrency = h('input', { type: 'checkbox' });
      const autopayEnabled = h('input', { type: 'checkbox' });
      const autopaySource = sel([['', '选择还款来源'], ...S.accounts.map((a) => [a.id, a.name])]);
      const autopayMode = sel([['full', '全额还款'], ['fixed', '固定金额']]);
      const autopayFixed = h('input', { inputmode: 'decimal', placeholder: '固定还款金额' });
      const interestEnabled = h('input', { type: 'checkbox' });
      const interestRate = h('input', { inputmode: 'decimal', placeholder: '年化利率 (%)' });
      const interestCompounding = sel([['daily', '每日复利'], ['monthly', '按月'], ['yearly', '按年']]);
      const interestDay = h('input', { inputmode: 'numeric', placeholder: '付息日 1-31' });
      const more = h('details', { open: true }, h('summary', { text: '新账户详细选项' }),
        field('类型', newType), field('币种', newCurrency), field('银行 / 机构', newInstitution), field('卡品牌', newBrand),
        field('主卡后四位', newLast4), field('期初余额（导入范围之前）', newBalance), field('信用额度', newLimit),
        field('账单日', billingDay), field('还款日', dueDay), field('低余额提醒', lowBalance),
        h('label', { class: 'row field' }, multiCurrency, h('span', { text: '启用多币种余额' })),
        h('h4', { class: 'small', text: '信用卡自动还款' }),
        h('label', { class: 'row field' }, autopayEnabled, h('span', { text: '启用到期自动还款' })),
        field('还款来源', autopaySource), field('还款方式', autopayMode), field('固定还款金额', autopayFixed),
        h('h4', { class: 'small', text: '储蓄账户计息' }),
        h('label', { class: 'row field' }, interestEnabled, h('span', { text: '启用自动计息' })),
        field('年化利率 (%)', interestRate), field('计息方式', interestCompounding), field('付息日', interestDay));
      const createButton = h('button', { class: 'btn secondary block', text: '创建并映射账户', onclick: () => guard(async () => {
        const saved = await api('/api/accounts', { method: 'POST', body: {
          name: newName.value.trim(), type: newType.value, currency: newCurrency.value.trim().toUpperCase(), institution: newInstitution.value.trim(),
          card_brand: newBrand.value.trim(), last4: newLast4.value.trim(), balance: newBalance.value.trim() || '0', billing_day: billingDay.value.trim() || null,
          credit_limit: newLimit.value.trim() || null, payment_due_day: dueDay.value.trim() || null, low_balance_alert: lowBalance.value.trim() || null,
          is_multicurrency: multiCurrency.checked, autopay_enabled: autopayEnabled.checked, autopay_source_account_id: autopaySource.value || null,
          autopay_mode: autopayMode.value, autopay_fixed: autopayFixed.value.trim() || null,
          interest_enabled: interestEnabled.checked, annual_interest_rate: interestRate.value.trim() || null,
          interest_compounding: interestCompounding.value, interest_payout_day: interestDay.value.trim() || null,
        } });
        S.accounts.push(saved.account); accountById.set(saved.account.id, saved.account);
        input.append(h('option', { value: saved.account.id, text: `${saved.account.name} · ${saved.account.currency}` }));
        input.value = saved.account.id; createBox.classList.add('hidden'); markMappingsChanged();
        toast(`已创建账户：${saved.account.name}`);
      }) });
      createBox.append(field('账户名称', newName), more, createButton);
      input.addEventListener('change', () => { createBox.classList.toggle('hidden', input.value !== '__create__'); markMappingsChanged(); });
      accountInputs.set(label, input);
      accountBlock.append(field(label, input), createBox);
    }
  }
  const categoryBlock = h('div', {});
  if (categoryKeys.length) {
    categoryBlock.append(h('h3', { class: 'small', text: '分类匹配（可留空）' }));
    for (const item of categoryKeys) {
      const key = `${item.kind}\u0000${item.label}`;
      const existing = matchImportCategory(item.label, item.kind);
      const choices = S.categories.filter((c) => c.kind === item.kind).map((c) => [c.id, categoryName(c)]);
      const input = sel([['', '不设置分类'], ...choices], existing || '');
      input.addEventListener('change', markMappingsChanged);
      categoryInputs.set(key, input);
      categoryBlock.append(field(item.label, input));
    }
  }

  const makePlan = () => {
    currentPlan.length = 0;
    const fileCurrency = defaultCurrency.value.trim().toUpperCase();
    const baseCurrency = curCode().toUpperCase();
    if (!/^[A-Z]{3}$/.test(fileCurrency)) throw new Error('默认币种请填写 3 位 ISO 代码，例如 CAD');
    const rowErrors = [];
    for (const source of rows) {
      if (source.problem) { rowErrors.push(source); continue; }
      const tx = {
        kind: source.kind,
        amount: String(source.amount),
        occurred_at: source.occurred_at,
        merchant: source.category_label || (source.kind === 'income' ? '导入收入' : source.kind === 'transfer' ? '账户转账' : '导入支出'),
        description: source.description || null,
        tags: source.tags,
        row_number: source.row_number,
        idempotency_key: `xlsx:${fileHash.slice(0, 36)}:${source.sheet_no}:${source.row_number}`,
      };
      if (source.kind === 'transfer') {
        tx.account_id = sourceAccountId(source.from_label);
        tx.to_account_id = sourceAccountId(source.to_label);
        if (!tx.account_id || !tx.to_account_id) { rowErrors.push({ ...source, problem: '转账需要为转出和转入账户都选择现有账户' }); continue; }
        if (tx.account_id === tx.to_account_id) { rowErrors.push({ ...source, problem: '转入和转出账户不能相同' }); continue; }
        const from = accountById.get(tx.account_id);
        const to = accountById.get(tx.to_account_id);
        tx.currency = from.currency;
        tx.to_currency = to.currency;
        if (tx.currency === tx.to_currency) tx.to_amount = tx.amount;
        else {
          const amountKey = `${source.sheet_no}:${source.row_number}`;
          const amountInput = toAmountInputs.get(amountKey);
          if (!amountInput || !Number.isFinite(Number(amountInput.value)) || Number(amountInput.value) <= 0) {
            rowErrors.push({ ...source, problem: '跨币种转账需要填写转入金额' });
            continue;
          }
          tx.to_amount = amountInput.value;
        }
      } else {
        tx.account_id = sourceAccountId(source.account_label);
        tx.currency = accountById.get(tx.account_id)?.currency || fileCurrency;
        const key = `${source.kind}\u0000${source.category_label}`;
        tx.category_id = categoryInputs.get(key)?.value || null;
        tx.category_label = source.category_label || '';
      }
      const rateInput = rateInputs.get(tx.currency);
      if (tx.currency !== baseCurrency && rateInput) {
        const rate = Number(rateInput.value);
        if (!Number.isFinite(rate) || rate <= 0) { rowErrors.push({ ...source, problem: `请填写有效的 ${tx.currency}→${baseCurrency} 汇率` }); continue; }
        tx.exchange_rate = rate;
        const lookedUp = lookupRates.get(tx.currency);
        tx.fx_source = lookedUp && Number(rateInput.value) === lookedUp.rate ? (lookedUp.source === 'manual' ? 'manual' : 'auto') : 'manual';
      }
      currentPlan.push(tx);
    }
    return { fileCurrency, baseCurrency, rowErrors };
  };

  const renderPreview = (rowErrors = []) => {
    clear(preview);
    preview.append(h('div', { class: 'notice', text: `可导入 ${currentPlan.length} 行；${rowErrors.length} 行将跳过或需补充信息。文件仅在本机解析，只有确认的账单字段会发送到 JotLedger。` }));
    if (parsed.warnings.excluded || parsed.warnings.budgetFlag || parsed.warnings.split || parsed.warnings.books.size || parsed.warnings.missingTime) {
      preview.append(h('p', { class: 'small muted', text: `源文件信息提示：不计入收支 ${parsed.warnings.excluded} 行（已排除）；不计入预算 ${parsed.warnings.budgetFlag} 行（应用中没有对应的单笔标记）；分摊明细 ${parsed.warnings.split} 行；账本 ${parsed.warnings.books.size} 种（应用使用当前用户账本）；缺少时间 ${parsed.warnings.missingTime} 行（按 12:00 记录）。` }));
    }
    if (rowErrors.length) {
      const details = h('div', { class: 'small' });
      rowErrors.slice(0, 20).forEach((r) => details.append(h('div', { class: 'muted', text: `${r.sheet} 第 ${r.row_number} 行：${r.problem}` })));
      if (rowErrors.length > 20) details.append(h('div', { class: 'muted', text: `还有 ${rowErrors.length - 20} 行问题` }));
      preview.append(details);
    }
    const sample = currentPlan.slice(0, 12);
    if (sample.length) {
      const list = h('div', { class: 'card', style: 'padding:10px;margin-top:10px' });
      sample.forEach((r) => list.append(h('div', { class: 'row between small', style: 'padding:5px 0;border-bottom:1px solid var(--line)' },
        h('span', { class: 'muted', text: `${r.occurred_at.replace('T', ' ')} · ${r.kind === 'income' ? '收入' : r.kind === 'transfer' ? '转账' : '支出'}` }),
        h('span', { text: `${r.amount} ${r.currency}` }))));
      preview.append(list);
    }
  };

  const checkBtn = h('button', { class: 'btn secondary block', text: '检查映射与汇率', onclick: () => guard(async () => {
    checked = true;
    const currency = defaultCurrency.value.trim().toUpperCase();
    const ledgerBaseCurrency = curCode().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw new Error('默认币种请填写 3 位 ISO 代码，例如 CAD');
    const currencies = new Set();
    clear(rateBox);
    clear(transferAmountBox);
    toAmountInputs.clear();
    for (const source of usable) {
      if (source.kind === 'transfer') {
        const from = accountById.get(sourceAccountId(source.from_label));
        const to = accountById.get(sourceAccountId(source.to_label));
        if (from) currencies.add(from.currency);
        if (to && from && from.currency !== to.currency) {
          const amountKey = `${source.sheet_no}:${source.row_number}`;
          const input = h('input', { type: 'number', min: '0', step: '0.01', inputmode: 'decimal', placeholder: `${to.currency} 转入金额` });
          toAmountInputs.set(amountKey, input);
          transferAmountBox.append(field(`第 ${source.row_number} 行转入金额（${to.currency}）`, input));
        }
      } else {
        currencies.add(accountById.get(sourceAccountId(source.account_label))?.currency || currency);
      }
    }
    rateInputs.clear();
    lookupRates.clear();
    for (const cur of currencies) {
      if (cur === ledgerBaseCurrency) continue;
      let found = null;
      try {
        const result = await api(`/api/fx/rates?base=${encodeURIComponent(cur)}&symbols=${encodeURIComponent(ledgerBaseCurrency)}`);
        found = result.rates?.[ledgerBaseCurrency] || null;
      } catch { found = null; }
      lookupRates.set(cur, found);
      const input = h('input', { type: 'number', min: '0', step: '0.000001', inputmode: 'decimal', placeholder: `1 ${cur} = ? ${ledgerBaseCurrency}`, value: found && found.source !== 'fallback' ? String(found.rate) : '' });
      rateInputs.set(cur, input);
      rateBox.append(field(`${cur} → ${ledgerBaseCurrency} 汇率${found && found.source !== 'fallback' ? `（${found.source}${found.rate_date ? ` · ${found.rate_date}` : ''}）` : '（未查到，请手动填写）'}`, input));
    }
    const planned = makePlan();
    renderPreview(planned.rowErrors);
  }) });

  const importBtn = h('button', { class: 'btn block', text: '确认并导入', onclick: () => guard(async () => {
    if (!checked) { toast('请先检查映射与汇率'); return; }
    const planned = makePlan();
    renderPreview(planned.rowErrors);
    if (!currentPlan.length) throw new Error('没有可导入的有效行');
    if (!confirm(`确认导入 ${currentPlan.length} 行账单？重复行会自动跳过。`)) return;
    importBtn.disabled = true;
    clear(resultBox);
    let imported = 0, duplicates = 0;
    const errors = [];
    for (let i = 0; i < currentPlan.length; i += 50) {
      const batch = currentPlan.slice(i, i + 50);
      const result = await api('/api/import/spreadsheet', { method: 'POST', body: { transactions: batch } });
      imported += result.imported || 0;
      duplicates += result.duplicates || 0;
      errors.push(...(result.errors || []));
      resultBox.textContent = `处理中：${Math.min(i + batch.length, currentPlan.length)} / ${currentPlan.length}`;
    }
    clear(resultBox);
    resultBox.append(h('div', { class: errors.length ? 'notice' : 'notice ok', text: `完成：导入 ${imported} 行，重复跳过 ${duplicates} 行，失败 ${errors.length} 行。` }));
    errors.slice(0, 20).forEach((e) => resultBox.append(h('div', { class: 'small muted', text: `源文件第 ${e.row_number} 行：${e.error}` })));
    importBtn.disabled = false;
    if (!errors.length) toast(`已导入 ${imported} 行`);
  }) });

  defaultCurrency.addEventListener('input', markMappingsChanged);

  content.append(h('p', { class: 'small muted', text: `文件：${file.name} · ${rows.length} 行识别到。币种列缺失时，账户交易使用所选账户币种；未关联账户的交易使用下方默认币种。` }),
    field('未关联账户时的默认币种', defaultCurrency), accountBlock, categoryBlock, checkBtn, transferAmountBox, rateBox, preview, importBtn, resultBox);
  openDrawer('导入 Excel 账单', content);
}

function spreadsheetImportCard() {
  const input = h('input', { type: 'file', accept: '.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', class: 'hidden' });
  input.addEventListener('change', () => guard(async () => {
    const file = input.files?.[0];
    input.remove();
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.xlsx')) throw new Error('目前支持 .xlsx 文件');
    await startSpreadsheetImport(file);
  }));
  return h('div', { class: 'card' }, h('h2', { text: 'Excel 账单导入' }),
    h('p', { class: 'small muted', text: '支持收支账单和内部转账工作表。文件在本机预览，账户、分类、币种或汇率缺失时可在确认前补充；重复文件行会自动去重。' }),
    h('button', { class: 'btn secondary', text: '选择 .xlsx 文件', onclick: () => { document.body.append(input); input.click(); } }));
}

function stepUpMethodLabel(m) {
  return m === 'entra_mfa' ? 'Azure Entra 强制 SSO 二步验证' : m === 'passcode' ? '独立二步验证密码' : m;
}

function isStepUpActive(stepup) {
  if (!stepup || !stepup.stepup_active || !stepup.stepup_expires_at) return false;
  const exp = Date.parse(stepup.stepup_expires_at);
  return Number.isFinite(exp) && Date.now() < exp - 2000;
}

function stepUpCard(stepup) {
  const active = isStepUpActive(stepup);
  const enabledLabels = [];
  if (stepup.passcode_enabled) enabledLabels.push('独立密码');
  if (stepup.entra_mfa_enabled) enabledLabels.push('Azure Entra 强制 SSO MFA');
  const box = h('div', { class: 'card' }, h('h2', { text: '高危操作二步验证（Step-up Auth）' }),
    row('管理员策略', enabledLabels.length ? `已开启：${enabledLabels.join(' / ')}` : '未开启（高危清空使用固定口令确认）'));
  if (stepup.entra_mfa_configured && !stepup.entra_mfa_enabled) {
    box.append(h('div', { class: 'notice', text: '管理员已配置 STEPUP_ENTRA_MFA_ENABLED，但当前认证模式不是 Entra，Entra 强制二步验证未生效。' }));
  }
  if (!stepup.stepup_required) {
    box.append(h('p', { class: 'small muted', text: '管理员可通过环境变量 STEPUP_PASSCODE_ENABLED 与 STEPUP_ENTRA_MFA_ENABLED 独立开启或关闭两种验证方式。' }));
    return box;
  }
  box.append(row('当前验证状态', active
    ? `已通过（${stepUpMethodLabel(stepup.stepup_method)} · 有效期至 ${fmtUtc(stepup.stepup_expires_at)}）`
    : '未验证（清空数据、导入/导出数据库与保险库、创建/轮换 Token、修改 AI 密钥时触发）'));
  if (stepup.passcode_enabled) {
    box.append(row('个人二步密码', stepup.passcode_configured ? '已设置' : '未设置（请先配置）'));
    if (stepup.entra_mfa_enabled && !stepup.passcode_configured && !(active && stepup.stepup_method === 'entra_mfa')) {
      box.append(h('div', { class: 'notice', text: '当前已启用 Azure Entra 强制二步验证，首次设置个人二步密码前请先点击下方按钮完成一次 Entra 二步验证。' }));
    }
    const curPass = h('input', { type: 'password', autocomplete: 'current-password', placeholder: '当前二步验证密码' });
    const newPass = h('input', { type: 'password', autocomplete: 'new-password', placeholder: '至少 8 位密码' });
    const confirmPass = h('input', { type: 'password', autocomplete: 'new-password', placeholder: '再次输入新密码' });
    if (stepup.passcode_configured && !active) box.append(field('当前二步验证密码', curPass));
    box.append(field(stepup.passcode_configured ? '新二步验证密码' : '设置二步验证密码', newPass), field('确认新密码', confirmPass));
    const btnRow = h('div', { class: 'btnrow' },
      h('button', { class: 'btn', text: stepup.passcode_configured ? '更新密码' : '保存密码', onclick: () => guard(async () => {
        if (newPass.value.length < 8) throw new Error('二步验证密码至少 8 位');
        if (newPass.value !== confirmPass.value) throw new Error('两次输入的密码不一致');
        const stillActive = isStepUpActive(stepup);
        if (stepup.passcode_configured && !stillActive && !curPass.value) { render(); throw new Error('验证会话已过期，请输入当前二步验证密码'); }
        const body = { passcode: newPass.value };
        if (stepup.passcode_configured && !stillActive) body.current_passcode = curPass.value;
        try {
          await api('/api/settings/stepup/passcode', { method: 'PUT', body });
          toast('二步验证密码已保存'); render();
        } catch (e) {
          if (e.status === 403 && stillActive) { stepup.stepup_active = false; render(); }
          throw e;
        }
      }) }));
    if (stepup.passcode_configured) {
      btnRow.append(h('button', { class: 'btn secondary', text: '立即验证密码', onclick: () => {
        const vp = h('input', { type: 'password', autocomplete: 'current-password', placeholder: '输入二步验证密码' });
        openDrawer('二步验证', h('div', {}, field('二步验证密码', vp),
          h('button', { class: 'btn block', text: '验证并解锁高危操作', onclick: () => guard(async () => {
            await api('/api/auth/stepup/verify', { method: 'POST', body: { passcode: vp.value } });
            closeDrawer(); toast('二步验证已通过'); render();
          }) })));
      } }));
      btnRow.append(h('button', { class: 'btn danger', text: '清除密码', onclick: () => guard(async () => {
        if (!confirm('确定清除二步验证密码？')) return;
        const stillActive = isStepUpActive(stepup);
        if (!stillActive && !curPass.value) { render(); throw new Error('验证会话已过期，请输入当前二步验证密码'); }
        const body = !stillActive ? { current_passcode: curPass.value } : {};
        try {
          await api('/api/settings/stepup/passcode', { method: 'DELETE', body });
          toast('二步验证密码已清除'); render();
        } catch (e) {
          if (e.status === 403 && stillActive) { stepup.stepup_active = false; render(); }
          throw e;
        }
      }) }));
    }
    box.append(btnRow);
  }
  if (stepup.entra_mfa_enabled) {
    box.append(h('div', { class: 'btnrow', style: 'margin-top:8px' },
      h('a', { class: 'btn secondary', href: '/api/auth/stepup/entra?return_to=%2F%23%2Fsettings', text: '使用 Azure Entra 强制 SSO 二步验证' })));
  }
  return box;
}

async function withStepUp(stepup, actionLabel, runWithExtra) {
  if (!stepup || !stepup.stepup_required) return runWithExtra({});
  if (isStepUpActive(stepup)) {
    try { return await runWithExtra({}); }
    catch (e) {
      if (!(e instanceof ApiError && e.status === 403 && e.data && e.data.stepup_required)) throw e;
      stepup.stepup_active = false;
    }
  }
  if (stepup.passcode_enabled && !stepup.passcode_configured && !stepup.entra_mfa_enabled) {
    toast('请先在上方“高危操作二步验证”卡片中设置二步验证密码');
    return;
  }
  const content = h('div', {}, h('p', { class: 'small muted', text: `执行“${actionLabel}”前需要完成二步验证。` }));
  if (stepup.passcode_enabled && stepup.passcode_configured) {
    const passInput = h('input', { type: 'password', autocomplete: 'current-password', placeholder: '输入二步验证密码' });
    content.append(field('二步验证密码', passInput), h('button', { class: 'btn block', text: `验证并继续：${actionLabel}`, onclick: () => guard(async () => {
      if (!passInput.value) throw new Error('请输入二步验证密码');
      await runWithExtra({ stepup_passcode: passInput.value });
      closeDrawer();
    }) }));
  }
  if (stepup.entra_mfa_enabled) {
    content.append(h('a', { class: 'btn secondary block', style: 'margin-top:8px', href: '/api/auth/stepup/entra?return_to=%2F%23%2Fsettings', text: '前往 Azure Entra 强制 SSO 二步验证' }));
  }
  openDrawer('高危操作二步验证', content);
}

async function aiSettingsCards(view, stepup) {
  const { settings: s, usage } = await api('/api/settings/ai');
  const reload = () => render();

  // --- Card 1: key + models ---
  const keyStatus = s.has_user_key
    ? `个人 Key ${s.key_hint || ''} · ${s.key_encrypted ? '已加密存储 (AES-256-GCM)' : '明文存储（服务端未配置加密密钥）'}`
    : s.server_key_configured ? '使用服务端默认 Key' : '未配置 Key（使用规则解析）';
  const keyInput = h('input', { type: 'password', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder: s.has_user_key ? '输入新 Key 以轮换' : 'AIza… 粘贴你的 Gemini API Key' });
  const primary = modelPicker('主模型', s.primary_model, null);
  const backup = modelPicker('备用模型', s.fallback_model || '', '（不使用备用模型）');
  const testOut = h('div', {});
  view.append(h('div', { class: 'card' }, h('h2', { text: 'AI 密钥与模型配置' }),
    row('当前 Key', keyStatus),
    row('生效来源', { user: '个人 Key', server: '服务端默认 Key' }[s.key_source] || '无'),
    field('Gemini API Key（保存后不再显示明文）', keyInput),
    h('div', { class: 'btnrow' },
      h('button', { class: 'btn', text: s.has_user_key ? '轮换 Key' : '保存 Key', onclick: () => guard(async () => {
        const val = keyInput.value.trim();
        if (!val) { toast('请先输入 API Key'); return; }
        await withStepUp(stepup, s.has_user_key ? '轮换 AI Key' : '保存 AI Key', async (extra) => {
          await api('/api/settings/ai', { method: 'PUT', body: { gemini_api_key: val, ...extra } });
          toast('Key 已保存'); reload();
        });
      }) }),
      s.has_user_key ? h('button', { class: 'btn danger', text: '清除个人 Key', onclick: () => guard(async () => {
        if (!confirm('清除个人 Key？之后将使用服务端默认 Key（如有）。')) return;
        await withStepUp(stepup, '清除个人 AI Key', async (extra) => {
          await api('/api/settings/ai', { method: 'PUT', body: { clear_api_key: true, ...extra } });
          toast('已清除'); reload();
        });
      }) }) : null),
    h('div', { class: 'btnrow' }, h('button', { class: 'btn secondary', text: '测试连通性（不消耗额度）', onclick: () => guard(async () => {
      clear(testOut);
      const r = await api('/api/settings/ai/test', { method: 'POST' });
      testOut.append(h('div', { class: r.ok ? 'notice ok' : 'notice', text: `${r.message} [${r.model}${r.status ? ` · HTTP ${r.status}` : ''}]` }));
    }) })),
    testOut,
    primary.el, backup.el,
    h('button', { class: 'btn block', text: '保存模型选择', onclick: () => guard(async () => {
      await api('/api/settings/ai', { method: 'PUT', body: { primary_model: primary.get(), fallback_model: backup.get() } });
      toast('模型已保存'); reload();
    }) })));

  // --- Card 2: quota ---
  const pct = usage.max ? Math.min(100, Math.round((usage.used / usage.max) * 100)) : 100;
  const fill = h('i', {});
  fill.style.width = `${pct}%`;
  const qLimit = numInput(s.quota_limit, 1000000);
  const qAction = sel([['stop', '停止并提示超量'], ['fallback_model', '切换备用模型']], s.quota_action);
  const fbLimit = numInput(s.fallback_quota_limit, 1000000);
  const fbWrap = field('备用模型额度上限', fbLimit);
  const period = sel([['daily', '每日'], ['weekly', '每周'], ['monthly', '每月']], s.quota_reset_period);
  const hour = sel(Array.from({ length: 24 }, (_, i) => [i, `${String(i).padStart(2, '0')}:00`]), s.quota_reset_hour);
  const day = h('select', {});
  const dayWrap = field('刷新日', day);
  const tz = h('input', { value: s.quota_reset_tz, placeholder: 'America/Edmonton', autocapitalize: 'off', spellcheck: 'false' });
  const fillDay = (keep) => {
    clear(day);
    const weekly = period.value === 'weekly';
    const opts = weekly ? WEEKDAYS.map((t, i) => [i + 1, t]) : Array.from({ length: 28 }, (_, i) => [i + 1, `${i + 1} 日`]);
    const want = Math.min(keep, weekly ? 7 : 28);
    for (const [v, t] of opts) day.append(h('option', { value: v, text: t, selected: Number(v) === want }));
    dayWrap.classList.toggle('hidden', period.value === 'daily');
  };
  fillDay(s.quota_reset_day);
  period.addEventListener('change', () => fillDay(1));
  const syncAction = () => fbWrap.classList.toggle('hidden', qAction.value !== 'fallback_model');
  qAction.addEventListener('change', syncAction);
  syncAction();

  const hist = h('div', {});
  for (const p of usage.history || []) {
    hist.append(h('div', { class: 'row between small', style: 'margin-bottom:4px' },
      h('span', { class: 'muted ellipsis', text: p.period_key }),
      h('span', { text: `主 ${p.primary_used} · 备 ${p.fallback_used}${p.last_model ? ` · ${p.last_model}` : ''}` })));
  }
  if (!(usage.history || []).length) hist.append(h('p', { class: 'muted small', text: '暂无用量记录' }));

  view.append(h('div', { class: 'card' }, h('h2', { text: 'AI 额度与刷新轮换' }),
    h('div', { class: 'row between' }, h('span', { text: `本周期主模型 ${usage.used} / ${usage.max} 次` }), h('span', { class: 'muted small', text: `剩余 ${usage.remaining}` })),
    h('div', { class: 'bar' }, fill),
    usage.fallback_max ? h('div', { class: 'small muted', text: `备用模型 ${usage.fallback_used} / ${usage.fallback_max} 次` }) : null,
    h('div', { class: 'small muted', style: 'margin:6px 0 10px', text: `下次刷新：${new Date(usage.next_reset_at).toLocaleString()} · 周期 ${usage.period_key}` }),
    field('主模型额度上限（次/周期）', qLimit),
    field('超限后行为', qAction),
    fbWrap,
    field('刷新周期', period),
    dayWrap,
    field('刷新小时', hour),
    field('时区（IANA）', tz),
    h('button', { class: 'btn block', text: '保存额度设置', onclick: () => guard(async () => {
      await api('/api/settings/ai', { method: 'PUT', body: {
        quota_limit: Number(qLimit.value), quota_action: qAction.value, fallback_quota_limit: Number(fbLimit.value),
        quota_reset_period: period.value, quota_reset_hour: Number(hour.value),
        quota_reset_day: Number(day.value || 1), quota_reset_tz: tz.value.trim(),
      } });
      toast('额度设置已保存'); reload();
    }) }),
    h('h2', { style: 'margin-top:14px', text: '最近周期用量' }), hist,
    h('p', { class: 'small muted', text: '用量持久保存在数据库，重新部署不会清零。超额或失败时自动降级为规则解析，不会阻塞记账。' })));

  // --- Card 3: backup / vault ---
  const pass = h('input', { type: 'password', autocomplete: 'new-password', placeholder: '留空 = 明文导出（含 API Key）' });
  const withLedger = h('input', { type: 'checkbox' });
  view.append(spreadsheetImportCard(), h('div', { class: 'card' }, h('h2', { text: '数据导出与个人密钥保险库' }),
    h('h3', { class: 'small', text: '① 数据库备份（不含任何密钥）' }),
    h('p', { class: 'small muted', text: '账户、分类树、返现 / 积分、卡号识别项、账单、明细、小票指针、周期规则、预算与 AI 用量。小票图片文件本身在 R2，不在备份内。' }),
    h('div', { class: 'btnrow' },
      h('button', { class: 'btn secondary', text: '导出数据库', onclick: () => guard(async () => {
        await withStepUp(stepup, '导出数据库备份', async (extra) => {
          if (extra.stepup_passcode) {
            const v = await api('/api/auth/stepup/verify', { method: 'POST', body: { passcode: extra.stepup_passcode } });
            stepup.stepup_active = true;
            stepup.stepup_method = v.method || 'passcode';
            stepup.stepup_expires_at = v.expires_at;
          }
          await downloadFrom('/api/export/database', {}, 'jotledger-db.json');
          toast('已导出');
        });
      }) }),
      h('button', { class: 'btn secondary', text: '导入恢复', onclick: () => pickJsonFile(async (obj) => {
        const preview = await api('/api/import/database', { method: 'POST', body: { ...obj, preview: true } });
        const controls = new Map();
        const mappingBox = h('div', {}, h('p', { class: 'small muted', text: '账户可以映射到兼容的现有账户，或创建新账户。若目标账户已有交易，完整账本不能合并到该账户，请选择创建。' }));
        for (const source of preview.accounts) {
          const compatible = preview.existing_accounts.filter((target) => target.type === source.type && (target.currency === source.currency || target.is_multicurrency));
          const same = compatible.find((target) => target.id === source.id);
          const control = sel([['create', `＋ 创建新账户“${source.name}”`], ...compatible.map((target) => [target.id, `${target.name} · ${target.currency}${target.archived ? ' · 已归档' : ''}`])], same?.id || 'create');
          controls.set(source.id, control); mappingBox.append(field(`${source.name} · ${source.type} · ${source.currency}`, control));
        }
        openDrawer('数据库备份账户匹配', h('div', {}, mappingBox,
          h('button', { class: 'btn block', text: '确认导入数据库备份', onclick: () => guard(async () => {
            if (!confirm('导入会按你的账户选择恢复分类、奖励设置和账单；同 ID 记录会更新，不会删除已有数据。继续？')) return;
            const account_map = Object.fromEntries([...controls].map(([id, control]) => [id, control.value]));
            await withStepUp(stepup, '导入数据库备份', async (extra) => {
              const r = await api('/api/import/database', { method: 'POST', body: { ...obj, account_map, ...extra } });
              const imported = Object.values(r.imported).filter((n) => Number.isFinite(n)).reduce((a, b) => a + b, 0);
              const skipped = r.imported.skipped || {};
              toast(`已导入 ${imported} 行，跳过 ${Number(skipped.transactions || 0) + Number(skipped.receipts || 0)} 项`); closeDrawer(); render();
            });
          }) })));
      }) })),
    h('h3', { class: 'small', style: 'margin-top:16px', text: '② 个人数据与密钥保险库' }),
    h('p', { class: 'small muted', text: '始终包含个人资料、账户定义、卡号别名、奖励账户、返现设置与分类结构；勾选账本后再包含余额、交易及奖励事件。Token 仅导出元数据。设置密码后以 PBKDF2 + AES-256-GCM 加密。' }),
    field('保险库密码（导出加密 / 导入解密）', pass),
    h('label', { class: 'row small', style: 'margin-bottom:8px' }, withLedger, h('span', { text: '同时包含完整账本数据' })),
    h('div', { class: 'btnrow' },
      h('button', { class: 'btn secondary', text: '导出保险库', onclick: () => guard(async () => {
        const p = pass.value;
        if (!p && !confirm('未设置密码：文件将以明文保存你的 API Key。确定继续？')) return;
        if (p && p.length < 8) throw new Error('保险库密码至少 8 位');
        await withStepUp(stepup, '导出个人保险库', async (extra) => {
          // The passphrase never leaves the browser: fetch the plaintext vault over TLS, then encrypt locally.
          const vault = await api('/api/export/vault', { method: 'POST', body: { include_ledger: withLedger.checked, ...extra } });
          let out = vault;
          if (p) {
            if (!window.JotVault) throw new Error('加密模块未加载，请刷新页面后重试');
            out = await window.JotVault.encryptVaultClient({ exported_at: vault.exported_at, data: vault.data }, p);
          }
          const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(out)], { type: 'application/json' })), download: `jotledger-vault-${new Date().toISOString().slice(0, 10)}.json` });
          document.body.append(a); a.click(); a.remove();
          setTimeout(() => URL.revokeObjectURL(a.href), 10000);
          toast(p ? '已加密导出' : '已明文导出，请妥善保管');
        });
      }) }),
      h('button', { class: 'btn secondary', text: '导入恢复', onclick: () => pickJsonFile(async (picked) => {
        let obj = picked;
        if (picked && picked.encrypted === true) {
          if (!pass.value) throw new Error('该保险库已加密，请先填写保险库密码');
          if (!window.JotVault) throw new Error('加密模块未加载，请刷新页面后重试');
          try {
            const payload = await window.JotVault.decryptVaultClient(picked, pass.value);
            obj = { format: picked.format, encrypted: false, exported_at: payload.exported_at, data: payload.data };
          } catch { throw new Error('保险库密码错误或文件已损坏'); }
        }
        const preview = await api('/api/import/vault', { method: 'POST', body: { vault: obj, preview: true } });
        const mappingBox = h('div', {});
        const controls = new Map();
        if (preview.accounts.length) {
          mappingBox.append(h('p', { class: 'small muted', text: preview.include_ledger
            ? '完整账本恢复会覆盖所选同一账户的账本余额。已有独立交易历史的账户不允许合并；选“创建新账户”可保留原账本。'
            : '只恢复账户定义，不恢复导出时余额；新账户余额设为 0，现有账户余额保留。' }));
          for (const source of preview.accounts) {
            const compatible = preview.existing_accounts.filter((target) => target.type === source.type && (target.currency === source.currency || target.is_multicurrency));
            const same = compatible.find((target) => target.id === source.id);
            const control = sel([['create', `＋ 创建新账户“${source.name}”`], ...compatible.map((target) => [target.id, `${target.name} · ${target.currency}${target.archived ? ' · 已归档' : ''}`])], same?.id || 'create');
            controls.set(source.id, control);
            mappingBox.append(field(`${source.name} · ${source.type} · ${source.currency}`, control));
          }
        }
        openDrawer('保险库账户匹配', h('div', {}, mappingBox,
          h('button', { class: 'btn block', text: '确认恢复保险库', onclick: () => guard(async () => {
            if (!confirm('导入将恢复 AI 设置（含 Key）、个人资料、账户定义及可选账本数据。继续？')) return;
            const account_map = Object.fromEntries([...controls].map(([id, control]) => [id, control.value]));
            await withStepUp(stepup, '恢复个人保险库', async (extra) => {
              const result = await api('/api/import/vault', { method: 'POST', body: { vault: obj, account_map, ...extra } });
              toast(`保险库已恢复 · 账户 ${result.restored.accounts || result.restored.ledger?.accounts || 0}`); closeDrawer(); render();
            });
          }) })));
      }) }))));
}

function dangerCard(stepup) {
  const required = !!(stepup && stepup.stepup_required);
  const active = isStepUpActive(stepup);
  const confirmInput = h('input', { placeholder: '输入 DELETE_MY_DATA 以确认', autocomplete: 'off', autocapitalize: 'characters' });
  const stepupPassInput = h('input', { type: 'password', autocomplete: 'current-password', placeholder: '输入二步验证密码以确认' });
  const withAi = h('input', { type: 'checkbox' });
  const reseed = h('input', { type: 'checkbox', checked: true });
  const authEl = [];
  if (!required) {
    authEl.push(field('确认口令', confirmInput));
  } else if (active) {
    authEl.push(h('div', { class: 'notice ok', text: `二步验证已通过（${stepUpMethodLabel(stepup.stepup_method)} · 有效期至 ${fmtUtc(stepup.stepup_expires_at)}），无需重复输入口令。` }));
  } else {
    if (stepup.passcode_enabled && stepup.passcode_configured) {
      authEl.push(field('二步验证密码（替代固定口令）', stepupPassInput));
    } else if (stepup.passcode_enabled && !stepup.passcode_configured) {
      authEl.push(h('div', { class: 'notice', text: '请先在上方“高危操作二步验证”卡片中设置个人二步验证密码。' }));
    }
    if (stepup.entra_mfa_enabled) {
      authEl.push(h('div', { class: 'btnrow', style: 'margin-bottom:8px' },
        h('a', { class: 'btn secondary', href: '/api/auth/stepup/entra?return_to=%2F%23%2Fsettings', text: '使用 Azure Entra 强制 SSO 二步验证' })));
    }
  }
  return h('div', { class: 'card danger-zone' }, h('h2', { text: '危险区：清空账户数据' }),
    h('p', { class: 'small muted', text: '永久删除你的全部账户、交易、小票（含 R2 文件）、分类、预算、周期规则与奖励数据，且无法撤销。建议先导出备份。' }),
    ...authEl,
    h('label', { class: 'row small', style: 'margin-bottom:8px' }, withAi, h('span', { text: '同时清除 AI 设置与 AI 用量（含已保存的 Key）' })),
    h('label', { class: 'row small', style: 'margin-bottom:8px' }, reseed, h('span', { text: '清空后重新创建默认分类与默认账户' })),
    h('button', { class: 'btn danger block', text: '永久删除我的数据', onclick: () => guard(async () => {
      const baseBody = { include_ai_settings: withAi.checked, reseed_defaults: reseed.checked };
      if (!required) {
        if (confirmInput.value.trim() !== 'DELETE_MY_DATA') throw new Error('请先输入 DELETE_MY_DATA 确认');
        if (!confirm('最后确认：所有账本数据将被永久删除。继续？')) return;
        await api('/api/settings/wipe', { method: 'POST', body: { ...baseBody, confirm: 'DELETE_MY_DATA' } });
        OQ()?.clearOfflineQueue(); refreshQueueBanner();
        toast('数据已清空'); render();
        return;
      }
      if (isStepUpActive(stepup)) {
        if (!confirm('最后确认：所有账本数据将被永久删除。继续？')) return;
        await withStepUp(stepup, '永久删除我的数据', async (extra) => {
          await api('/api/settings/wipe', { method: 'POST', body: { ...baseBody, ...extra } });
          OQ()?.clearOfflineQueue(); refreshQueueBanner();
          toast('数据已清空'); render();
        });
        return;
      }
      if (stepup.passcode_enabled && stepup.passcode_configured && stepupPassInput.value) {
        if (!confirm('最后确认：所有账本数据将被永久删除。继续？')) return;
        await api('/api/settings/wipe', { method: 'POST', body: { ...baseBody, stepup_passcode: stepupPassInput.value } });
        OQ()?.clearOfflineQueue(); refreshQueueBanner();
        toast('数据已清空'); render();
        return;
      }
      await withStepUp(stepup, '永久删除我的数据', async (extra) => {
        if (!confirm('最后确认：所有账本数据将被永久删除。继续？')) return;
        await api('/api/settings/wipe', { method: 'POST', body: { ...baseBody, ...extra } });
        OQ()?.clearOfflineQueue(); refreshQueueBanner();
        toast('数据已清空'); render();
      });
    }) }));
}

function row(k, v) {
  return h('div', { class: 'row between', style: 'margin-bottom:6px' }, h('span', { class: 'muted', text: k }), h('span', { class: 'ellipsis', text: v || '-' }));
}

const STEPUP_ERRORS = {
  entra_cancelled: '已取消 Azure Entra 验证',
  invalid_state: '登录或验证状态已过期，请重试',
  identity_mismatch: '二步验证账号与当前登录账号不一致',
  stale_auth_time: '需要重新完成 Entra 登录验证（auth_time 已过期或缺失）',
  mfa_claim_missing: 'Entra ID Token 未包含 MFA 声明（请检查应用注册 amr 可选声明）',
  entra_stepup_disabled: '管理员未开启 Entra 强制二步验证',
  stepup_secret_missing: '服务端未配置签名密钥，无法完成二步验证',
};

// ---------- boot ----------
async function boot() {
  document.querySelectorAll('#tabbar button').forEach((b) => b.addEventListener('click', () => go(b.dataset.tab)));
  const qs = new URLSearchParams(location.search);
  const stepupErr = qs.get('stepup_error');
  if (stepupErr) {
    qs.delete('stepup_error');
    const clean = `${location.pathname}${qs.toString() ? `?${qs}` : ''}${location.hash}`;
    history.replaceState(null, '', clean);
  }
  try {
    S.me = await api('/api/auth/me');
    sessionStorage.removeItem('jotledger.reauth');
  } catch {
    toast('无法连接服务器，请检查网络后重试');
    return;
  }
  if (!S.me.authenticated) {
    OQ()?.setQueueUser(null);
    refreshQueueBanner();
    if (stepupErr) {
      toast(STEPUP_ERRORS[stepupErr] || `登录或二步验证失败（${stepupErr}）`);
      showLogin(S.me);
    } else if (S.me.auth_mode === 'entra' && S.me.login_url) {
      startEntraLogin(S.me.login_url);
    } else {
      showLogin(S.me);
    }
    return;
  }
  OQ()?.setQueueUser(S.me.user?.id || null);
  refreshQueueBanner();
  scheduleFlush();
  if (stepupErr) toast(STEPUP_ERRORS[stepupErr] || `二步验证失败（${stepupErr}）`);
  const initial = (location.hash || '').replace('#/', '');
  go(TITLES[initial] ? initial : 'overview');
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
}
boot();

let lastSessionCheck = 0;
async function revalidateSession() {
  if (document.hidden || Date.now() - lastSessionCheck < 30000) return;
  lastSessionCheck = Date.now();
  try {
    const state = await api('/api/auth/me');
    if (state.authenticated) {
      S.me = state;
      OQ()?.setQueueUser(S.me.user?.id || null);
      refreshQueueBanner();
      sessionStorage.removeItem('jotledger.reauth');
    }
  } catch (e) {
    if (e.status !== 401) toast(e.message || '连接中断，请重试');
  }
}
window.addEventListener('pageshow', revalidateSession);
document.addEventListener('visibilitychange', () => { if (!document.hidden) revalidateSession(); });
window.addEventListener('online', revalidateSession);
