package main

import (
	"context"
	"embed"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/http/httputil"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

//go:embed web
var webFiles embed.FS

const tokenPageURL = "https://id.atlassian.com/manage-profile/security/api-tokens"

// The page may only run its own scripts, so that any markup in Jira content
// that slipped through Jira's own sanitising could not run script here.
// Images may come from anywhere, as avatars are served from Atlassian's CDN.
const contentSecurityPolicy = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
	"img-src 'self' data: https:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"

type server struct {
	base       *url.URL // the Jira site, e.g. https://folio-org.atlassian.net
	configPath string
	fromEnv    bool // credentials come from the environment, so cannot be changed here
	hosts      map[string]bool
	client     *http.Client

	mu    sync.RWMutex
	creds *Credentials // nil until the user has supplied them
}

func newServer(base *url.URL, configPath string, creds *Credentials, fromEnv bool, port string) *server {
	return &server{
		base:       base,
		configPath: configPath,
		fromEnv:    fromEnv,
		creds:      creds,
		client:     &http.Client{Timeout: 30 * time.Second},
		hosts: map[string]bool{
			"127.0.0.1:" + port: true,
			"localhost:" + port: true,
			"[::1]:" + port:     true,
		},
	}
}

func (s *server) credentials() *Credentials {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.creds
}

func (s *server) setCredentials(c *Credentials) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.creds = c
}

func (s *server) handler() http.Handler {
	static, err := fs.Sub(webFiles, "web")
	if err != nil {
		panic(err)
	}
	files := http.FileServerFS(static)
	proxy := s.newProxy()

	mux := http.NewServeMux()
	// The UI's own files, and otherwise the UI's page itself: the UI's pages
	// have the same paths as Jira's (e.g. /browse/UIIN-123), so that a Jira
	// URL works here with just the host changed. app.js sorts out which page
	// a path is.
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			writeError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		if _, err := fs.Stat(static, strings.TrimPrefix(r.URL.Path, "/")); r.URL.Path == "/" || err == nil {
			files.ServeHTTP(w, r)
			return
		}
		http.ServeFileFS(w, r, static, "index.html")
	})
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		writeError(w, http.StatusNotFound, "no such API")
	})
	mux.HandleFunc("GET /api/status", s.handleStatus)
	mux.HandleFunc("POST /api/setup", s.handleSetup)
	mux.HandleFunc("POST /api/logout", s.handleLogout)
	mux.HandleFunc("GET /secure/RapidBoard.jspa", handleRapidBoard)

	// Jira's REST API and its boards ("agile") API, plus the read-only paths
	// that Jira's rendered HTML refers to: attachments, thumbnails, avatars
	// and icons. Because these are served at the same paths as on Jira,
	// relative links in that HTML work.
	mux.Handle("/rest/api/2/", proxy)
	mux.Handle("/rest/api/3/", proxy)
	mux.Handle("/rest/agile/1.0/", proxy)
	mux.Handle("GET /secure/", proxy)
	mux.Handle("GET /images/", proxy)

	return s.guard(mux)
}

// guard protects the user's Jira access from other web pages open in the
// same browser. Checking Host defeats DNS rebinding, in which a hostile
// site's name is made to resolve to this machine. Requiring a custom header
// on anything that can change data defeats cross-site request forgery: a
// page on another origin cannot add one without a CORS preflight, which this
// server never approves.
func (s *server) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.hosts[r.Host] {
			writeError(w, http.StatusMisdirectedRequest, "Jirazilla must be reached at 127.0.0.1 or localhost")
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			if r.Header.Get("X-Jirazilla") != "1" || !s.sameOrigin(r.Header.Get("Origin")) {
				writeError(w, http.StatusForbidden, "request did not come from Jirazilla")
				return
			}
		}
		h := w.Header()
		h.Set("Content-Security-Policy", contentSecurityPolicy)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		next.ServeHTTP(w, r)
	})
}

// sameOrigin reports whether an Origin header names this server. An absent
// header is accepted, as the custom-header check already rules out other
// sites.
func (s *server) sameOrigin(origin string) bool {
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	return err == nil && u.Scheme == "http" && s.hosts[u.Host]
}

func (s *server) newProxy() *httputil.ReverseProxy {
	return &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(s.base)
			out := pr.Out.Header
			// Nothing of the browser's own identity goes to Jira: it is
			// the user's token that authenticates.
			for _, name := range []string{"Cookie", "Origin", "Referer", "Authorization", "X-Jirazilla"} {
				out.Del(name)
			}
			out.Set("User-Agent", "jirazilla")
			// Jira applies its own anti-forgery check to some writes from
			// browsers; this request is not from one.
			out.Set("X-Atlassian-Token", "no-check")
			if c := s.credentials(); c != nil {
				pr.Out.SetBasicAuth(c.Email, c.Token)
			}
		},
		ModifyResponse: func(resp *http.Response) error {
			resp.Header.Del("Set-Cookie")
			// Would make the browser pop up its own login dialog.
			resp.Header.Del("WWW-Authenticate")
			if loc := resp.Header.Get("Location"); loc != "" {
				resp.Header.Set("Location", s.localURL(loc))
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			writeError(w, http.StatusBadGateway, "could not reach Jira: "+err.Error())
		},
	}
}

// localURL turns an absolute URL on the Jira site into a path on this server,
// so that following it goes through the proxy; other URLs are unchanged.
func (s *server) localURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != s.base.Scheme || u.Host != s.base.Host {
		return raw
	}
	return u.RequestURI()
}

func (s *server) handleStatus(w http.ResponseWriter, r *http.Request) {
	c := s.credentials()
	status := map[string]any{
		"configured":      c != nil,
		"baseUrl":         s.base.String(),
		"tokenUrl":        tokenPageURL,
		"fromEnvironment": s.fromEnv,
	}
	if c != nil {
		status["email"] = c.Email
	}
	writeJSON(w, http.StatusOK, status)
}

// handleSetup checks the supplied credentials against Jira before saving
// them, and responds with the user's Jira profile.
func (s *server) handleSetup(w http.ResponseWriter, r *http.Request) {
	if s.fromEnv {
		writeError(w, http.StatusConflict, "the credentials are set by JIRAZILLA_EMAIL and JIRAZILLA_TOKEN; change them there")
		return
	}
	var body struct {
		Email string `json:"email"`
		Token string `json:"token"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request: "+err.Error())
		return
	}
	c := &Credentials{Email: strings.TrimSpace(body.Email), Token: strings.TrimSpace(body.Token)}
	if c.Email == "" || c.Token == "" {
		writeError(w, http.StatusBadRequest, "both an email address and an API token are needed")
		return
	}

	profile, code, err := s.fetchMyself(r.Context(), c)
	switch {
	case err != nil:
		writeError(w, http.StatusBadGateway, "could not reach Jira: "+err.Error())
		return
	case code == http.StatusUnauthorized || code == http.StatusForbidden:
		writeError(w, http.StatusBadRequest, "Jira did not accept that email address and API token")
		return
	case code != http.StatusOK:
		writeError(w, http.StatusBadGateway, fmt.Sprintf("Jira responded with status %d", code))
		return
	}

	if err := saveCredentials(s.configPath, c); err != nil {
		writeError(w, http.StatusInternalServerError, "could not save the credentials: "+err.Error())
		return
	}
	s.setCredentials(c)
	w.Header().Set("Content-Type", "application/json")
	// A failure here means the browser has gone away; there is no one to
	// tell, and the credentials are saved regardless.
	_, _ = w.Write(profile)
}

func (s *server) fetchMyself(ctx context.Context, c *Credentials) ([]byte, int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.base.JoinPath("/rest/api/2/myself").String(), nil)
	if err != nil {
		return nil, 0, err
	}
	req.SetBasicAuth(c.Email, c.Token)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "jirazilla")
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer func() { _ = resp.Body.Close() }() // the body has been read in full or failed already
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return body, resp.StatusCode, err
}

func (s *server) handleLogout(w http.ResponseWriter, r *http.Request) {
	if s.fromEnv {
		writeError(w, http.StatusConflict, "the credentials are set by JIRAZILLA_EMAIL and JIRAZILLA_TOKEN; unset them there")
		return
	}
	if err := deleteCredentials(s.configPath); err != nil {
		writeError(w, http.StatusInternalServerError, "could not remove the saved credentials: "+err.Error())
		return
	}
	s.setCredentials(nil)
	w.WriteHeader(http.StatusNoContent)
}

// handleRapidBoard sends Jira's classic board links, which are under the
// proxied /secure/ path, to the board's page in the UI.
func handleRapidBoard(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("rapidView")
	if !boardIDRe.MatchString(id) {
		http.Redirect(w, r, "/boards", http.StatusFound)
		return
	}
	http.Redirect(w, r, "/board/"+id, http.StatusFound)
}

var boardIDRe = regexp.MustCompile(`^[0-9]+$`)

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	// The status is already sent, so a failure here, normally the browser
	// having gone away, cannot be reported to it.
	_ = json.NewEncoder(w).Encode(v)
}

// writeError reports an error in the same shape as Jira's own errors, so the
// browser has only one format to understand.
func writeError(w http.ResponseWriter, code int, message string) {
	writeJSON(w, code, map[string][]string{"errorMessages": {message}})
}
