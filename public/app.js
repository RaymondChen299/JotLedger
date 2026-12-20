/* 记个账 JotLedger — iOS-first PWA. Vanilla JS, no build step.
   Security: all dynamic content is inserted via textContent / DOM APIs (never innerHTML). */
'use strict';

const S = {
  me: null,
  accounts: [],
  categories: [],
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
  const opts = { method, credentials: 'same-origin', headers: {} };
  if (form) opts.body = form;
  else if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(path, opts);
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  if (res.status === 401) {
    showLogin(data);
    throw new ApiError('未登录', 401, data);
  }
  if (!res.ok) throw new ApiError((data && data.error) || res.statusText, res.status, data);
  return data;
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
      : h('p', { class: 'muted', text: '需要通过 Cloudflare Access 登录，或检查 API Token / 认证配置。' })));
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
    ...S.categories.filter((c) => !kind || c.kind === kind).map((c) => [c.id, `${c.icon || ''} ${c.name}`.trim()])];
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
  const [a, c] = await Promise.all([api('/api/accounts'), api('/api/categories')]);
  S.accounts = a.accounts;
  S.categories = c.categories;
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
  view.append(catCard);

  // budgets
  if (sum.budgets.length) {
    const b = h('div', { class: 'card' }, h('h2', { text: '本月预算' }));
    for (const x of sum.budgets) {
      const name = x.category_id ? (S.categories.find((c) => c.id === x.category_id) || {}).name || '分类' : '总预算';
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
function txRow(t) {
  const sign = t.kind === 'income' ? '+' : '-';
  return h('div', { class: 'item', onclick: () => openTxDrawer(t.id) },
    h('div', { class: 'ico', text: t.category_icon || (t.kind === 'income' ? '💰' : '🧾') }),
    h('div', { class: 'grow' },
      h('div', { class: 'ellipsis' }, t.merchant,
        t.status === 'pending' ? h('span', { class: 'badge', text: '待确认' }) : null,
        t.receipt_count ? h('span', { class: 'badge gray', text: '📎' }) : null),
      h('div', { class: 'small muted ellipsis', text: [t.occurred_at.slice(5, 16).replace('T', ' '), t.category_name, t.account_name].filter(Boolean).join(' · ') })),
    h('div', { class: `amt ${t.kind === 'income' ? 'income' : 'expense'}`, text: `${sign}${money(t.amount_cents, t.currency)}` }));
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
      return api('/api/ingest', { method: 'POST', body: { text: ta.value.trim(), source: 'pwa_text', idempotency_key: S.idem, ...extras.values() } });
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
        return api('/api/ingest', { method: 'POST', body: payload });
      }
      const r = await api('/api/transactions', { method: 'POST', body: payload });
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

  const search = h('input', { type: 'search', placeholder: '搜索商户 / 备注 / 标签', value: S.q });
  let debounce;
  search.addEventListener('input', () => { clearTimeout(debounce); debounce = setTimeout(() => { S.q = search.value.trim(); reload(); }, 300); });
  const month = h('input', { type: 'month', value: S.billsMonth });
  month.addEventListener('change', () => { S.billsMonth = month.value || monthOf(new Date()); reload(); });
  const csv = h('a', { class: 'btn secondary small', href: `/api/export/csv?month=${S.billsMonth}`, download: '', text: '导出 CSV' });

  async function loadPage() {
    const qs = new URLSearchParams({ month: S.billsMonth, limit: PAGE, offset });
    if (S.q) qs.set('q', S.q);
    const r = await api(`/api/transactions?${qs}`);
    let box = list.lastElementChild && list.lastElementChild.classList.contains('list') ? list.lastElementChild : null;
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
    more.classList.toggle('hidden', offset >= r.total);
    if (r.total === 0) list.append(h('div', { class: 'card muted', text: '没有符合条件的记录' }));
  }
  async function reload() {
    clear(list); offset = 0; lastDay = null;
    csv.setAttribute('href', `/api/export/csv?month=${S.billsMonth}`);
    await guard(loadPage);
  }
  more.addEventListener('click', () => guard(loadPage));
  view.append(h('div', { class: 'card' },
    h('div', { class: 'grid2' }, field('月份', month), field('搜索', search)),
    h('div', { class: 'row between' }, h('span', { class: 'small muted', text: '点击条目可编辑 / 删除' }), csv)),
  list, more);
  await loadPage();
}

async function openTxDrawer(id) {
  await guard(async () => {
    if (!S.accounts.length) await loadRefs();
    const { transaction: t } = await api(`/api/transactions/${id}`);
    const F = {};
    const mk = (n, el) => { F[n] = el; return el; };
    const items = itemsEditor(t.items);
    const wrap = h('div', {},
      h('div', { class: 'grid2' },
        field('类型', mk('kind', sel([['expense', '支出'], ['income', '收入']], t.kind))),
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
      field('日期时间', mk('occurred_at', h('input', { type: 'datetime-local', value: toLocalInput(t.occurred_at) }))),
      field('支付方式', mk('payment_method', h('input', { value: t.payment_method || '' }))),
      field('标签', mk('tags', h('input', { value: (t.tags || []).join(' ') }))),
      field('备注', mk('description', h('input', { value: t.description || '', maxlength: 500 }))),
      h('details', { class: 'more', open: t.items.length > 0 }, h('summary', { text: '商品明细' }), items.el),
      receiptsBlock(t),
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
    accBox.append(h('div', { class: 'item', onclick: () => openAccountDrawer(a) },
      h('div', { class: 'ico', text: a.type === 'credit' ? '💳' : a.type === 'cash' ? '💵' : '🏦' }),
      h('div', { class: 'grow' },
        h('div', { class: 'ellipsis' }, a.name, a.is_default ? h('span', { class: 'badge gray', text: '默认' }) : null),
        h('div', { class: 'small muted', text: [a.institution, a.last4 ? `尾号 ${a.last4}` : null, a.currency, a.type === 'credit' && a.billing_day ? `账单日 ${a.billing_day}` : null].filter(Boolean).join(' · ') })),
      h('div', { class: 'amt', text: money(a.balance_cents, a.currency) })));
  }
  view.append(sectionHead('银行卡 / 账户', '＋ 添加', () => openAccountDrawer(null)), accBox);

  // categories
  const chips = h('div', { class: 'chips' });
  for (const c of S.categories) chips.append(h('span', { class: 'chip', text: `${c.icon || ''} ${c.name}${c.kind === 'income' ? ' (收入)' : ''}`, onclick: () => openCategoryDrawer(c) }));
  view.append(sectionHead('分类', '＋ 添加', () => openCategoryDrawer(null)), h('div', { class: 'card' }, chips));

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
function sectionHead(title, btnText, onclick) {
  return h('div', { class: 'daylabel' }, h('span', { text: title }), h('a', { href: '#', text: btnText, onclick: (e) => { e.preventDefault(); onclick(); } }));
}

function openAccountDrawer(a) {
  const F = {};
  const mk = (n, el) => { F[n] = el; return el; };
  const w = h('div', {},
    field('名称', mk('name', h('input', { value: a ? a.name : '', maxlength: 60, placeholder: '例如：RBC Visa' }))),
    h('div', { class: 'grid2' },
      field('类型', mk('type', sel(ACCOUNT_TYPES, a ? a.type : 'credit'))),
      field('币种', mk('currency', h('input', { value: a ? a.currency : curCode(), maxlength: 3, autocapitalize: 'characters' })))),
    h('div', { class: 'grid2' },
      field('银行 / 机构', mk('institution', h('input', { value: a ? a.institution || '' : '' }))),
      field('卡号后四位', mk('last4', h('input', { value: a ? a.last4 || '' : '', inputmode: 'numeric', maxlength: 4 })))),
    h('div', { class: 'grid2' },
      field('信用额度', mk('credit_limit', h('input', { inputmode: 'decimal', value: a ? cents2input(a.credit_limit_cents) : '' }))),
      field('账单日 (1-31)', mk('billing_day', h('input', { inputmode: 'numeric', value: a && a.billing_day ? a.billing_day : '' })))),
    field('当前余额（信用卡欠款为负数）', mk('balance', h('input', { inputmode: 'decimal', value: a ? cents2input(a.balance_cents) : '0.00' }))),
    h('label', { class: 'row field' }, mk('is_default', h('input', { type: 'checkbox', checked: a && a.is_default })), h('span', { text: '设为默认账户' })),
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
          is_default: F.is_default.checked,
        };
        await api(a ? `/api/accounts/${a.id}` : '/api/accounts', { method: a ? 'PUT' : 'POST', body });
        closeDrawer(); toast('已保存'); render();
      }) })));
  openDrawer(a ? '编辑账户' : '添加账户', w);
}

function openCategoryDrawer(c) {
  const F = {};
  const mk = (n, el) => { F[n] = el; return el; };
  const w = h('div', {},
    field('名称', mk('name', h('input', { value: c ? c.name : '', maxlength: 40 }))),
    h('div', { class: 'grid2' },
      field('英文名（可选，便于 AI 匹配）', mk('name_en', h('input', { value: c ? c.name_en || '' : '' }))),
      field('类型', mk('kind', sel([['expense', '支出'], ['income', '收入']], c ? c.kind : 'expense')))),
    h('div', { class: 'grid2' },
      field('图标 (emoji)', mk('icon', h('input', { value: c ? c.icon || '' : '', maxlength: 4 }))),
      field('颜色 (#RRGGBB)', mk('color', h('input', { value: c ? c.color || '' : '', maxlength: 7 })))),
    h('div', { class: 'btnrow' },
      c ? h('button', { class: 'btn danger', text: '删除', onclick: () => guard(async () => {
        if (!confirm('删除该分类？相关账单将变为“未分类”。')) return;
        await api(`/api/categories/${c.id}`, { method: 'DELETE' }); closeDrawer(); render();
      }) }) : null,
      h('button', { class: 'btn', text: '保存', onclick: () => guard(async () => {
        const body = Object.fromEntries(Object.entries(F).map(([k, el]) => [k, el.value.trim()]));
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
  const tokens = await api('/api/tokens');
  const me = S.me;
  const u = me.user || {};
  view.append(h('div', { class: 'card' }, h('h2', { text: '账号与认证' }),
    row('认证模式', MODE_LABEL[me.auth_mode] || me.auth_mode),
    row('当前用户', u.email || u.display_name || u.id),
    row('默认币种 / 时区', `${u.default_currency} · ${u.timezone}`),
    me.auth_mode === 'entra'
      ? h('div', { class: 'btnrow' }, h('button', { class: 'btn secondary', text: '退出登录', onclick: async () => {
        await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }); location.reload();
      } }))
      : null,
    me.auth_mode === 'single'
      ? h('div', { class: 'notice', text: '单人模式没有登录页：请确保部署地址保密，或在前面加 Cloudflare Access / 改用 Entra 模式。' })
      : null));

  await aiSettingsCards(view);

  const tokBox = h('div', { class: 'card' }, h('h2', { text: 'iOS 快捷指令 API Token' }),
    h('p', { class: 'small muted', text: `接口：POST ${location.origin}/api/ingest · Header: Authorization: Bearer <Token>` }));
  const reveal = h('div', {});
  const active = tokens.tokens.filter((t) => !t.revoked_at);
  for (const t of active) {
    tokBox.append(h('div', { class: 'row between', style: 'margin-bottom:8px' },
      h('div', { class: 'grow' }, h('div', { text: t.name }), h('div', { class: 'small muted', text: `创建 ${t.created_at.slice(0, 10)} · ${t.last_used_at ? `最近使用 ${t.last_used_at.slice(0, 10)}` : '未使用'}` })),
      h('button', { class: 'btn small danger', text: '吊销', onclick: () => guard(async () => {
        if (!confirm(`吊销 “${t.name}”？使用它的快捷指令将失效。`)) return;
        await api(`/api/tokens/${t.id}`, { method: 'DELETE' }); render();
      }) })));
  }
  if (!active.length) tokBox.append(h('p', { class: 'muted small', text: '暂无 Token' }));
  const nameInput = h('input', { placeholder: 'Token 名称，如 Apple Pay 快捷指令', maxlength: 60 });
  tokBox.append(field('新建 Token', nameInput), h('button', { class: 'btn block', text: '创建 Token', onclick: () => guard(async () => {
    const r = await api('/api/tokens', { method: 'POST', body: { name: nameInput.value.trim() || 'iOS Shortcut' } });
    clear(reveal);
    reveal.append(h('div', { class: 'notice', text: '请立即复制保存，之后将无法再次查看：' }),
      h('div', { class: 'token', text: r.token }),
      h('button', { class: 'btn secondary block', text: '复制', onclick: async () => {
        try { await navigator.clipboard.writeText(r.token); toast('已复制'); } catch { toast('复制失败，请长按选择复制'); }
      } }));
  }) }), reveal);
  view.append(tokBox);
  view.append(h('p', { class: 'small muted', text: '记个账 JotLedger · 金额以整数分存储 · 数据仅属于你自己' }));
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
    throw new Error((d && d.error) || res.statusText);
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

async function aiSettingsCards(view) {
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
        if (!keyInput.value.trim()) { toast('请先输入 API Key'); return; }
        await api('/api/settings/ai', { method: 'PUT', body: { gemini_api_key: keyInput.value.trim() } });
        toast('Key 已保存'); reload();
      }) }),
      s.has_user_key ? h('button', { class: 'btn danger', text: '清除个人 Key', onclick: () => guard(async () => {
        if (!confirm('清除个人 Key？之后将使用服务端默认 Key（如有）。')) return;
        await api('/api/settings/ai', { method: 'PUT', body: { clear_api_key: true } });
        toast('已清除'); reload();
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
  view.append(h('div', { class: 'card' }, h('h2', { text: '数据导出与个人密钥保险库' }),
    h('h3', { class: 'small', text: '① 数据库备份（不含任何密钥）' }),
    h('p', { class: 'small muted', text: '账户、分类、账单、明细、小票指针、周期规则、预算与 AI 用量。小票图片文件本身在 R2，不在备份内。' }),
    h('div', { class: 'btnrow' },
      h('button', { class: 'btn secondary', text: '导出数据库', onclick: () => guard(async () => {
        await downloadFrom('/api/export/database', {}, 'jotledger-db.json'); toast('已导出');
      }) }),
      h('button', { class: 'btn secondary', text: '导入恢复', onclick: () => pickJsonFile(async (obj) => {
        if (!confirm('导入将按 ID 写入/覆盖你自己的同 ID 数据（不会删除现有数据）。继续？')) return;
        const r = await api('/api/import/database', { method: 'POST', body: obj });
        toast(`已导入 ${Object.values(r.imported).reduce((a, b) => a + b, 0)} 行`); render();
      }) })),
    h('h3', { class: 'small', style: 'margin-top:16px', text: '② 个人数据与密钥保险库' }),
    h('p', { class: 'small muted', text: '包含个人资料、AI 设置与 API Key、Token 元数据（Token 明文无法找回）。设置密码后以 PBKDF2 + AES-256-GCM 加密。' }),
    field('保险库密码（导出加密 / 导入解密）', pass),
    h('label', { class: 'row small', style: 'margin-bottom:8px' }, withLedger, h('span', { text: '同时包含完整账本数据' })),
    h('div', { class: 'btnrow' },
      h('button', { class: 'btn secondary', text: '导出保险库', onclick: () => guard(async () => {
        const p = pass.value;
        if (!p && !confirm('未设置密码：文件将以明文保存你的 API Key。确定继续？')) return;
        await downloadFrom('/api/export/personal-vault', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ passphrase: p, include_ledger: withLedger.checked }),
        }, 'jotledger-vault.json');
        toast(p ? '已加密导出' : '已明文导出，请妥善保管');
      }) }),
      h('button', { class: 'btn secondary', text: '导入恢复', onclick: () => pickJsonFile(async (obj) => {
        if (!confirm('导入将恢复 AI 设置（含 Key）、个人资料及可选账本数据。继续？')) return;
        await api('/api/import/personal-vault', { method: 'POST', body: { vault: obj, passphrase: pass.value } });
        toast('保险库已恢复'); render();
      }) }))));
}

function row(k, v) {
  return h('div', { class: 'row between', style: 'margin-bottom:6px' }, h('span', { class: 'muted', text: k }), h('span', { class: 'ellipsis', text: v || '-' }));
}

// ---------- boot ----------
async function boot() {
  document.querySelectorAll('#tabbar button').forEach((b) => b.addEventListener('click', () => go(b.dataset.tab)));
  try {
    const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
    S.me = await res.json();
  } catch {
    toast('无法连接服务器');
    return;
  }
  if (!S.me.authenticated) { showLogin(S.me); return; }
  const initial = (location.hash || '').replace('#/', '');
  go(TITLES[initial] ? initial : 'overview');
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
}
boot();
