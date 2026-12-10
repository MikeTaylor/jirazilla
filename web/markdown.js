// Converts Markdown, as typed into Jirazilla, into Atlassian Document Format
// (ADF), the JSON document tree that Jira's REST API version 3 takes for
// comments and other rich text. Jira's API accepts no Markdown itself.
//
// marked (https://marked.js.org/, web/marked.esm.js, MIT licence) parses the
// Markdown into tokens, which are turned into ADF nodes here. Line breaks
// are kept as typed, as in GitHub comments. Things ADF cannot hold in a
// given place, such as a heading inside a list, appear as their literal
// Markdown text instead.

import { marked } from './marked.esm.js';

// Mentions arrive as a map from the "@Display Name" labels in the text to
// account IDs. They are swapped for placeholders before parsing, so that
// names are not mistaken for Markdown (e.g. "@Ann_Smith_"), and become ADF
// mention nodes afterwards.
const PLACEHOLDER = /\uE000(\d+)\uE001/g;

export function markdownToADF(text, mentions = new Map()) {
  const people = [];
  // Longest names first, so that "@Ann Smithers" is not taken for
  // "@Ann Smith" followed by "ers".
  for (const label of [...mentions.keys()].sort((a, b) => b.length - a.length)) {
    text = text.split(label).join(`\uE000${people.length}\uE001`);
    people.push({ label, id: mentions.get(label) });
  }
  const restore = (s) => s.replace(PLACEHOLDER, (_, i) => people[i].label);

  // Plain text, with mention nodes where the placeholders are. Inside code,
  // where ADF allows no mentions, the names are restored as text.
  function textNodes(s, marks, inCode = false) {
    if (inCode) s = restore(s);
    const nodes = [];
    s.split(PLACEHOLDER).forEach((part, i) => {
      if (i % 2) nodes.push({ type: 'mention', attrs: { id: people[part].id, text: people[part].label } });
      else if (part) nodes.push({ type: 'text', text: part, ...(marks.length ? { marks } : {}) });
    });
    return nodes;
  }

  const withMark = (marks, mark) => (marks.some((m) => m.type === mark.type) ? marks : [...marks, mark]);

  function inline(tokens = [], marks = []) {
    return mergeText(tokens.flatMap((t) => {
      switch (t.type) {
        case 'text':
          return t.tokens ? inline(t.tokens, marks) : textNodes(t.text, marks);
        case 'escape':
        case 'html':
          return textNodes(t.text, marks);
        case 'strong':
          return inline(t.tokens, withMark(marks, { type: 'strong' }));
        case 'em':
          return inline(t.tokens, withMark(marks, { type: 'em' }));
        case 'del':
          return inline(t.tokens, withMark(marks, { type: 'strike' }));
        case 'codespan':
          // ADF lets code combine only with a link.
          return textNodes(t.text, [...marks.filter((m) => m.type === 'link'), { type: 'code' }], true);
        case 'link':
          return inline(t.tokens, withMark(marks, { type: 'link', attrs: { href: t.href } }));
        case 'image':
          // An image would have to be uploaded to Jira; link to it instead.
          return textNodes(t.text || t.href, withMark(marks, { type: 'link', attrs: { href: t.href } }));
        case 'br':
          return [{ type: 'hardBreak' }];
        case 'checkbox':
          return [];
        default:
          return textNodes(t.raw || t.text || '', marks);
      }
    }));
  }

  // Joins adjacent text with the same formatting, which the parser may give
  // in pieces (e.g. around a backslash escape).
  function mergeText(nodes) {
    const out = [];
    for (const n of nodes) {
      const prev = out[out.length - 1];
      if (n.type === 'text' && prev?.type === 'text' && JSON.stringify(prev.marks) === JSON.stringify(n.marks)) {
        out[out.length - 1] = { ...prev, text: prev.text + n.text };
      } else {
        out.push(n);
      }
    }
    return out;
  }

  const paragraph = (content) => ({ type: 'paragraph', ...(content.length ? { content } : {}) });
  const literal = (t) => paragraph(textNodes(t.raw.trim(), []));

  // ADF's rules for what may go where.
  const ANYWHERE = null;
  const IN_LIST_ITEM = new Set(['paragraph', 'text', 'code', 'list']);
  const IN_QUOTE = new Set(['paragraph', 'text', 'code', 'list']);

  function blocks(tokens = [], allowed = ANYWHERE) {
    return tokens.flatMap((t) => {
      if (t.type === 'space' || t.type === 'def' || t.type === 'checkbox') return [];
      if (allowed && !allowed.has(t.type)) return [literal(t)];
      switch (t.type) {
        case 'paragraph':
          return [paragraph(inline(t.tokens))];
        case 'text': // a tight list item's text
          return [paragraph(t.tokens ? inline(t.tokens) : textNodes(t.text, []))];
        case 'heading':
          return [{ type: 'heading', attrs: { level: t.depth }, content: inline(t.tokens) }];
        case 'code': {
          const language = (t.lang || '').split(/\s/)[0];
          return [{
            type: 'codeBlock',
            attrs: language ? { language } : {},
            ...(t.text ? { content: [{ type: 'text', text: restore(t.text) }] } : {}),
          }];
        }
        case 'blockquote': {
          const content = blocks(t.tokens, IN_QUOTE);
          return [{ type: 'blockquote', content: content.length ? content : [paragraph([])] }];
        }
        case 'list':
          return [{
            type: t.ordered ? 'orderedList' : 'bulletList',
            ...(t.ordered ? { attrs: { order: Number(t.start) || 1 } } : {}),
            content: t.items.map(listItem),
          }];
        case 'hr':
          return [{ type: 'rule' }];
        case 'table':
          return [{
            type: 'table',
            content: [
              { type: 'tableRow', content: t.header.map((c) => cell('tableHeader', c)) },
              ...t.rows.map((r) => ({ type: 'tableRow', content: r.map((c) => cell('tableCell', c)) })),
            ],
          }];
        default:
          return [literal(t)];
      }
    });
  }

  function listItem(item) {
    const content = blocks(item.tokens, IN_LIST_ITEM);
    // An item must start with a paragraph or code block.
    if (!content.length || content[0].type === 'bulletList' || content[0].type === 'orderedList') {
      content.unshift(paragraph([]));
    }
    // ADF's task lists cannot be mixed with ordinary items, so a task's
    // checkbox is shown as a character.
    if (item.task && content[0].type === 'paragraph') {
      content[0].content = [{ type: 'text', text: item.checked ? '☑ ' : '☐ ' }, ...(content[0].content || [])];
    }
    return { type: 'listItem', content };
  }

  const cell = (type, c) => ({ type, content: [paragraph(inline(c.tokens))] });

  const content = blocks(marked.lexer(text, { gfm: true, breaks: true }));
  return { type: 'doc', version: 1, content: content.length ? content : [paragraph([])] };
}

// ---------------------------------------------------------------------------
// The reverse: ADF to Markdown, so that an existing comment can be edited.
// Returns { text, mentions, unsupported }: the Markdown, a map from the
// "@Display Name" labels in it to account IDs (as markdownToADF() takes), and
// the types of any nodes that Markdown cannot express, such as images or
// panels, which would be lost if the text were saved back. Formatting that
// Markdown lacks, such as underlining or text colour, is dropped.

const MARK_ORDER = ['link', 'strong', 'em', 'strike'];
const OPEN = { strong: '**', em: '*', strike: '~~' };

export function adfToMarkdown(doc) {
  const mentions = new Map();
  const unsupported = new Set();

  // Backslash-escapes what Markdown would otherwise take as formatting.
  // Underscores within words are left alone, as Markdown ignores those.
  const escapeText = (s) => s
    .replace(/[\\`*[\]~]/g, '\\$&')
    .replace(/(^|[^\p{L}\p{N}])_|_(?=[^\p{L}\p{N}]|$)/gu, (m) => m.replace('_', '\\_'));

  const codeSpan = (s) => {
    const longest = Math.max(0, ...(s.match(/`+/g) || []).map((r) => r.length));
    const fence = '`'.repeat(longest + 1);
    const pad = s.startsWith('`') || s.endsWith('`') ? ' ' : '';
    return `${fence}${pad}${s}${pad}${fence}`;
  };

  const markKey = (m) => (m.type === 'link' ? `link ${m.attrs?.href}` : m.type);
  const opener = (key) => (key.startsWith('link ') ? '[' : OPEN[key]);
  const closer = (key) => (key.startsWith('link ') ? `](${key.slice(5).replace(/[()\s]/g, encodeURIComponent)})` : OPEN[key]);

  // Inline content. Marks are opened and closed around runs of text rather
  // than each piece, and whitespace is kept outside them, as Markdown needs.
  function inline(nodes = []) {
    let out = '';
    let open = []; // keys of the open marks, outermost first
    let pending = ''; // whitespace held back until the marks around it are known

    function setMarks(keys) {
      let keep = 0;
      while (keep < open.length && keep < keys.length && open[keep] === keys[keep]) keep++;
      for (let i = open.length - 1; i >= keep; i--) out += closer(open[i]);
      out += pending;
      pending = '';
      for (const k of keys.slice(keep)) out += opener(k);
      open = keys;
    }

    for (const n of nodes) {
      if (n.type === 'text') {
        const marks = (n.marks || []).filter((m) => MARK_ORDER.includes(m.type) || m.type === 'code');
        const isCode = marks.some((m) => m.type === 'code');
        const keys = marks.filter((m) => m.type !== 'code')
          .sort((a, b) => MARK_ORDER.indexOf(a.type) - MARK_ORDER.indexOf(b.type))
          .map(markKey);
        const [, lead, core, trail] = n.text.match(/^(\s*)([\s\S]*?)(\s*)$/);
        if (!core) {
          pending += n.text;
          continue;
        }
        pending += lead;
        setMarks(keys);
        out += isCode ? codeSpan(core) : escapeText(core);
        pending = trail;
      } else if (n.type === 'hardBreak') {
        setMarks([]);
        out += '\n';
      } else if (n.type === 'mention') {
        const label = (n.attrs.text || '').startsWith('@') ? n.attrs.text : `@${n.attrs.text || n.attrs.id}`;
        mentions.set(label, n.attrs.id);
        setMarks([]);
        out += label;
      } else if (n.type === 'inlineCard') {
        setMarks([]);
        out += n.attrs?.url || '';
      } else if (n.type === 'emoji') {
        setMarks([]);
        out += n.attrs?.text || n.attrs?.shortName || '';
      } else {
        unsupported.add(n.type);
      }
    }
    setMarks([]);
    return out + pending;
  }

  // Lines that would start a heading, list, quote, etc. are escaped.
  const escapeLineStarts = (s) => s.replace(/^([ \t]*)(#{1,6}(?=\s|$)|>|[-+](?=\s)|(\d+)([.)])(?=\s)|=+[ \t]*$)/gm,
    (_, sp, m, digits, punct) => (digits ? `${sp}${digits}\\${punct}` : `${sp}\\${m}`));

  const indent = (s, first, rest) => s.split('\n').map((l, i) => (l ? (i ? rest : first) + l : l)).join('\n');

  function block(n) {
    switch (n.type) {
      case 'paragraph':
        return escapeLineStarts(inline(n.content));
      case 'heading':
        return `${'#'.repeat(n.attrs?.level || 1)} ${inline(n.content).replace(/\n/g, ' ')}`;
      case 'codeBlock': {
        const code = (n.content || []).map((t) => t.text || '').join('');
        const longest = Math.max(0, ...(code.match(/^`{3,}/gm) || []).map((r) => r.length));
        const fence = '`'.repeat(Math.max(3, longest + 1));
        return `${fence}${n.attrs?.language || ''}\n${code}\n${fence}`;
      }
      case 'blockquote':
        return blocks(n.content).split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n');
      case 'bulletList':
      case 'orderedList': {
        let number = n.attrs?.order ?? 1;
        const items = (n.content || []).map((item) => {
          const marker = n.type === 'bulletList' ? '- ' : `${number++}. `;
          const body = (item.content || []).map(block).join(item.content?.length > 1 && isLoose(item) ? '\n\n' : '\n');
          return indent(body, marker, ' '.repeat(marker.length));
        });
        return items.join('\n');
      }
      case 'rule':
        return '---';
      case 'table': {
        const rows = (n.content || []).map((r) => (r.content || []).map((c) => (c.content || [])
          .map((b) => (b.type === 'paragraph' ? inline(b.content) : (unsupported.add(`${b.type} in a table`), '')))
          .join(' ').replace(/\n/g, ' ').replace(/\|/g, '\\|')));
        if (!rows.length) return '';
        const width = Math.max(...rows.map((r) => r.length));
        const line = (r) => `| ${[...r, ...Array(width - r.length).fill('')].join(' | ')} |`;
        return [line(rows[0]), line(Array(width).fill('---')), ...rows.slice(1).map(line)].join('\n');
      }
      default:
        unsupported.add(n.type);
        return '';
    }
  }

  // A list item whose content is more than a paragraph and its sub-lists
  // needs blank lines between its parts.
  const isLoose = (item) => item.content.filter((c) => c.type !== 'bulletList' && c.type !== 'orderedList').length > 1;

  const blocks = (nodes = []) => nodes.map(block).filter((s) => s !== '').join('\n\n');

  return { text: blocks(doc?.content), mentions, unsupported: [...unsupported] };
}
