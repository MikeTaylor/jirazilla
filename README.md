# Jirazilla

A simple, fast, GitHub-style web front end to FOLIO's Jira
(<https://folio-org.atlassian.net>), or any other Jira Cloud site.

It covers the everyday things:

* your open issues, and any project's open issues;
* searching, by text, by JQL, or by typing an issue key;
* reading an issue with **all** its comments on one page;
* commenting in Markdown (with `@name` mentions), and editing or deleting
  your own comments;
* changing status, and assigning (including "Assign to me");
* linking an issue to others ("blocks", "relates to", etc.);
* creating issues;
* the boards set up in Jira, as lanes of cards: drag a card to another lane
  to change its status. To find boards, filter by name, or by several
  names separated by commas (e.g. `Thor, Sif, Odin`).

Anything else, such as editing fields, is a click away in Jira itself: each
issue page links to it.

Jirazilla's pages have the same addresses as Jira's, so a Jira link opens in
Jirazilla by changing just the start, e.g.
```
https://folio-org.atlassian.net/browse/UIIN-123
    -->   http://127.0.0.1:8765/browse/UIIN-123
```
This works for issues, projects,
searches (`/issues/?jql=…`) and boards. To have the links in Jira's
notification emails open in Jirazilla, a browser extension such as
[Redirector](https://addons.mozilla.org/firefox/addon/redirector/)
(by Einar Egilsson) can do this for you, with a rule like this one:

    Include pattern:  ^https://folio-org\.atlassian\.net/(?:jira/browse/|browse/(?=[^?#]+\?(?:.*&)?atlOrigin=))([^?#]+).*$
    Redirect to:      http://127.0.0.1:8765/browse/$1
    Pattern type:     Regular Expression

The emails' links have the form `/jira/browse/UILDP-199` or
`/browse/UILDP-199?atlOrigin=…`, while Jirazilla's own "Open in Jira" links
use a plain `/browse/UILDP-199`, so the rule only matches the former and
Jirazilla's links still go to Jira. The query string is dropped.


## Running it

Download the binary for your computer, then run it:

    ./jirazilla-darwin-arm64        # Mac with Apple silicon
    ./jirazilla-darwin-amd64        # Intel Mac
    ./jirazilla-linux-amd64
    jirazilla-windows-amd64.exe

It opens <http://127.0.0.1:8765/> in your browser. Stop it with Ctrl-C.

On a Mac, a downloaded binary is blocked the first time ("cannot be opened
because the developer cannot be verified"). Either right-click it in the
Finder and choose *Open*, or run `xattr -d com.apple.quarantine jirazilla-*`.

Options:

    --addr 127.0.0.1:8765   where to listen (loopback addresses only)
    --jira https://...      the Jira Cloud site
    --no-open               don't open a browser


## Signing in

The first time, Jirazilla asks for your Atlassian account email address and
an **API token**: Jira Cloud does not let programs sign in with a password.
Create a token at
<https://id.atlassian.com/manage-profile/security/api-tokens> and paste it in.
Jirazilla checks it with Jira, then saves it, readable only by you, in

* Linux: `~/.config/jirazilla/config.json`
* macOS: `~/Library/Application Support/jirazilla/config.json`
* Windows: `%AppData%\jirazilla\config.json`

You can revoke the token on that Atlassian page at any time. Alternatively,
set `JIRAZILLA_EMAIL` and `JIRAZILLA_TOKEN` in the environment, which take
precedence over the saved file.


## How it works

Browsers won't let a page call Jira's API directly, so Jirazilla is a small
local server. It serves the web UI and passes the UI's requests on to Jira
with your token added. The token never reaches the browser.

Because anything that can reach the server can act in Jira as you, it:

* listens only on a loopback address, so other computers cannot reach it;
* answers only requests addressed to `127.0.0.1` or `localhost`, which stops
  other web sites reaching it by DNS rebinding;
* accepts changes (comments, transitions, etc.) only with a header that other
  web sites' pages cannot send, which stops cross-site request forgery;
* passes on only Jira's REST API, and read-only requests for attachments,
  avatars and icons.

The code is a single Go program with no dependencies beyond the standard
library: `main.go` starts it, `server.go` is the server and proxy,
`config.go` handles the saved credentials, and `web/` is the UI, plain
JavaScript with no build step, built into the binary.

Jira's API takes no Markdown, so the UI converts what people type into
Atlassian Document Format, the JSON that Jira's REST API version 3 takes for
rich text (`web/markdown.js`). It parses the Markdown with
[marked](https://marked.js.org/) 18.3.0, a copy of which is in
`web/marked.esm.js` (MIT licence: `web/marked.LICENSE.md`). To update it,
replace that file with `lib/marked.esm.js` from a newer release of the
`marked` npm package.


## Building

    make          # build ./jirazilla for this computer
    make test     # vet and run the tests
    make dist     # build binaries for macOS, Linux and Windows in dist/

Requires Go 1.26 or later.


## Author

Mike Taylor <mike@indexdata.com> takes responsibility for this code, but it was pretty much all vibe-coded in Claude. I said I'd never do this, and I wouldn't for production code. I made this purely for my own sanity, after the most recent changes to Jira's own already-terrible Web UI meant that it hides the most recent comments on issues, which are obviously _the reason I wanted to look at the issue_. Sheesh. Look what you made me do, Jira.


