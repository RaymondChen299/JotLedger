/* Minimal, dependency-free XLSX reader for the ledger import flow. */
'use strict';

(() => {
  const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const MAX_FILE_BYTES = 25 * 1024 * 1024;
  const MAX_UNPACKED_BYTES = 100 * 1024 * 1024;

  function fail(message) { throw new Error(message); }

  function xml(text, label) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.querySelector('parsererror')) fail(`${label} XML 格式无效`);
    return doc;
  }

  function child(node, name, namespace = MAIN) {
    return node ? node.getElementsByTagNameNS(namespace, name)[0] || null : null;
  }

  function children(node, name, namespace = MAIN) {
    return node ? Array.from(node.getElementsByTagNameNS(namespace, name)) : [];
  }

  function colIndex(ref) {
    const letters = /^([A-Z]+)/i.exec(ref || '')?.[1] || '';
    let n = 0;
    for (const ch of letters.toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64;
    return Math.max(0, n - 1);
  }

  async function unzip(file) {
    if (file.size > MAX_FILE_BYTES) fail('Excel 文件过大（最多 25 MB）');
    const buffer = await file.arrayBuffer();
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    let end = -1;
    for (let p = Math.max(0, bytes.length - 65557); p <= bytes.length - 22; p++) {
      if (view.getUint32(p, true) === 0x06054b50) end = p;
    }
    if (end < 0) fail('不是有效的 XLSX/ZIP 文件');
    const count = view.getUint16(end + 10, true);
    const directoryOffset = view.getUint32(end + 16, true);
    if (count > 10000) fail('Excel 文件包含过多内部文件');

    const files = new Map();
    let offset = directoryOffset;
    let unpackedTotal = 0;
    for (let i = 0; i < count; i++) {
      if (view.getUint32(offset, true) !== 0x02014b50) fail('Excel 文件目录损坏');
      const flags = view.getUint16(offset + 8, true);
      const method = view.getUint16(offset + 10, true);
      const compressedSize = view.getUint32(offset + 20, true);
      const uncompressedSize = view.getUint32(offset + 24, true);
      const nameLength = view.getUint16(offset + 28, true);
      const extraLength = view.getUint16(offset + 30, true);
      const commentLength = view.getUint16(offset + 32, true);
      const localOffset = view.getUint32(offset + 42, true);
      const name = new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
      offset += 46 + nameLength + extraLength + commentLength;
      if (!name || name.endsWith('/')) continue;
      if (flags & 1) fail('带密码的 Excel 文件无法导入');
      unpackedTotal += uncompressedSize;
      if (unpackedTotal > MAX_UNPACKED_BYTES) fail('Excel 解压后的内容过大');
      if (view.getUint32(localOffset, true) !== 0x04034b50) fail('Excel 文件数据损坏');
      const localNameLength = view.getUint16(localOffset + 26, true);
      const localExtraLength = view.getUint16(localOffset + 28, true);
      const start = localOffset + 30 + localNameLength + localExtraLength;
      const compressed = bytes.subarray(start, start + compressedSize);
      let content;
      if (method === 0) content = compressed.slice();
      else if (method === 8) {
        if (typeof DecompressionStream === 'undefined') fail('当前浏览器不支持读取 XLSX；请在较新的 Safari、Chrome 或 Edge 中打开');
        try {
          const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
          content = new Uint8Array(await new Response(stream).arrayBuffer());
        } catch {
          fail('Excel 压缩格式无法读取；请在较新的浏览器中重试');
        }
      } else fail(`暂不支持 Excel 压缩方式 ${method}`);
      files.set(name.replace(/^\//, ''), content);
    }
    return files;
  }

  function resolvePath(base, target) {
    const parts = target.startsWith('/') ? [] : base.split('/').slice(0, -1);
    for (const part of target.replace(/^\//, '').split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') parts.pop(); else parts.push(part);
    }
    return parts.join('/');
  }

  function localDateTime(serial, datePart, timePart) {
    const whole = Math.floor(serial);
    const ms = Math.round((serial - whole) * 86400000);
    const d = new Date(Date.UTC(1899, 11, 30) + whole * 86400000);
    const date = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    const seconds = Math.floor(ms / 1000);
    const time = `${String(Math.floor(seconds / 3600) % 24).padStart(2, '0')}:${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
    if (datePart && timePart) return `${date}T${time}`;
    return datePart ? date : time;
  }

  function dateStyles(files) {
    const bytes = files.get('xl/styles.xml');
    const out = new Map();
    if (!bytes) return out;
    const doc = xml(new TextDecoder().decode(bytes), 'styles');
    const custom = new Map(children(child(doc, 'numFmts'), 'numFmt').map((n) => [Number(n.getAttribute('numFmtId')), n.getAttribute('formatCode') || '']));
    const builtins = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);
    const xfs = children(child(doc, 'cellXfs'), 'xf');
    xfs.forEach((xf, index) => {
      const id = Number(xf.getAttribute('numFmtId'));
      const fmt = custom.get(id) || '';
      const clean = fmt.replace(/"[^"]*"|\\./g, '').toLowerCase();
      if (builtins.has(id) || /[ymdhs]/i.test(clean)) {
        out.set(index, { date: /[yd]/i.test(clean) || (builtins.has(id) && (id <= 17 || id === 22)), time: /[hs]/i.test(clean) || (builtins.has(id) && id >= 18) });
      }
    });
    return out;
  }

  function cellValue(cell, shared, dates) {
    const type = cell.getAttribute('t');
    if (type === 'inlineStr') return children(child(cell, 'is'), 't').map((n) => n.textContent || '').join('');
    const value = child(cell, 'v')?.textContent ?? '';
    if (type === 's') return shared[Number(value)] ?? '';
    if (type === 'b') return value === '1';
    if (type === 'str' || type === 'e') return value;
    if (value === '') return '';
    const number = Number(value);
    if (!Number.isFinite(number)) return value;
    const dateStyle = dates.get(Number(cell.getAttribute('s') || 0));
    if (dateStyle) {
      return localDateTime(number, dateStyle.date, dateStyle.time);
    }
    return number;
  }

  async function read(file) {
    const files = await unzip(file);
    const workbookBytes = files.get('xl/workbook.xml');
    const relBytes = files.get('xl/_rels/workbook.xml.rels');
    if (!workbookBytes || !relBytes) fail('文件里没有可读取的 Excel 工作簿');
    const workbook = xml(new TextDecoder().decode(workbookBytes), 'workbook');
    const relDoc = xml(new TextDecoder().decode(relBytes), 'relationships');
    const rels = new Map(children(relDoc, 'Relationship', PACKAGE_REL).map((r) => [r.getAttribute('Id'), r.getAttribute('Target')]));
    const sharedBytes = files.get('xl/sharedStrings.xml');
    const shared = sharedBytes
      ? children(xml(new TextDecoder().decode(sharedBytes), 'shared strings'), 'si').map((si) => children(si, 't').map((t) => t.textContent || '').join(''))
      : [];
    const dates = dateStyles(files);
    const sheets = [];
    for (const sheet of children(workbook, 'sheet')) {
      const target = rels.get(sheet.getAttributeNS(REL, 'id'));
      if (!target) continue;
      const path = resolvePath('xl/workbook.xml', target);
      const bytes = files.get(path);
      if (!bytes) continue;
      const doc = xml(new TextDecoder().decode(bytes), `sheet ${sheet.getAttribute('name')}`);
      const data = child(doc, 'sheetData');
      const rows = [];
      for (const row of children(data, 'row')) {
        const cells = [];
        for (const cell of children(row, 'c')) cells[colIndex(cell.getAttribute('r'))] = cellValue(cell, shared, dates);
        cells._rowNumber = Number(row.getAttribute('r')) || rows.length + 1;
        rows.push(cells);
      }
      sheets.push({ name: sheet.getAttribute('name') || '', rows });
    }
    if (!sheets.length) fail('工作簿中没有可读取的工作表');
    return sheets;
  }

  window.JotLedgerXlsx = { read };
})();
