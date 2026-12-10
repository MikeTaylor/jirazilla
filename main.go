// Jirazilla is a simple, fast web front end to a Jira Cloud site. It runs on
// your own machine: a small local server holds your Jira API token and passes
// the browser's requests on to Jira with it, so the token never reaches the
// browser.
package main

import (
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

func main() {
	addr := flag.String("addr", "127.0.0.1:8765", "local address to listen on (must be a loopback address)")
	jira := flag.String("jira", "https://folio-org.atlassian.net", "base URL of the Jira Cloud site")
	noOpen := flag.Bool("no-open", false, "do not open a browser on startup")
	flag.Usage = usage
	flag.Parse()

	base, err := url.Parse(strings.TrimRight(*jira, "/"))
	if err != nil || (base.Scheme != "https" && base.Scheme != "http") || base.Host == "" {
		log.Fatalf("invalid Jira URL %q", *jira)
	}

	configPath, err := defaultConfigPath()
	if err != nil {
		log.Fatalf("cannot locate a configuration directory: %v", err)
	}
	creds, fromEnv, err := loadCredentials(configPath)
	if err != nil {
		log.Fatal(err)
	}

	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		log.Fatalf("cannot listen on %s: %v (is Jirazilla already running? Use --addr to pick another port)", *addr, err)
	}
	host, port, _ := net.SplitHostPort(ln.Addr().String())
	// Anyone who can reach the server can act in Jira as you, so it must
	// only be reachable from this machine.
	if ip := net.ParseIP(host); ip == nil || !ip.IsLoopback() {
		log.Fatalf("refusing to listen on %s: only loopback addresses such as 127.0.0.1 are allowed", host)
	}

	s := newServer(base, configPath, creds, fromEnv, port)
	appURL := "http://127.0.0.1:" + port + "/"
	fmt.Fprintf(os.Stderr, "Jirazilla is running at %s for %s (press Ctrl-C to stop)\n", appURL, base)
	if !*noOpen {
		openBrowser(appURL)
	}

	srv := &http.Server{Handler: s.handler(), ReadHeaderTimeout: 10 * time.Second}
	log.Fatal(srv.Serve(ln))
}

// usage prints the options in the "--name" form. The flag package accepts
// both "-name" and "--name", but its own help shows only the former.
func usage() {
	out := flag.CommandLine.Output()
	fmt.Fprintf(out, "Usage: %s [options]\n\nOptions:\n", filepath.Base(os.Args[0]))
	flag.VisitAll(func(f *flag.Flag) {
		arg, help := flag.UnquoteUsage(f)
		if arg != "" {
			arg = " " + arg
		}
		fmt.Fprintf(out, "  --%s%s\n    \t%s", f.Name, arg, help)
		if f.DefValue != "" && f.DefValue != "false" {
			fmt.Fprintf(out, " (default %q)", f.DefValue)
		}
		fmt.Fprintln(out)
	})
}

// openBrowser makes a best effort to open url; the URL is printed anyway, so
// failure is not reported.
func openBrowser(url string) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", url)
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	_ = cmd.Start()
}
