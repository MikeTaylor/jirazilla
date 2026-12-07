// Jirazilla front end. Every Jira call goes to the local server, which adds
// the user's credentials and passes it on to Jira (see server.go). Pages are
// addressed by the URL fragment, e.g. #/issue/UIIN-123.

const app = document.getElementById('app');

let status = null;   // from /api/status
let me = null;       // the user's Jira profile, once signed in
let projects = null; // all projects, loaded when first needed

const enc = encodeURIComponent;

// ---------------------------------------------------------------------------
// DOM and API helpers

// h('a', { href: '#/' }, 'text', child, ...) builds an element. Strings are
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

const issueLink = (key) => h('a', { href: `#/issue/${key}` }, key);

const names = (list) => (list?.length ? list.map((x) => x.name).join(', ') : null);

// Jira-rendered HTML, with its links adjusted: links to issues open in
// Jirazilla, attachments go through the local server, and other Jira pages
// open in Jira itself.
function jiraHtml(html) {
  const div = h('div', { class: 'jira-html', html });
  for (const el of div.querySelectorAll('[src]')) el.setAttribute('src', local(el.getAttribute('src')));
  for (const a of div.querySelectorAll('a[href]')) {
    const href = local(a.getAttribute('href'));
    const issue = href.match(/^\/browse\/([A-Z][A-Z0-9_]*-\d+)(?:[?#].*)?$/);
    if (issue) {
      a.setAttribute('href', `#/issue/${issue[1]}`);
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
    h('td', { class: 'summary' }, h('a', { href: `#/issue/${issue.key}` }, f.summary)),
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
    h('a', { class: 'button', href: `#/create/${p.key}` }, 'New issue'));
}

const jqlString = (s) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const looksLikeJql = (q) => /[=~<>]|\b(AND|OR|NOT|IN|IS|WAS|ORDER BY)\b/.test(q);

function search(q) {
  document.getElementById('search-input').value = q;
  const jql = looksLikeJql(q) ? q : `text ~ ${jqlString(q)} ORDER BY updated DESC`;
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

  return h('article', { class: 'issue' },
    h('div', { class: 'crumbs' },
      h('a', { href: `#/project/${f.project.key}` }, f.project.name), ' / ',
      f.parent && [issueLink(f.parent.key), ' / '],
      h('a', { href: jiraLink(`/browse/${issue.key}`), target: '_blank', rel: 'noopener noreferrer', title: 'Open in Jira' }, `${issue.key} ↗`)),
    h('h1', {}, f.summary),
    h('div', { class: 'issue-body' },
      h('div', { class: 'main' },
        section('Description', r.description ? jiraHtml(r.description) : h('p', { class: 'muted' }, 'No description.')),
        related.length > 0 && section('Related issues', h('table', { class: 'issues' }, h('tbody', {},
          related.map(([rel, i]) => h('tr', {},
            h('td', { class: 'muted nowrap' }, rel),
            h('td', { class: 'narrow' }, icon(i.fields.issuetype)),
            h('td', { class: 'key' }, issueLink(i.key)),
            h('td', { class: 'summary' }, i.fields.summary),
            h('td', {}, statusLozenge(i.fields.status))))))),
        section(`Comments (${comments.length})`,
          comments.map(commentView),
          commentForm(issue.key))),
      h('aside', { class: 'side' },
        h('dl', {}, details.filter(([, v]) => v != null && v !== '').map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])))));
}

function commentView(c) {
  return h('div', { class: 'comment', id: `comment-${c.id}` },
    h('div', { class: 'comment-head' },
      person(c.author, 'Unknown'), ' ',
      h('span', { class: 'muted', title: fmtDate(c.created) }, ago(c.created)),
      c.updated !== c.created && h('span', { class: 'muted', title: fmtDate(c.updated) }, ' (edited)')),
    jiraHtml(c.renderedBody || ''));
}

function commentForm(key) {
  const text = h('textarea', {
    rows: 5,
    required: true,
    placeholder: 'Add a comment: @name to mention someone; Jira wiki markup such as *bold*, _italic_, {code}…{code}',
  });
  const mentions = mentionBox(text, key);
  return h('form', {
    class: 'comment-form',
    onsubmit: submitting(async () => {
      await api(`/rest/api/2/issue/${enc(key)}/comment`, { method: 'POST', body: { body: mentions.toMarkup(text.value) } });
      route();
    }),
  }, mentions.el, h('div', {}, h('button', { type: 'submit' }, 'Comment')));
}

// Offers people to mention while "@partialname" is being typed in a textarea,
// choosing from those who can see the issue. A chosen person appears in the
// text as "@Display Name"; toMarkup() turns those into the
// "[~accountid:…]" form that Jira's wiki markup uses for mentions.
function mentionBox(textarea, issueKey) {
  const list = h('ul', { class: 'mention-list', role: 'listbox', hidden: true });
  const chosen = new Map(); // "@Display Name" → accountId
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

  function toMarkup(text) {
    // Longest names first, so that "@Ann Smithers" is not taken for
    // "@Ann Smith" followed by "ers".
    const labels = [...chosen.keys()].sort((a, b) => b.length - a.length);
    return labels.reduce((t, label) => t.split(label).join(`[~accountid:${chosen.get(label)}]`), text);
  }

  return { el: h('div', { class: 'mention-wrap' }, textarea, list), toMarkup };
}

// Moving an issue to another status. Some transitions require fields to be
// filled in (e.g. a resolution); those are asked for once one is chosen.
function transitionControl(key, transitions) {
  if (!transitions.length) return null;
  const select = h('select', { 'aria-label': 'Change status' },
    h('option', { value: '' }, 'Move to…'),
    transitions.map((t) => h('option', { value: t.id }, t.name === t.to?.name ? t.name : `${t.name} → ${t.to?.name}`)));
  const fieldsBox = h('div');
  let inputs = [];
  select.addEventListener('change', () => {
    const t = transitions.find((x) => x.id === select.value);
    inputs = Object.entries(t?.fields || {}).filter(([, m]) => m.required).map(([id, m]) => fieldInput(id, m));
    fieldsBox.replaceChildren(...inputs.map((i) => i.el));
  });
  return h('form', {
    class: 'inline-form',
    onsubmit: submitting(async () => {
      if (!select.value) return;
      const fields = collect(inputs);
      await api(`/rest/api/2/issue/${enc(key)}/transitions`, {
        method: 'POST',
        body: { transition: { id: select.value }, ...(Object.keys(fields).length ? { fields } : {}) },
      });
      route();
    }),
  }, h('div', { class: 'row' }, select, h('button', { type: 'submit' }, 'Move')), fieldsBox);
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
// value() gives the field's value in the form Jira expects, or undefined.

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
    const long = id === 'description' || schema.custom?.endsWith(':textarea');
    input = long
      ? h('textarea', { id: inputId, rows: 8, required: meta.required })
      : h('input', { id: inputId, type: 'text', required: meta.required });
    value = () => input.value.trim() || undefined;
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
        const created = await api('/rest/api/2/issue', { method: 'POST', body: { fields } });
        location.hash = `#/issue/${created.key}`;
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

  return h('section', { class: 'settings' },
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
        location.hash = '#/';
      }),
    },
    h('div', { class: 'field' }, h('label', { for: 'setup-email' }, 'Email address'), email),
    h('div', { class: 'field' }, h('label', { for: 'setup-token' }, 'API token'), token),
    h('div', { class: 'row' }, h('button', { type: 'submit', class: 'primary' }, 'Save'), signOut)));
}

// ---------------------------------------------------------------------------
// Navigation

const routes = [
  [/^$/, myIssues],
  [/^project\/([^/]+)$/, (key) => projectIssues(decodeURIComponent(key))],
  [/^search\/(.+)$/, (q) => search(decodeURIComponent(q))],
  [/^issue\/([^/]+)$/, (key) => issueView(decodeURIComponent(key).toUpperCase())],
  [/^create(?:\/([^/]+))?$/, (key) => createView(key && decodeURIComponent(key))],
  [/^settings$/, settingsView],
];

let renderCount = 0;

async function route() {
  const path = location.hash.replace(/^#\/?/, '');
  if ((!status.configured || !me) && path !== 'settings') {
    location.hash = '#/settings';
    return;
  }
  const n = ++renderCount;
  const found = routes.find(([re]) => re.test(path));
  app.replaceChildren(h('p', { class: 'muted' }, 'Loading…'));
  let content;
  try {
    content = found ? await found[1](...path.match(found[0]).slice(1)) : h('p', {}, 'No such page.');
  } catch (e) {
    content = errorBox(e);
  }
  if (n === renderCount) app.replaceChildren(content); // unless the user has since moved on
}

const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;

function setupNav() {
  const searchInput = document.getElementById('search-input');
  document.getElementById('search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = searchInput.value.trim();
    if (!q) return;
    location.hash = ISSUE_KEY.test(q) ? `#/issue/${q.toUpperCase()}` : `#/search/${enc(q)}`;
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
    location.hash = `#/project/${enc(p ? p.key : projectInput.value.trim().toUpperCase())}`;
    projectInput.value = '';
    projectInput.blur();
  });
}

function updateUserArea() {
  const area = document.getElementById('user');
  area.replaceChildren(me
    ? h('a', { href: '#/settings', title: 'Settings' }, person(me))
    : h('a', { href: '#/settings' }, 'Sign in'));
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
  window.addEventListener('hashchange', route);
  route();
}

init();
