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
const PLACEHOLDER = /(\d+)/g;

export function markdownToADF(text, mentions = new Map()) {
  const people = [];
  // Longest names first, so that "@Ann Smithers" is not taken for
  // "@Ann Smith" followed by "ers".
  for (const label of [...mentions.keys()].sort((a, b) => b.length - a.length)) {
    text = text.split(label).join(`${people.length}`);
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
    return tokens.flatMap((t) => {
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
    });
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
