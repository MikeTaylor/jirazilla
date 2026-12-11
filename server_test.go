package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const testHost = "127.0.0.1:8765"

var goodCreds = Credentials{Email: "me@example.com", Token: "secret"}

// fakeJira records the last request it received. /rest/api/2/myself accepts
// only goodCreds; every other path answers 200 with a fixed body.
type fakeJira struct {
	*httptest.Server
	last *http.Request
	hits int
}

func newFakeJira(t *testing.T) *fakeJira {
	f := &fakeJira{}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.last = r.Clone(r.Context())
		f.hits++
		if r.URL.Path == "/rest/api/2/myself" {
			email, token, ok := r.BasicAuth()
			if !ok || email != goodCreds.Email || token != goodCreds.Token {
				w.Header().Set("WWW-Authenticate", `Basic realm="jira"`)
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"accountId":"abc","displayName":"Me"}`))
			return
		}
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	t.Cleanup(f.Close)
	return f
}

func newTestServer(t *testing.T, creds *Credentials) (*server, http.Handler, *fakeJira) {
	t.Helper()
	jira := newFakeJira(t)
	base, _ := url.Parse(jira.URL)
	s := newServer(base, filepath.Join(t.TempDir(), "jirazilla", "config.json"), creds, false, "8765")
	return s, s.handler(), jira
}

func do(h http.Handler, req *http.Request) *httptest.ResponseRecorder {
	if req.Host == "example.com" { // httptest's default
		req.Host = testHost
	}
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	return rr
}

func jiraWrite(method, path, body string) *http.Request {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("X-Jirazilla", "1")
	req.Header.Set("Origin", "http://"+testHost)
	req.Header.Set("Content-Type", "application/json")
	return req
}

func TestRejectsForeignHost(t *testing.T) {
	_, h, jira := newTestServer(t, &goodCreds)
	req := httptest.NewRequest("GET", "/rest/api/2/myself", nil)
	req.Host = "attacker.example:8765"
	rr := do(h, req)
	if rr.Code != http.StatusMisdirectedRequest {
		t.Errorf("status = %d, want %d", rr.Code, http.StatusMisdirectedRequest)
	}
	if jira.hits != 0 {
		t.Error("request was passed on to Jira")
	}
}

func TestWritesNeedJirazillaHeaderAndOrigin(t *testing.T) {
	_, h, jira := newTestServer(t, &goodCreds)

	noHeader := jiraWrite("POST", "/rest/api/2/issue/X-1/comment", `{}`)
	noHeader.Header.Del("X-Jirazilla")
	foreignOrigin := jiraWrite("POST", "/rest/api/2/issue/X-1/comment", `{}`)
	foreignOrigin.Header.Set("Origin", "https://attacker.example")

	for name, req := range map[string]*http.Request{"no header": noHeader, "foreign origin": foreignOrigin} {
		if rr := do(h, req); rr.Code != http.StatusForbidden {
			t.Errorf("%s: status = %d, want 403", name, rr.Code)
		}
	}
	if jira.hits != 0 {
		t.Fatal("a forged request was passed on to Jira")
	}

	if rr := do(h, jiraWrite("POST", "/rest/api/2/issue/X-1/comment", `{}`)); rr.Code != http.StatusOK {
		t.Errorf("genuine request: status = %d, want 200", rr.Code)
	}
	if jira.hits != 1 {
		t.Errorf("genuine request reached Jira %d times, want 1", jira.hits)
	}
}

func TestProxyAuthenticatesAndStripsBrowserIdentity(t *testing.T) {
	_, h, jira := newTestServer(t, &goodCreds)
	req := httptest.NewRequest("GET", "/rest/api/3/search/jql?jql=project%3DX", nil)
	req.Header.Set("Cookie", "session=browser")
	req.Header.Set("Authorization", "Bearer from-browser")
	req.Header.Set("Referer", "http://"+testHost+"/")
	rr := do(h, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rr.Code)
	}

	got := jira.last
	if got.URL.Path != "/rest/api/3/search/jql" || got.URL.Query().Get("jql") != "project=X" {
		t.Errorf("Jira received %s", got.URL)
	}
	if email, token, ok := got.BasicAuth(); !ok || email != goodCreds.Email || token != goodCreds.Token {
		t.Errorf("Jira received credentials %q/%q, want the user's", email, token)
	}
	for _, name := range []string{"Cookie", "Referer", "Origin", "X-Jirazilla"} {
		if v := got.Header.Get(name); v != "" {
			t.Errorf("Jira received %s: %q", name, v)
		}
	}
	if v := got.Header.Get("X-Atlassian-Token"); v != "no-check" {
		t.Errorf("X-Atlassian-Token = %q, want no-check", v)
	}
}

func TestProxyCleansResponses(t *testing.T) {
	jira := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Set-Cookie", "tracker=1")
		w.Header().Set("WWW-Authenticate", `Basic realm="jira"`)
		w.Header().Set("Location", "http://"+r.Host+"/secure/attachment/1/a.png?x=1")
		w.WriteHeader(http.StatusFound)
	}))
	defer jira.Close()
	base, _ := url.Parse(jira.URL)
	h := newServer(base, filepath.Join(t.TempDir(), "c.json"), &goodCreds, false, "8765").handler()

	rr := do(h, httptest.NewRequest("GET", "/secure/attachment/1/a.png", nil))
	if v := rr.Header().Get("Set-Cookie"); v != "" {
		t.Errorf("Set-Cookie passed through: %q", v)
	}
	if v := rr.Header().Get("WWW-Authenticate"); v != "" {
		t.Errorf("WWW-Authenticate passed through: %q", v)
	}
	if v := rr.Header().Get("Location"); v != "/secure/attachment/1/a.png?x=1" {
		t.Errorf("Location = %q, want it made local", v)
	}
}

func TestOnlyJiraContentIsProxied(t *testing.T) {
	_, h, jira := newTestServer(t, &goodCreds)
	for _, tc := range []struct {
		req  *http.Request
		want bool
	}{
		{httptest.NewRequest("GET", "/rest/agile/1.0/board/12/configuration", nil), true},
		{jiraWrite("POST", "/rest/api/2/issue/X-1/transitions", `{}`), true},
		{httptest.NewRequest("GET", "/secure/attachment/1/a.png", nil), true},
		{httptest.NewRequest("GET", "/rest/auth/1/session", nil), false},
		{httptest.NewRequest("GET", "/rest/agile/1.1/board", nil), false},
		{jiraWrite("POST", "/secure/attachment/1/a.png", ""), false},
		{jiraWrite("DELETE", "/images/icon.png", ""), false},
	} {
		jira.hits = 0
		rr := do(h, tc.req)
		if proxied := jira.hits > 0; proxied != tc.want {
			t.Errorf("%s %s: proxied = %v, want %v (status %d)", tc.req.Method, tc.req.URL.Path, proxied, tc.want, rr.Code)
		}
	}
}

func TestSetupVerifiesAndSavesCredentials(t *testing.T) {
	s, h, _ := newTestServer(t, nil)

	rr := do(h, jiraWrite("POST", "/api/setup", `{"email":"me@example.com","token":"wrong"}`))
	if rr.Code != http.StatusBadRequest {
		t.Errorf("bad token: status = %d, want 400", rr.Code)
	}
	if _, err := os.Stat(s.configPath); err == nil {
		t.Error("bad credentials were saved")
	}

	rr = do(h, jiraWrite("POST", "/api/setup", `{"email":" me@example.com ","token":"secret\n"}`))
	if rr.Code != http.StatusOK {
		t.Fatalf("good token: status = %d, want 200: %s", rr.Code, rr.Body)
	}
	if !strings.Contains(rr.Body.String(), `"displayName":"Me"`) {
		t.Errorf("response %s does not carry the user's profile", rr.Body)
	}

	info, err := os.Stat(s.configPath)
	if err != nil {
		t.Fatalf("credentials not saved: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Errorf("config file mode = %o, want 600", perm)
	}
	saved, fromEnv, err := loadCredentials(s.configPath)
	if err != nil || fromEnv || saved == nil || *saved != goodCreds {
		t.Errorf("reloaded %+v (fromEnv %v, err %v), want trimmed %+v", saved, fromEnv, err, goodCreds)
	}

	var status map[string]any
	if err := json.Unmarshal(do(h, httptest.NewRequest("GET", "/api/status", nil)).Body.Bytes(), &status); err != nil {
		t.Fatalf("decoding status: %v", err)
	}
	if status["configured"] != true || status["email"] != goodCreds.Email {
		t.Errorf("status after setup = %v", status)
	}
}

func TestLogoutForgetsCredentials(t *testing.T) {
	s, h, _ := newTestServer(t, nil)
	do(h, jiraWrite("POST", "/api/setup", `{"email":"me@example.com","token":"secret"}`))

	if rr := do(h, jiraWrite("POST", "/api/logout", "")); rr.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", rr.Code)
	}
	if _, err := os.Stat(s.configPath); err == nil {
		t.Error("config file still exists")
	}
	if s.credentials() != nil {
		t.Error("credentials still in use")
	}
}

func TestCredentialsFromEnvironmentCannotBeChanged(t *testing.T) {
	jira := newFakeJira(t)
	base, _ := url.Parse(jira.URL)
	h := newServer(base, filepath.Join(t.TempDir(), "c.json"), &goodCreds, true, "8765").handler()
	for _, path := range []string{"/api/setup", "/api/logout"} {
		if rr := do(h, jiraWrite("POST", path, `{"email":"a@b.c","token":"t"}`)); rr.Code != http.StatusConflict {
			t.Errorf("%s: status = %d, want 409", path, rr.Code)
		}
	}
}

func TestEnvironmentOverridesSavedCredentials(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.json")
	if err := saveCredentials(path, &Credentials{Email: "file@example.com", Token: "f"}); err != nil {
		t.Fatal(err)
	}
	t.Setenv("JIRAZILLA_EMAIL", "env@example.com")
	t.Setenv("JIRAZILLA_TOKEN", "e")
	c, fromEnv, err := loadCredentials(path)
	if err != nil || !fromEnv || c.Email != "env@example.com" {
		t.Errorf("got %+v, fromEnv %v, err %v; want the environment's", c, fromEnv, err)
	}
}

func TestServesUIAtJiraPaths(t *testing.T) {
	_, h, _ := newTestServer(t, &goodCreds)
	for _, path := range []string{"/browse/UIIN-123", "/browse/UIIN", "/issues/?jql=project%3DUIIN", "/jira/software/c/projects/UIIN/boards/42", "/settings"} {
		rr := do(h, httptest.NewRequest("GET", path, nil))
		body, _ := io.ReadAll(rr.Body)
		if rr.Code != http.StatusOK || !strings.Contains(string(body), "<title>Jirazilla</title>") {
			t.Errorf("GET %s = %d: %.100s", path, rr.Code, body)
		}
	}
	rr := do(h, httptest.NewRequest("GET", "/app.js", nil))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Header().Get("Content-Type"), "javascript") {
		t.Errorf("GET /app.js = %d, %s", rr.Code, rr.Header().Get("Content-Type"))
	}
	if rr := do(h, httptest.NewRequest("GET", "/api/nothing", nil)); rr.Code != http.StatusNotFound {
		t.Errorf("GET /api/nothing = %d, want 404", rr.Code)
	}
}

func TestClassicBoardLinksRedirect(t *testing.T) {
	_, h, _ := newTestServer(t, &goodCreds)
	for path, want := range map[string]string{
		"/secure/RapidBoard.jspa?rapidView=42&view=planning": "/board/42",
		"/secure/RapidBoard.jspa":                            "/boards",
	} {
		rr := do(h, httptest.NewRequest("GET", path, nil))
		if rr.Code != http.StatusFound || rr.Header().Get("Location") != want {
			t.Errorf("GET %s = %d to %q, want %q", path, rr.Code, rr.Header().Get("Location"), want)
		}
	}
}

func TestServesUI(t *testing.T) {
	_, h, _ := newTestServer(t, nil)
	rr := do(h, httptest.NewRequest("GET", "/", nil))
	body, _ := io.ReadAll(rr.Body)
	if rr.Code != http.StatusOK || !strings.Contains(string(body), "<title>Jirazilla</title>") {
		t.Errorf("GET / = %d: %.100s", rr.Code, body)
	}
	if csp := rr.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "script-src 'self'") {
		t.Errorf("Content-Security-Policy = %q", csp)
	}
}
