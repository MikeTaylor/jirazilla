// Jirazilla front end. Every Jira call goes to the local server, which adds
// the user's credentials and passes it on to Jira (see server.go). Pages are
// addressed by paths, the same as Jira's where Jira has an equivalent page
// (e.g. /browse/UIIN-123), so that a Jira URL works here with just the host
// changed; see "Navigation" below.
//
// Text that people type for Jira (comments, descriptions and so on) is
// Markdown, sent as Atlassian Document Format through Jira's REST API version
// 3 (see markdown.js). Everything else uses version 2, which is simpler.

import { adfToMarkdown, markdownToADF } from './markdown.js';

const app = document.getElementById('app');

let status = null;   // from /api/status
let me = null;       // the user's Jira profile, once signed in
let projects = null; // all projects, loaded when first needed

const enc = encodeURIComponent;

// ---------------------------------------------------------------------------
// DOM and API helpers

// h('a', { href: '/' }, 'text', child, ...) builds an element. Strings are
// always inserted as text; only the `html` attribute inserts markup, and is
// used solely for HTML that Jira itself has rendered.
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

async function api(path, { method = 'GET', body, params } = {}) {
  let url = path;
  if (params) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v != null && v !== '') q.set(k, v);
    url += (url.includes('?') ? '&' : '?') + q;
  }
  const headers = { Accept: 'application/json', 'X-Jirazilla': '1' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (res.status === 204) return null;
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) throw new Error(errorText(res, data, text));
  return data;
}

// Jira reports errors as { errorMessages: [...], errors: { field: message } }.
function errorText(res, data, text) {
  const parts = [
    ...(data?.errorMessages || []),
    ...Object.entries(data?.errors || {}).map(([field, msg]) => `${field}: ${msg}`),
  ];
  if (data?.message) parts.push(data.message);
  if (parts.length) return parts.join('; ');
  return `${res.status} ${res.statusText}${text && !data ? `: ${text.slice(0, 200)}` : ''}`;
}

const errorBox = (e) => h('p', { class: 'error' }, e.message || String(e));

// A form submit handler that runs `fn`, with the form's buttons disabled
// meanwhile and any error shown at the bottom of the form.
function submitting(fn) {
  return async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    form.querySelector(':scope > .error')?.remove();
    const buttons = [...form.querySelectorAll('button')];
    buttons.forEach((b) => { b.disabled = true; });
    try {
      await fn(form);
    } catch (e) {
      form.append(errorBox(e));
    } finally {
      buttons.forEach((b) => { b.disabled = false; });
    }
  };
}

// URLs on the Jira site are made relative, so they go through the local
// server, which can fetch them with the user's credentials.
function local(url) {
  if (url && status && url.startsWith(status.baseUrl + '/')) return url.slice(status.baseUrl.length);
  return url;
}

const jiraLink = (path) => `${status.baseUrl}${path}`;

// Browser storage, for remembering small conveniences between sessions. It
// may be unavailable (e.g. blocked, or in a private window), in which case
// nothing is remembered.
function stored(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function store(key, value) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch { /* not remembered */ }
}

// ---------------------------------------------------------------------------
// Small display pieces

function fmtDate(s) {
  return s ? new Date(s).toLocaleString() : '';
}

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
function ago(s) {
  if (!s) return '';
  const seconds = (new Date(s) - Date.now()) / 1000;
  for (const [unit, size] of [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]]) {
    if (Math.abs(seconds) >= size) return rtf.format(Math.round(seconds / size), unit);
  }
  return 'just now';
}

const icon = (obj) => obj?.iconUrl && h('img', { class: 'icon', src: local(obj.iconUrl), alt: obj.name, title: obj.name });

function person(u, fallback = 'Unassigned') {
  if (!u) return h('span', { class: 'muted' }, fallback);
  const avatar = u.avatarUrls?.['24x24'];
  return h('span', { class: 'person' }, avatar && h('img', { class: 'avatar', src: local(avatar), alt: '' }), u.displayName);
}

const statusLozenge = (s) => s && h('span', { class: `status cat-${s.statusCategory?.key || 'new'}` }, s.name);

const issueLink = (key) => h('a', { href: issuePath(key) }, key);

const names = (list) => (list?.length ? list.map((x) => x.name).join(', ') : null);

// Jira-rendered HTML, with its links adjusted: links to issues and projects
// open in Jirazilla, attachments go through the local server, and other Jira
// pages open in Jira itself.
function jiraHtml(html) {
  const div = h('div', { class: 'jira-html', html });
  for (const el of div.querySelectorAll('[src]')) el.setAttribute('src', local(el.getAttribute('src')));
  for (const a of div.querySelectorAll('a[href]')) {
    const href = local(a.getAttribute('href'));
    if (/^\/browse\/[A-Za-z][A-Za-z0-9_]*(?:-\d+)?(?:[?#].*)?$/.test(href)) {
      const url = new URL(href, location.origin);
      const comment = url.searchParams.get('focusedCommentId');
      a.setAttribute('href', url.pathname + (comment ? `?focusedCommentId=${enc(comment)}` : ''));
      continue;
    }
    if (href.startsWith('/') && !href.startsWith('/secure/') && !href.startsWith('/rest/')) {
      a.setAttribute('href', jiraLink(href));
    } else {
      a.setAttribute('href', href);
    }
    if (!href.startsWith('#')) {
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }
  }
  return div;
}

const section = (title, ...content) => h('section', { class: 'block' }, h('h2', {}, title), ...content);

// ---------------------------------------------------------------------------
// Issue lists

const LIST_FIELDS = 'summary,status,assignee,issuetype,priority,updated';

function issueRow(issue) {
  const f = issue.fields;
  return h('tr', {},
    h('td', { class: 'narrow' }, icon(f.issuetype)),
    h('td', { class: 'key' }, issueLink(issue.key)),
    h('td', { class: 'summary' }, h('a', { href: issuePath(issue.key) }, f.summary)),
    h('td', {}, statusLozenge(f.status)),
    h('td', {}, person(f.assignee)),
    h('td', { class: 'narrow' }, icon(f.priority)),
    h('td', { class: 'muted nowrap', title: fmtDate(f.updated) }, ago(f.updated)));
}

// Lists the issues matching `jql`, 50 at a time.
async function issueList(title, jql, actions) {
  const tbody = h('tbody');
  const count = h('span', { class: 'muted' });
  const more = h('button', { type: 'button', class: 'more' }, 'Load more');
  let total = 0;
  let nextPageToken;

  async function load() {
    more.disabled = true;
    const data = await api('/rest/api/3/search/jql', {
      params: { jql, fields: LIST_FIELDS, maxResults: 50, nextPageToken },
    });
    tbody.append(...data.issues.map(issueRow));
    total += data.issues.length;
    nextPageToken = data.nextPageToken;
    more.hidden = data.isLast || !nextPageToken;
    more.disabled = false;
    count.textContent = `${total}${more.hidden ? '' : '+'} ${total === 1 ? 'issue' : 'issues'}`;
  }
  more.addEventListener('click', () => load().catch((e) => more.after(errorBox(e))));

  await load();
  return h('section', {},
    h('div', { class: 'list-head' }, h('h1', {}, title), count, actions),
    h('p', { class: 'jql' }, h('code', {}, jql)),
    total ? h('table', { class: 'issues' }, tbody) : h('p', { class: 'muted' }, 'No issues.'),
    more);
}

function myIssues() {
  return issueList('My open issues', 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC');
}

async function projectIssues(key) {
  const p = await api(`/rest/api/2/project/${enc(key)}`);
  return issueList(`${p.name} (${p.key})`,
    `project = "${p.key}" AND statusCategory != Done ORDER BY updated DESC`,
    h('span', { class: 'actions' },
      h('a', { class: 'button', href: `/boards/${enc(p.key)}` }, 'Boards'),
      h('a', { class: 'button', href: `/create/${enc(p.key)}` }, 'New issue')));
}

const jqlString = (s) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const looksLikeJql = (q) => /[=~<>]|\b(AND|OR|NOT|IN|IS|WAS|ORDER BY)\b/.test(q);

// The JQL for what was typed into the search box: either JQL already, or
// text to look for. textSearched() recognises the latter, to show the text.
const searchJql = (q) => (looksLikeJql(q) ? q : `text ~ ${jqlString(q)} ORDER BY updated DESC`);
function textSearched(jql) {
  const m = jql.match(/^text ~ "((?:[^"\\]|\\.)*)" ORDER BY updated DESC$/);
  return m ? m[1].replace(/\\(.)/g, '$1') : null;
}

function search(jql) {
  const q = textSearched(jql) ?? jql;
  document.getElementById('search-input').value = q;
  return issueList(`Search: ${q}`, jql);
}

// ---------------------------------------------------------------------------
// A single issue

const ISSUE_FIELDS = 'summary,status,issuetype,priority,assignee,reporter,created,updated,resolution,' +
  'labels,components,fixVersions,description,project,parent,subtasks,issuelinks';

// Jira returns comments a page at a time; this fetches every page.
async function allComments(key) {
  const comments = [];
  for (;;) {
    const page = await api(`/rest/api/2/issue/${enc(key)}/comment`, {
      params: { startAt: comments.length, maxResults: 100, orderBy: 'created', expand: 'renderedBody' },
    });
    comments.push(...page.comments);
    if (!page.comments.length || comments.length >= page.total) return comments;
  }
}

async function issueView(key) {
  const [issue, comments, transitions] = await Promise.all([
    api(`/rest/api/2/issue/${enc(key)}`, { params: { fields: ISSUE_FIELDS, expand: 'renderedFields' } }),
    allComments(key),
    api(`/rest/api/2/issue/${enc(key)}/transitions`, { params: { expand: 'transitions.fields' } })
      .then((d) => d.transitions).catch(() => []),
  ]);
  const f = issue.fields;
  const r = issue.renderedFields || {};

  const related = [
    ...(f.subtasks || []).map((i) => ['sub-task', i]),
    ...(f.issuelinks || []).map((l) => (l.outwardIssue ? [l.type.outward, l.outwardIssue] : [l.type.inward, l.inwardIssue])),
  ];

  const details = [
    ['Status', h('div', {}, statusLozenge(f.status), transitionControl(issue.key, transitions))],
    ['Assignee', assigneeControl(issue)],
    ['Type', h('span', {}, icon(f.issuetype), ' ', f.issuetype?.name)],
    ['Priority', f.priority && h('span', {}, icon(f.priority), ' ', f.priority.name)],
    ['Reporter', person(f.reporter, 'None')],
    ['Resolution', f.resolution?.name],
    ['Labels', f.labels?.length ? f.labels.join(', ') : null],
    ['Components', names(f.components)],
    ['Fix versions', names(f.fixVersions)],
    ['Created', h('span', { title: fmtDate(f.created) }, ago(f.created))],
    ['Updated', h('span', { title: fmtDate(f.updated) }, ago(f.updated))],
  ];

  return h('article', { class: 'issue', 'data-title': `${issue.key}: ${f.summary}` },
    h('div', { class: 'crumbs' },
      h('a', { href: projectPath(f.project.key) }, f.project.name), ' / ',
      f.parent && [issueLink(f.parent.key), ' / '],
      h('a', { href: jiraLink(`/browse/${issue.key}`), target: '_blank', rel: 'noopener noreferrer', title: 'Open in Jira' }, `${issue.key} ↗`)),
    h('h1', {}, f.summary),
    h('div', { class: 'issue-body' },
      h('div', { class: 'main' },
        section('Description', r.description ? jiraHtml(r.description) : h('p', { class: 'muted' }, 'No description.')),
        relatedSection(issue.key, related),
        section(`Comments (${comments.length})`,
          comments.map((c) => commentView(issue.key, c)),
          commentForm(issue.key))),
      h('aside', { class: 'side' },
        h('dl', {}, details.filter(([, v]) => v != null && v !== '').map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])))));
}

// The issue's sub-tasks and linked issues, with a "+" button that opens a
// form for linking another issue.
function relatedSection(key, related) {
  const list = related.length === 0 ? h('p', { class: 'muted' }, 'None.') : h('table', { class: 'issues' }, h('tbody', {},
    related.map(([rel, i]) => h('tr', {},
      h('td', { class: 'muted nowrap' }, rel),
      h('td', { class: 'narrow' }, icon(i.fields.issuetype)),
      h('td', { class: 'key' }, issueLink(i.key)),
      h('td', { class: 'summary' }, i.fields.summary),
      h('td', {}, statusLozenge(i.fields.status))))));
  const formBox = h('div');
  const add = h('button', {
    type: 'button',
    class: 'add',
    title: 'Link another issue',
    'aria-label': 'Link another issue',
    'aria-expanded': 'false',
    onclick: () => {
      const open = !formBox.firstChild;
      formBox.replaceChildren(...(open ? [linkForm(key, () => { formBox.replaceChildren(); add.setAttribute('aria-expanded', 'false'); add.focus(); })] : []));
      add.setAttribute('aria-expanded', String(open));
    },
  }, '+');
  return h('section', { class: 'block' },
    h('h2', { class: 'with-action' }, 'Related issues', add),
    list,
    formBox);
}

let linkTypes = null; // Jira's issue link types, loaded when first needed

// A form for linking the issue `key` to another. Each link type is offered in
// both directions, e.g. "blocks" and "is blocked by".
function linkForm(key, close) {
  const typeSelect = h('select', { 'aria-label': 'Kind of link', required: true, disabled: true },
    h('option', { value: '' }, 'Loading…'));
  const other = h('input', { type: 'text', required: true, placeholder: 'Issue key, e.g. UIIN-123', 'aria-label': 'Issue to link to' });
  const choices = [];

  const form = h('form', {
    class: 'inline-form link-form',
    onsubmit: submitting(async () => {
      const choice = choices[typeSelect.value];
      const otherKey = other.value.trim().toUpperCase();
      if (!choice || !otherKey) return;
      // Jira's naming is counter-intuitive: the link's outward description
      // ("blocks") reads from inwardIssue to outwardIssue.
      const [from, to] = choice.outward ? [key, otherKey] : [otherKey, key];
      await api('/rest/api/2/issueLink', {
        method: 'POST',
        body: { type: { id: choice.type.id }, inwardIssue: { key: from }, outwardIssue: { key: to } },
      });
      route();
    }),
  },
  h('div', { class: 'row' },
    typeSelect, other,
    h('button', { type: 'submit', class: 'primary' }, 'Link'),
    h('button', { type: 'button', onclick: close }, 'Cancel')));

  (async () => {
    try {
      linkTypes ||= (await api('/rest/api/2/issueLinkType')).issueLinkTypes;
      for (const type of linkTypes) {
        choices.push({ type, outward: true, label: type.outward });
        if (type.inward !== type.outward) choices.push({ type, outward: false, label: type.inward });
      }
      choices.sort((a, b) => a.label.localeCompare(b.label));
      typeSelect.replaceChildren(...choices.map((c, i) => h('option', { value: String(i) }, c.label)));
      typeSelect.disabled = false;
      other.focus();
    } catch (e) {
      form.append(errorBox(e));
    }
  })();
  return form;
}

// A comment, with Edit and Delete buttons on the user's own comments.
function commentView(key, c) {
  const mine = me && c.author?.accountId === me.accountId;
  const body = jiraHtml(c.renderedBody || '');
  const messages = h('div', { class: 'comment-messages' });
  const showError = (e) => messages.replaceChildren(errorBox(e));
  const url = commentPath(key, c.id);

  async function edit() {
    messages.replaceChildren();
    // The comment as ADF, from which its Markdown is made.
    const full = await api(url);
    const md = adfToMarkdown(full.body);
    if (md.unsupported.length) {
      messages.replaceChildren(h('p', { class: 'error' },
        `This comment contains things that Jirazilla can't edit (${md.unsupported.join(', ')}). `,
        h('a', { href: jiraLink(`/browse/${key}?focusedCommentId=${c.id}`), target: '_blank', rel: 'noopener noreferrer' }, 'Edit it in Jira ↗')));
      return;
    }
    const text = h('textarea', { rows: Math.min(20, Math.max(5, md.text.split('\n').length + 1)), required: true, 'aria-label': 'Comment' });
    text.value = md.text;
    const mentions = mentionBox(text, key, md.mentions);
    const form = h('form', {
      class: 'comment-form comment-edit',
      onsubmit: submitting(async () => {
        await api(url, {
          method: 'PUT',
          // Keeps any restriction on who can see the comment.
          body: { body: markdownToADF(text.value, mentions.chosen), ...(full.visibility ? { visibility: full.visibility } : {}) },
        });
        navigate(commentLink(key, c.id), { replace: true });
      }),
    }, mentions.el, h('div', { class: 'row' },
      h('button', { type: 'submit', class: 'primary' }, 'Save'),
      h('button', { type: 'button', onclick: () => { form.replaceWith(body); actions.hidden = false; } }, 'Cancel')));
    body.replaceWith(form);
    actions.hidden = true;
    text.focus();
  }

  async function remove() {
    if (!confirm('Delete this comment? This cannot be undone.')) return;
    messages.replaceChildren();
    await api(url, { method: 'DELETE' });
    route();
  }

  const actions = h('span', { class: 'comment-actions' },
    h('button', { type: 'button', class: 'link', onclick: () => edit().catch(showError) }, 'Edit'),
    h('button', { type: 'button', class: 'link danger', onclick: () => remove().catch(showError) }, 'Delete'));

  return h('div', { class: 'comment', id: `comment-${c.id}` },
    h('div', { class: 'comment-head' },
      person(c.author, 'Unknown'), ' ',
      h('a', { class: 'muted', href: commentLink(key, c.id), title: `${fmtDate(c.created)}: link to this comment` }, ago(c.created)),
      c.updated !== c.created && h('span', { class: 'muted', title: fmtDate(c.updated) }, ' (edited)'),
      mine && actions),
    messages,
    body);
}

// A link to a comment, in the form Jira uses.
const commentLink = (key, id) => `${issuePath(key)}?focusedCommentId=${enc(id)}`;

const commentPath = (key, id) => `/rest/api/3/issue/${enc(key)}/comment/${enc(id)}`;

function commentForm(key) {
  const text = h('textarea', {
    rows: 5,
    required: true,
    placeholder: 'Add a comment in Markdown: **bold**, _italic_, `code`, ```code blocks```, [links](https://…); @name to mention someone',
  });
  const mentions = mentionBox(text, key);
  return h('form', {
    class: 'comment-form',
    onsubmit: submitting(async () => {
      const added = await api(`/rest/api/3/issue/${enc(key)}/comment`, { method: 'POST', body: { body: markdownToADF(text.value, mentions.chosen) } });
      // Shows the issue again, at the new comment.
      navigate(commentLink(key, added.id), { replace: true });
    }),
  }, mentions.el, h('div', {}, h('button', { type: 'submit' }, 'Comment')));
}

// Offers people to mention while "@partialname" is being typed in a textarea,
// choosing from those who can see the issue. A chosen person appears in the
// text as "@Display Name"; `chosen` maps those labels to account IDs, for
// markdownToADF() to make them into mentions. `initial` gives those already
// in the text, when editing.
function mentionBox(textarea, issueKey, initial = new Map()) {
  const list = h('ul', { class: 'mention-list', role: 'listbox', hidden: true });
  const chosen = new Map(initial); // "@Display Name" → accountId
  let users = [];
  let active = 0;   // index of the highlighted suggestion
  let start = -1;   // position of the "@" being completed
  let timer;
  let searchCount = 0;

  function close() {
    clearTimeout(timer);
    users = [];
    start = -1;
    list.hidden = true;
  }

  function render() {
    list.replaceChildren(...users.map((u, i) => h('li', {
      role: 'option',
      class: i === active ? 'active' : null,
      'aria-selected': String(i === active),
      // mousedown rather than click, and default prevented, so the
      // textarea keeps focus and does not close the list first.
      onmousedown: (e) => { e.preventDefault(); pick(i); },
    }, person(u))));
    list.hidden = users.length === 0;
  }

  function pick(i) {
    const label = `@${users[i].displayName}`;
    chosen.set(label, users[i].accountId);
    textarea.setRangeText(`${label} `, start, textarea.selectionStart, 'end');
    close();
    textarea.focus();
  }

  textarea.addEventListener('input', () => {
    const before = textarea.value.slice(0, textarea.selectionStart);
    const m = before.match(/(?:^|[\s(])@([^\s@]{1,40})$/);
    clearTimeout(timer);
    if (!m) {
      close();
      return;
    }
    start = before.length - m[1].length - 1;
    const n = ++searchCount;
    timer = setTimeout(async () => {
      try {
        const found = await api('/rest/api/2/user/viewissue/search', { params: { issueKey, query: m[1], maxResults: 8 } });
        if (n !== searchCount) return; // superseded by later typing
        // People only: not deactivated accounts or apps and bots.
        users = found.filter((u) => u.active !== false && (!u.accountType || u.accountType === 'atlassian'));
        active = 0;
        render();
      } catch {
        if (n === searchCount) close();
      }
    }, 200);
  });

  textarea.addEventListener('keydown', (e) => {
    if (list.hidden) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      active = (active + (e.key === 'ArrowDown' ? 1 : users.length - 1)) % users.length;
      render();
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      pick(active);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  });
  textarea.addEventListener('blur', close);

  return { el: h('div', { class: 'mention-wrap' }, textarea, list), chosen };
}

// Moving an issue to another status. Some transitions require fields to be
// filled in (e.g. a resolution); those are asked for once one is chosen.
// A comment can be given too, and is added as part of the transition: some
// workflows insist on one (e.g. to say why an issue is blocked) without
// saying so in the transition's metadata.
function transitionControl(key, transitions) {
  if (!transitions.length) return null;
  const select = h('select', { 'aria-label': 'Change status' },
    h('option', { value: '' }, 'Move to…'),
    transitions.map((t) => h('option', { value: t.id }, t.name === t.to?.name ? t.name : `${t.name} → ${t.to?.name}`)));
  const fieldsBox = h('div');
  const comment = h('textarea', { rows: 3, placeholder: 'Comment (optional, Markdown): why the change?', 'aria-label': 'Comment on the change' });
  const mentions = mentionBox(comment, key);
  mentions.el.hidden = true;
  let inputs = [];
  select.addEventListener('change', () => {
    const t = transitions.find((x) => x.id === select.value);
    inputs = Object.entries(t?.fields || {}).filter(([, m]) => m.required).map(([id, m]) => fieldInput(id, m));
    fieldsBox.replaceChildren(...inputs.map((i) => i.el));
    mentions.el.hidden = !t;
  });
  return h('form', {
    class: 'inline-form transition-form',
    onsubmit: submitting(async () => {
      if (!select.value) return;
      const fields = collect(inputs);
      const body = comment.value.trim();
      await api(`/rest/api/3/issue/${enc(key)}/transitions`, {
        method: 'POST',
        body: {
          transition: { id: select.value },
          ...(Object.keys(fields).length ? { fields } : {}),
          ...(body ? { update: { comment: [{ add: { body: markdownToADF(body, mentions.chosen) } }] } } : {}),
        },
      });
      route();
    }),
  }, h('div', { class: 'row' }, select, h('button', { type: 'submit' }, 'Move')), fieldsBox, mentions.el);
}

function assigneeControl(issue) {
  const key = issue.key;
  const current = issue.fields.assignee;
  const messages = h('div');
  const showError = (e) => messages.replaceChildren(errorBox(e));
  const assign = (accountId) => api(`/rest/api/2/issue/${enc(key)}/assignee`, { method: 'PUT', body: { accountId } })
    .then(() => route(), showError);

  const results = h('ul', { class: 'people' });
  const query = h('input', { type: 'search', placeholder: 'Assign to…', 'aria-label': 'Find someone to assign' });
  let timer;
  query.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const q = query.value.trim();
      if (!q) {
        results.replaceChildren();
        return;
      }
      try {
        const users = await api('/rest/api/2/user/assignable/search', { params: { issueKey: key, query: q, maxResults: 20 } });
        if (query.value.trim() !== q) return; // superseded by later typing
        results.replaceChildren(...(users.length
          ? users.map((u) => h('li', {}, h('button', { type: 'button', class: 'link', onclick: () => assign(u.accountId) }, person(u))))
          : [h('li', { class: 'muted' }, 'No one found')]));
      } catch (e) {
        results.replaceChildren(h('li', {}, errorBox(e)));
      }
    }, 250);
  });

  return h('div', { class: 'assignee' },
    person(current),
    h('div', { class: 'row' },
      me && current?.accountId !== me.accountId && h('button', { type: 'button', onclick: () => assign(me.accountId) }, 'Assign to me'),
      current && h('button', { type: 'button', onclick: () => assign(null) }, 'Unassign')),
    query, results, messages);
}

// ---------------------------------------------------------------------------
// Editable fields, described by Jira's field metadata, as used when creating
// an issue or in a transition's screen. Returns { id, el, value() }, where
// value() gives the field's value in the form that Jira's REST API version 3
// expects, or undefined. Rich-text fields take Markdown.

function fieldInput(id, meta) {
  const schema = meta.schema || {};
  const inputId = `field-${id}`;
  const label = h('label', { for: inputId }, meta.name, meta.required && h('span', { class: 'required' }, ' *'));
  let input;
  let value;

  if (meta.allowedValues?.length) {
    const multiple = schema.type === 'array';
    input = h('select', { id: inputId, multiple, required: meta.required && !multiple },
      !multiple && h('option', { value: '' }, ''),
      meta.allowedValues.map((v) => h('option', { value: v.id }, v.name ?? v.value ?? v.id)));
    value = multiple
      ? () => ([...input.selectedOptions].length ? [...input.selectedOptions].map((o) => ({ id: o.value })) : undefined)
      : () => (input.value ? { id: input.value } : undefined);
  } else if (schema.type === 'string') {
    const rich = id === 'description' || id === 'environment' || schema.custom?.endsWith(':textarea');
    input = rich
      ? h('textarea', { id: inputId, rows: 8, required: meta.required, placeholder: 'Markdown' })
      : h('input', { id: inputId, type: 'text', required: meta.required });
    value = () => {
      const v = input.value.trim();
      if (!v) return undefined;
      return rich ? markdownToADF(v) : v;
    };
  } else if (schema.type === 'number') {
    input = h('input', { id: inputId, type: 'number', step: 'any', required: meta.required });
    value = () => (input.value === '' ? undefined : Number(input.value));
  } else if (schema.type === 'date') {
    input = h('input', { id: inputId, type: 'date', required: meta.required });
    value = () => input.value || undefined;
  } else if (schema.type === 'array' && schema.items === 'string') {
    input = h('input', { id: inputId, type: 'text', placeholder: 'Separated by spaces', required: meta.required });
    value = () => {
      const words = input.value.split(/[\s,]+/).filter(Boolean);
      return words.length ? words : undefined;
    };
  } else {
    return {
      id,
      el: h('div', { class: 'field' }, label,
        h('p', { class: 'muted' }, `Jirazilla can't set this kind of field (${schema.type}${schema.custom ? `, ${schema.custom}` : ''}); set it in Jira.`)),
      value: () => undefined,
    };
  }
  return { id, el: h('div', { class: 'field' }, label, input), value };
}

function collect(inputs) {
  const fields = {};
  for (const i of inputs) {
    const v = i.value();
    if (v !== undefined) fields[i.id] = v;
  }
  return fields;
}

// ---------------------------------------------------------------------------
// Creating an issue

// Always offered when the issue type has them, besides the required fields.
const OPTIONAL_FIELDS = ['priority', 'components', 'labels', 'fixVersions'];
// Set by Jirazilla or by Jira itself, so never asked for.
const IMPLICIT_FIELDS = ['project', 'issuetype', 'reporter', 'assignee'];

async function getProjects() {
  if (!projects) {
    projects = (await api('/rest/api/2/project')).sort((a, b) => a.key.localeCompare(b.key));
  }
  return projects;
}

async function createView(initialKey) {
  const list = await getProjects();
  const projectSelect = h('select', { id: 'create-project', required: true },
    h('option', { value: '' }, 'Choose a project…'),
    list.map((p) => h('option', { value: p.key }, `${p.key}: ${p.name}`)));
  const typeSelect = h('select', { id: 'create-type', required: true, disabled: true });
  const fieldsBox = h('div');
  const assignToMe = h('input', { type: 'checkbox', id: 'create-assign-me' });
  let inputs = [];

  async function loadFields() {
    inputs = [];
    fieldsBox.replaceChildren(h('p', { class: 'muted' }, 'Loading fields…'));
    const data = await api(`/rest/api/2/issue/createmeta/${enc(projectSelect.value)}/issuetypes/${enc(typeSelect.value)}`,
      { params: { maxResults: 200 } });
    const metas = data.fields || data.values || [];
    const wanted = (m) => m.fieldId === 'summary' || m.fieldId === 'description' ||
      OPTIONAL_FIELDS.includes(m.fieldId) ||
      (m.required && !m.hasDefaultValue && !IMPLICIT_FIELDS.includes(m.fieldId));
    const rank = (m) => ({ summary: 0, description: 1 }[m.fieldId] ?? (m.required ? 2 : 3));
    inputs = metas.filter(wanted).sort((a, b) => rank(a) - rank(b)).map((m) => fieldInput(m.fieldId, m));
    fieldsBox.replaceChildren(...inputs.map((i) => i.el));
  }

  async function loadTypes() {
    inputs = [];
    typeSelect.replaceChildren();
    typeSelect.disabled = true;
    fieldsBox.replaceChildren();
    if (!projectSelect.value) return;
    const data = await api(`/rest/api/2/issue/createmeta/${enc(projectSelect.value)}/issuetypes`, { params: { maxResults: 100 } });
    const types = (data.issueTypes || data.values || []).filter((t) => !t.subtask);
    typeSelect.append(...types.map((t) => h('option', { value: t.id }, t.name)));
    typeSelect.disabled = false;
    if (types.length) await loadFields();
  }

  const showError = (e) => fieldsBox.replaceChildren(errorBox(e));
  projectSelect.addEventListener('change', () => loadTypes().catch(showError));
  typeSelect.addEventListener('change', () => loadFields().catch(showError));

  if (initialKey && list.some((p) => p.key === initialKey)) {
    projectSelect.value = initialKey;
    await loadTypes();
  }

  return h('section', { class: 'create' },
    h('h1', {}, 'New issue'),
    h('form', {
      onsubmit: submitting(async () => {
        const fields = { project: { key: projectSelect.value }, issuetype: { id: typeSelect.value }, ...collect(inputs) };
        if (assignToMe.checked && me) fields.assignee = { accountId: me.accountId };
        const created = await api('/rest/api/3/issue', { method: 'POST', body: { fields } });
        navigate(issuePath(created.key));
      }),
    },
    h('div', { class: 'row' },
      h('div', { class: 'field' }, h('label', { for: 'create-project' }, 'Project'), projectSelect),
      h('div', { class: 'field' }, h('label', { for: 'create-type' }, 'Issue type'), typeSelect)),
    fieldsBox,
    h('div', { class: 'field' }, h('label', {}, assignToMe, ' Assign to me')),
    h('button', { type: 'submit', class: 'primary' }, 'Create issue')));
}

// ---------------------------------------------------------------------------
// Boards: the boards configured in Jira, shown as lanes of cards. Each lane
// is one of the board's columns, which may cover several statuses. Dragging
// a card to another lane runs the Jira transition that leads there.

const BOARD_FIELDS = 'summary,status,assignee,issuetype,priority';
const BOARD_ISSUE_LIMIT = 1000;

// Fetches every page of a paged Jira list, up to `limit` items.
async function allPages(path, params, key, limit = Infinity) {
  const items = [];
  for (;;) {
    const page = await api(path, { params: { ...params, startAt: items.length, maxResults: 100 } });
    const batch = page[key] || [];
    items.push(...batch);
    const done = !batch.length || page.isLast === true || (page.total != null && items.length >= page.total);
    if (done) return { items, truncated: false };
    if (items.length >= limit) return { items, truncated: true };
  }
}

// Several names may be given, separated by commas, to see the boards that
// match any of them. Jira's board search takes only one name, so each is
// searched for separately and the results are combined.
// The most recent filter is remembered in the browser.
const BOARD_FILTER_KEY = 'jirazilla.boardFilter';

async function boardsView(projectKey) {
  const query = h('input', {
    type: 'search',
    placeholder: 'Filter boards by name…',
    'aria-label': 'Filter boards by name',
    value: stored(BOARD_FILTER_KEY) || '',
  });
  const results = h('div');
  let timer;
  let loadCount = 0;

  async function load() {
    const n = ++loadCount;
    const terms = [...new Set(query.value.split(',').map((t) => t.trim()).filter(Boolean))];
    const pages = await Promise.all((terms.length ? terms : ['']).map((name) => api('/rest/agile/1.0/board', {
      params: { maxResults: 50, name, projectKeyOrId: projectKey },
    })));
    if (n !== loadCount) return; // superseded by later typing
    const boards = new Map();
    for (const page of pages) for (const b of page.values) boards.set(b.id, b);
    const list = [...boards.values()];
    if (terms.length > 1) list.sort((a, b) => a.name.localeCompare(b.name));
    results.replaceChildren(
      list.length
        ? h('table', { class: 'issues' }, h('tbody', {}, list.map((b) => h('tr', {},
          h('td', { class: 'summary' }, h('a', { href: boardPath(b) }, b.name)),
          h('td', { class: 'muted nowrap' }, b.location?.displayName || ''),
          h('td', { class: 'muted' }, b.type)))))
        : h('p', { class: 'muted' }, 'No boards found.'),
      // Not `cond && el`: replaceChildren, unlike h(), would show `false`.
      pages.some((p) => !p.isLast)
        ? h('p', { class: 'muted' }, terms.length > 1
          ? 'Showing only the first 50 matches for some names; type more of a name to narrow it down.'
          : 'Showing the first 50; type part of a name to narrow them down.')
        : '');
  }
  query.addEventListener('input', () => {
    store(BOARD_FILTER_KEY, query.value);
    clearTimeout(timer);
    timer = setTimeout(() => load().catch((e) => results.replaceChildren(errorBox(e))), 250);
  });

  await load();
  return h('section', {},
    h('h1', {}, projectKey ? `Boards for ${projectKey}` : 'Boards'),
    h('p', { class: 'row' }, query,
      h('span', { class: 'muted' }, 'Separate names with commas to see several, e.g. Thor, Sif, Odin.')),
    results);
}

// The issues a board shows: for a Scrum board, those in its active sprints;
// otherwise everything on the board except work finished more than two weeks
// ago, much as Jira's own Kanban boards hide old finished work.
async function boardIssues(board) {
  const path = `/rest/agile/1.0/board/${board.id}`;
  if (board.type === 'scrum') {
    const { items: sprints } = await allPages(`${path}/sprint`, { state: 'active' }, 'values');
    const results = await Promise.all(sprints.map((s) => allPages(`${path}/sprint/${s.id}/issue`,
      { fields: BOARD_FIELDS }, 'issues', BOARD_ISSUE_LIMIT)));
    return { sprints, issues: results.flatMap((r) => r.items), truncated: results.some((r) => r.truncated) };
  }
  const r = await allPages(`${path}/issue`,
    { fields: BOARD_FIELDS, jql: 'statusCategory != Done OR updated >= -14d' }, 'issues', BOARD_ISSUE_LIMIT);
  return { issues: r.items, truncated: r.truncated };
}

function boardCard(issue) {
  const f = issue.fields;
  const avatar = f.assignee?.avatarUrls?.['24x24'];
  return h('a', { class: 'card', href: issuePath(issue.key), draggable: 'true' },
    h('span', { class: 'card-summary' }, f.summary),
    h('span', { class: 'card-meta' },
      icon(f.issuetype), icon(f.priority), h('span', { class: 'card-key' }, issue.key),
      avatar && h('img', { class: 'avatar', src: local(avatar), alt: f.assignee.displayName, title: f.assignee.displayName })));
}

async function boardView(id) {
  const [board, config] = await Promise.all([
    api(`/rest/agile/1.0/board/${enc(id)}`),
    api(`/rest/agile/1.0/board/${enc(id)}/configuration`),
  ]);
  const { issues, sprints, truncated } = await boardIssues(board);

  const lanes = config.columnConfig.columns.map((c) => ({
    name: c.name,
    max: c.max,
    statusIds: new Set(c.statuses.map((s) => s.id)),
    cards: h('div', { class: 'cards' }),
    count: h('span', { class: 'lane-count' }),
  }));
  const laneFor = (statusId) => lanes.find((l) => l.statusIds.has(statusId));
  const cards = issues.map((issue) => ({ issue, lane: laneFor(issue.fields.status.id), el: boardCard(issue) }));
  const offBoard = cards.filter((c) => !c.lane).length;
  for (const c of cards) c.lane?.cards.append(c.el);

  const messages = h('div');
  let dragged = null;

  function updateCounts() {
    for (const l of lanes) {
      const n = [...l.cards.children].filter((el) => !el.hidden).length;
      l.count.textContent = l.max ? `${n} / ${l.max}` : String(n);
      l.count.classList.toggle('over-limit', l.max != null && n > l.max);
    }
  }

  async function move(card, lane) {
    if (card.lane === lane) return;
    const from = card.lane;
    const next = card.el.nextSibling;
    messages.replaceChildren();
    lane.cards.prepend(card.el);
    card.el.classList.add('moving');
    updateCounts();
    try {
      const status = await transitionToLane(card.issue.key, lane);
      if (!status) throw null; // cancelled
      card.lane = lane;
      card.issue.fields.status = status;
    } catch (e) {
      from.cards.insertBefore(card.el, next);
      if (e) messages.replaceChildren(errorBox(e));
    } finally {
      card.el.classList.remove('moving');
      updateCounts();
    }
  }

  for (const c of cards) {
    c.el.addEventListener('dragstart', (e) => {
      dragged = c;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', c.issue.key);
      c.el.classList.add('dragging');
    });
    c.el.addEventListener('dragend', () => {
      dragged = null;
      c.el.classList.remove('dragging');
    });
  }

  const laneEls = lanes.map((lane) => {
    const el = h('section', { class: 'lane' },
      h('header', {}, h('span', {}, lane.name), lane.count),
      lane.cards);
    el.addEventListener('dragover', (e) => {
      if (!dragged) return;
      e.preventDefault(); // allows the drop
      el.classList.add('over');
    });
    el.addEventListener('dragleave', (e) => {
      if (!el.contains(e.relatedTarget)) el.classList.remove('over');
    });
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      el.classList.remove('over');
      if (dragged) move(dragged, lane);
    });
    return el;
  });

  // Quick filters, applied in the browser.
  const mine = h('input', { type: 'checkbox', id: 'board-mine' });
  const text = h('input', { type: 'search', placeholder: 'Filter cards…', 'aria-label': 'Filter cards' });
  function applyFilter() {
    const q = text.value.trim().toLowerCase();
    for (const c of cards) {
      const f = c.issue.fields;
      const haystack = `${c.issue.key} ${f.summary} ${f.assignee?.displayName || ''}`.toLowerCase();
      c.el.hidden = (mine.checked && f.assignee?.accountId !== me.accountId) || (q !== '' && !haystack.includes(q));
    }
    updateCounts();
  }
  mine.addEventListener('change', applyFilter);
  text.addEventListener('input', applyFilter);
  updateCounts();

  const project = board.location?.projectKey;
  return h('section', {},
    h('div', { class: 'list-head' },
      h('h1', {}, board.name),
      h('span', { class: 'muted' }, board.type),
      h('span', { class: 'actions' },
        project && h('a', { class: 'button', href: `/boards/${enc(project)}` }, 'Other boards'),
        h('a', { class: 'button', href: jiraLink(`/secure/RapidBoard.jspa?rapidView=${board.id}`), target: '_blank', rel: 'noopener noreferrer' }, 'Open in Jira ↗'))),
    sprints && h('p', { class: 'muted' }, sprints.length
      ? `Active sprint${sprints.length > 1 ? 's' : ''}: ${sprints.map((s) => s.name).join(', ')}`
      : 'This board has no active sprint.'),
    h('div', { class: 'row board-filters' }, text, h('label', { for: 'board-mine' }, mine, ' Only my issues')),
    truncated && h('p', { class: 'muted' }, `Showing only the first ${BOARD_ISSUE_LIMIT} issues.`),
    offBoard > 0 && h('p', { class: 'muted' }, `${offBoard} ${offBoard === 1 ? 'issue is' : 'issues are'} in statuses that have no column on this board.`),
    messages,
    h('div', { class: 'board' }, laneEls));
}

// Runs the transition that takes an issue into one of a lane's statuses, and
// returns the new status, or null if the user cancelled. If several
// transitions lead there, or the transition needs fields filled in, the user
// is asked.
async function transitionToLane(key, lane) {
  const { transitions } = await api(`/rest/api/2/issue/${enc(key)}/transitions`, { params: { expand: 'transitions.fields' } });
  const candidates = transitions.filter((t) => lane.statusIds.has(t.to?.id));
  if (!candidates.length) {
    throw new Error(`${key} cannot be moved to “${lane.name}” from its current status.`);
  }
  const needsFields = (t) => Object.values(t.fields || {}).some((m) => m.required);
  const choice = candidates.length === 1 && !needsFields(candidates[0])
    ? { transition: candidates[0], fields: {} }
    : await transitionDialog(key, lane.name, candidates);
  if (!choice) return null;

  await api(`/rest/api/3/issue/${enc(key)}/transitions`, {
    method: 'POST',
    body: { transition: { id: choice.transition.id }, ...(Object.keys(choice.fields).length ? { fields: choice.fields } : {}) },
  });
  return choice.transition.to;
}

// A modal dialog choosing between transitions and filling in their required
// fields. Resolves to { transition, fields }, or null if cancelled.
function transitionDialog(key, laneName, candidates) {
  return new Promise((resolve) => {
    let result = null;
    let inputs = [];
    const select = h('select', { id: 'dialog-transition' },
      candidates.map((t) => h('option', { value: t.id }, t.name === t.to?.name ? t.name : `${t.name} → ${t.to?.name}`)));
    const fieldsBox = h('div');
    const chosen = () => candidates.find((t) => t.id === select.value);
    const showFields = () => {
      inputs = Object.entries(chosen().fields || {}).filter(([, m]) => m.required).map(([id, m]) => fieldInput(id, m));
      fieldsBox.replaceChildren(...inputs.map((i) => i.el));
    };
    select.addEventListener('change', showFields);
    showFields();

    const dialog = h('dialog', { class: 'dialog' },
      // A form with method "dialog" closes the dialog when submitted.
      h('form', { method: 'dialog', onsubmit: () => { result = { transition: chosen(), fields: collect(inputs) }; } },
        h('h2', {}, `Move ${key} to “${laneName}”`),
        candidates.length > 1 && h('div', { class: 'field' }, h('label', { for: 'dialog-transition' }, 'Transition'), select),
        fieldsBox,
        h('div', { class: 'row' },
          h('button', { type: 'submit', class: 'primary' }, 'Move'),
          h('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'))));
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(result);
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

// ---------------------------------------------------------------------------
// Credentials

function settingsView() {
  if (status.fromEnvironment) {
    return h('section', { class: 'settings' }, h('h1', {}, 'Settings'),
      h('p', {}, 'Signed in as ', h('strong', {}, status.email), ', using the JIRAZILLA_EMAIL and JIRAZILLA_TOKEN environment variables. To change account, change those and restart Jirazilla.'));
  }

  const email = h('input', { type: 'email', id: 'setup-email', required: true, autocomplete: 'username', value: status.email || '' });
  const token = h('input', { type: 'password', id: 'setup-token', required: true, autocomplete: 'off' });
  const signOut = status.configured && h('button', {
    type: 'button',
    onclick: async () => {
      await api('/api/logout', { method: 'POST' });
      status = await api('/api/status');
      me = null;
      updateUserArea();
      route();
    },
  }, 'Sign out');

  return h('section', { class: 'settings', 'data-title': status.configured ? 'Settings' : 'Sign in' },
    h('h1', {}, status.configured ? 'Settings' : 'Welcome to Jirazilla'),
    me && h('p', {}, 'Signed in to ', status.baseUrl, ' as ', person(me), ' (', status.email, ').'),
    status.configured && !me && h('p', { class: 'error' }, 'Could not sign in to Jira with the saved API token. It may have been revoked, or Jira may be unreachable; if it was revoked, enter a new one.'),
    h('p', {}, 'Jirazilla signs in to ', h('code', {}, status.baseUrl), ' with your Atlassian account email address and an API token. ',
      'Jira Cloud does not let programs use your password.'),
    h('ol', {},
      h('li', {}, 'Open ', h('a', { href: status.tokenUrl, target: '_blank', rel: 'noopener noreferrer' }, 'your Atlassian API tokens page'), '.'),
      h('li', {}, 'Choose ', h('em', {}, 'Create API token'), ', name it e.g. “Jirazilla”, and copy it.'),
      h('li', {}, 'Paste it below. It is saved on this computer only, readable only by you, and you can revoke it on that page at any time.')),
    h('form', {
      class: 'narrow-form',
      onsubmit: submitting(async () => {
        me = await api('/api/setup', { method: 'POST', body: { email: email.value, token: token.value } });
        status = await api('/api/status');
        updateUserArea();
        navigate('/');
      }),
    },
    h('div', { class: 'field' }, h('label', { for: 'setup-email' }, 'Email address'), email),
    h('div', { class: 'field' }, h('label', { for: 'setup-token' }, 'API token'), token),
    h('div', { class: 'row' }, h('button', { type: 'submit', class: 'primary' }, 'Save'), signOut)));
}

// ---------------------------------------------------------------------------
// Navigation
//
// Pages have the same paths as on Jira where Jira has an equivalent page, so
// that a Jira URL works here with just the host changed, and vice versa:
//
//   /browse/UIIN-123                            an issue
//   /browse/UIIN                                a project's open issues
//   /issues/?jql=…                              a search
//   /jira/software/c/projects/UIIN/boards/42    a board
//
// Jira's other URLs for projects and boards are accepted too, and changed to
// those. Jirazilla's own pages are /, /boards, /boards/UIIN, /create,
// /create/UIIN, /settings, and /board/42 for a board not in a project.
// The server (server.go) also sends Jira's classic board URLs here.

const issuePath = (key) => `/browse/${key}`;
const projectPath = (key) => `/browse/${key}`;
const searchPath = (jql) => `/issues/?jql=${enc(jql)}`;
const boardPath = (b) => (b.location?.projectKey
  ? `/jira/software/c/projects/${enc(b.location.projectKey)}/boards/${b.id}`
  : `/board/${b.id}`);

const KEY = '[A-Za-z][A-Za-z0-9_]*';
const dec = decodeURIComponent;

// Each has a pattern for the path, and either view(match, query), giving the
// page, or redirect(match), giving the path it is better known by. `query`
// lists the parameters a page uses; others are dropped from the URL (e.g. the
// tracking parameter in links in Jira's emails).
const routes = [
  { re: /^\/$/, view: myIssues },
  { re: new RegExp(`^/browse/(${KEY}-\\d+)/?$`), view: (m) => issueView(m[1].toUpperCase()), query: ['focusedCommentId'] },
  { re: new RegExp(`^/browse/(${KEY})/?$`), view: (m) => projectIssues(m[1].toUpperCase()) },
  { re: /^\/issues\/?$/, view: (m, q) => (q.get('jql') ? search(q.get('jql')) : myIssues()), query: ['jql'] },
  { re: /^\/jira\/software\/(?:c\/)?projects\/[^/]+\/boards\/(\d+)(?:\/.*)?$/, view: (m) => boardView(m[1]), wide: true },
  { re: /^\/board\/(\d+)$/, view: (m) => boardView(m[1]), wide: true },
  { re: /^\/jira\/(?:software|core|servicedesk)\/(?:c\/)?projects\/([^/]+)(?:\/.*)?$/, redirect: (m) => projectPath(m[1]) },
  { re: /^\/projects\/([^/]+)(?:\/.*)?$/, redirect: (m) => projectPath(m[1]) },
  { re: /^\/jira\/your-work\/?$/, redirect: () => '/' },
  { re: /^\/create(?:\/([^/]+))?$/, view: (m) => createView(m[1] && dec(m[1])) },
  { re: /^\/boards(?:\/([^/]+))?$/, view: (m) => boardsView(m[1] && dec(m[1])) },
  { re: /^\/settings$/, view: settingsView },
];

const findRoute = (path) => routes.find((r) => r.re.test(path));

// Goes to a page of the UI, adding it to the browser's history (or, with
// replace, in place of the current one).
function navigate(path, { replace = false } = {}) {
  history[replace ? 'replaceState' : 'pushState'](null, '', path);
  if (!replace) window.scrollTo(0, 0);
  route();
}

// Links to pages of the UI are followed without reloading the page. Links
// that open elsewhere, or that are clicked with a modifier key (e.g. to open
// them in a new tab), are left to the browser.
function followLinks(event) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const a = event.target.closest('a[href]');
  if (!a || a.target || a.hasAttribute('download')) return;
  const url = new URL(a.href);
  if (url.origin !== location.origin || !findRoute(url.pathname)) return;
  // A link to a place within the current page.
  if (url.hash && url.pathname === location.pathname && url.search === location.search) return;
  event.preventDefault();
  // A link to a comment on the issue already shown.
  if (url.pathname === location.pathname && url.searchParams.has('focusedCommentId')) {
    history.pushState(null, '', url.pathname + url.search);
    focusComment();
    return;
  }
  navigate(url.pathname + url.search);
}

// Links from before pages had paths, e.g. #/issue/UIIN-123.
function legacyPath(hash) {
  const old = hash.replace(/^#\/?/, '');
  let m;
  if ((m = old.match(/^(?:issue|project)\/([^/]+)$/))) return `/browse/${m[1]}`;
  if ((m = old.match(/^search\/(.+)$/))) return searchPath(searchJql(dec(m[1])));
  return `/${old}`;
}

let renderCount = 0;

async function route() {
  if (location.hash.startsWith('#/')) {
    history.replaceState(null, '', legacyPath(location.hash));
  }
  const path = location.pathname;
  if ((!status.configured || !me) && path !== '/settings') {
    navigate('/settings', { replace: true });
    return;
  }
  const found = findRoute(path);
  if (found?.redirect) {
    navigate(found.redirect(path.match(found.re)), { replace: true });
    return;
  }
  if (found && location.search) {
    const params = new URLSearchParams(location.search);
    const wanted = found.query || [];
    if ([...params.keys()].some((k) => !wanted.includes(k))) {
      const kept = new URLSearchParams([...params].filter(([k]) => wanted.includes(k)));
      history.replaceState(null, '', `${path}${kept.toString() ? `?${kept}` : ''}${location.hash}`);
    }
  }
  const n = ++renderCount;
  app.classList.toggle('wide', Boolean(found?.wide)); // boards use the full window width
  app.replaceChildren(h('p', { class: 'muted' }, 'Loading…'));
  let content;
  let pageTitle;
  try {
    content = found
      ? await found.view(path.match(found.re), new URLSearchParams(location.search))
      : h('section', {}, h('h1', {}, 'No such page'),
        h('p', {}, 'Jirazilla has no page at this address. ',
          h('a', { href: jiraLink(path + location.search), target: '_blank', rel: 'noopener noreferrer' }, 'Open it in Jira ↗')));
    // A view may name itself with a data-title attribute; otherwise its
    // main heading does.
    pageTitle = content.dataset.title || content.querySelector('h1')?.textContent || content.textContent;
  } catch (e) {
    content = errorBox(e);
    pageTitle = 'Error';
  }
  if (n !== renderCount) return; // the user has since moved on
  app.replaceChildren(content);
  document.title = pageTitle ? `${pageTitle} – Jirazilla` : 'Jirazilla';
  focusComment();
}

// Scrolls to and highlights the comment that the URL names, if any, as Jira
// does: "?focusedCommentId=123", or "#comment-123" in older links.
function focusComment() {
  const id = new URLSearchParams(location.search).get('focusedCommentId') ?? location.hash.match(/^#comment-(\d+)$/)?.[1];
  for (const el of document.querySelectorAll('.comment.focused')) el.classList.remove('focused');
  const el = id && document.getElementById(`comment-${id}`);
  if (!el) return;
  el.classList.add('focused');
  el.scrollIntoView({ block: 'start' });
}

const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;

function setupNav() {
  const searchInput = document.getElementById('search-input');
  document.getElementById('search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = searchInput.value.trim();
    if (!q) return;
    navigate(ISSUE_KEY.test(q) ? issuePath(q.toUpperCase()) : searchPath(searchJql(q)));
  });

  const projectInput = document.getElementById('project-input');
  const datalist = document.getElementById('project-list');
  projectInput.addEventListener('focus', async () => {
    if (datalist.children.length) return;
    const list = await getProjects().catch(() => []);
    datalist.replaceChildren(...list.map((p) => h('option', { value: p.key }, p.name)));
  });
  document.getElementById('project-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = projectInput.value.trim().toLowerCase();
    if (!q) return;
    const list = await getProjects().catch(() => []);
    const p = list.find((x) => x.key.toLowerCase() === q) || list.find((x) => x.name.toLowerCase().includes(q));
    navigate(projectPath(enc(p ? p.key : projectInput.value.trim().toUpperCase())));
    projectInput.value = '';
    projectInput.blur();
  });

  document.addEventListener('click', followLinks);
  window.addEventListener('popstate', route);
}

function updateUserArea() {
  const area = document.getElementById('user');
  area.replaceChildren(me
    ? h('a', { href: '/settings', title: 'Settings' }, person(me))
    : h('a', { href: '/settings' }, 'Sign in'));
}

async function init() {
  try {
    status = await api('/api/status');
    if (status.configured) me = await api('/rest/api/2/myself').catch(() => null);
  } catch (e) {
    app.replaceChildren(errorBox(e));
    return;
  }
  setupNav();
  updateUserArea();
  route();
}

init();
