/* Small, safe Markdown renderer for chat messages. Escapes all HTML first. */
(function () {
  'use strict';

  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const t = (k) => (window.I18n ? window.I18n.t(k) : k);
  const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

  function safeUrl(u) {
    const v = u.trim();
    return /^(https?:|mailto:)/i.test(v) ? v : null;
  }

  function inline(text) {
    const codes = [];
    let s = String(text).replace(/`([^`\n]+)`/g, (_m, c) => {
      codes.push(c);
      return `\u0000${codes.length - 1}\u0000`;
    });
    s = esc(s);
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, t, u) => {
      const url = safeUrl(u.replace(/&amp;/g, '&'));
      return url ? `<a href="${esc(url)}">${t}</a>` : m;
    });
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+[^\s<).,;:!?'"])/g, (_m, pre, u) => `${pre}<a href="${u}">${u}</a>`);
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>').replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*\w])\*([^*\s][^*\n]*?)\*(?![*\w])/g, '$1<em>$2</em>');
    s = s.replace(/(^|[^_\w])_([^_\s][^_\n]*?)_(?![_\w])/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    s = s.replace(/\u0000(\d+)\u0000/g, (_m, i) => `<code>${esc(codes[Number(i)])}</code>`);
    return s;
  }

  function listItem(text) {
    const task = text.match(/^\[([ xX])\]\s+(.*)$/);
    if (task) return `<li class="task"><span class="check">${task[1] === ' ' ? '☐' : '☑'}</span> ${inline(task[2])}</li>`;
    return `<li>${inline(text)}</li>`;
  }

  function parseList(lines, start) {
    const first = lines[start].match(LIST_RE);
    const base = first[1].replace(/\t/g, '  ').length;
    const ordered = /\d/.test(first[2]);
    const startNum = ordered ? parseInt(first[2], 10) : 1;
    let html = ordered ? `<ol${startNum !== 1 ? ` start="${startNum}"` : ''}>` : '<ul>';
    let i = start;
    while (i < lines.length) {
      const line = lines[i];
      const m = line.match(LIST_RE);
      if (!m) {
        if (!line.trim()) {
          const next = lines[i + 1];
          const nm = next && next.match(LIST_RE);
          if (nm && nm[1].replace(/\t/g, '  ').length >= base) {
            i++;
            continue;
          }
          break;
        }
        if (/^\s{2,}\S/.test(line) && html.endsWith('</li>')) {
          html = `${html.slice(0, -5)}<br>${inline(line.trim())}</li>`;
          i++;
          continue;
        }
        break;
      }
      const indent = m[1].replace(/\t/g, '  ').length;
      if (indent < base) break;
      if (indent > base) {
        const sub = parseList(lines, i);
        html = html.endsWith('</li>') ? `${html.slice(0, -5)}${sub.html}</li>` : html + sub.html;
        i = sub.next;
        continue;
      }
      html += listItem(m[3]);
      i++;
    }
    html += ordered ? '</ol>' : '</ul>';
    return { html, next: i };
  }

  function render(src) {
    const lines = String(src || '').replace(/\r\n/g, '\n').split('\n');
    let html = '';
    let para = [];
    const flush = () => {
      if (para.length) {
        html += `<p>${para.map(inline).join('<br>')}</p>`;
        para = [];
      }
    };
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const fence = line.match(/^\s*(```|~~~)\s*([\w+#.-]*)/);
      if (fence) {
        flush();
        const marker = fence[1];
        const lang = fence[2] || '';
        const buf = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith(marker)) buf.push(lines[i++]);
        i++;
        html +=
          `<div class="code-block"><div class="code-head"><span>${esc(lang || t('kode'))}</span>` +
          `<button class="copy-btn" type="button">${t('Salin')}</button></div><pre><code>${esc(buf.join('\n'))}</code></pre></div>`;
        continue;
      }
      if (!line.trim()) {
        flush();
        i++;
        continue;
      }
      const hm = line.match(/^(#{1,6})\s+(.*)$/);
      if (hm) {
        flush();
        html += `<h${hm[1].length}>${inline(hm[2])}</h${hm[1].length}>`;
        i++;
        continue;
      }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
        flush();
        html += '<hr>';
        i++;
        continue;
      }
      if (/^\s*>/.test(line)) {
        flush();
        const buf = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ''));
        html += `<blockquote>${render(buf.join('\n'))}</blockquote>`;
        continue;
      }
      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {
        flush();
        const row = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
        const head = row(line);
        i += 2;
        const body = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) body.push(row(lines[i++]));
        html +=
          `<div class="table-wrap"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead>` +
          `<tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
        continue;
      }
      if (LIST_RE.test(line)) {
        flush();
        const l = parseList(lines, i);
        html += l.html;
        i = l.next;
        continue;
      }
      para.push(line);
      i++;
    }
    flush();
    return html;
  }

  window.Markdown = { render, escape: esc };
})();
