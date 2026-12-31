package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"

	"github.com/gwenaf/linos/internal/game"
	"github.com/gwenaf/linos/internal/network"
)

var web = fstest.MapFS{
	"index.html":    {Data: []byte("<div id=app></div>")},
	"assets/app.js": {Data: []byte("console.log('linos')")},
}

type request struct {
	name, path, remote string
	want               int
	body               string
}

func check(t *testing.T, h http.Handler, cases []request) {
	t.Helper()
	for _, tc := range cases {
		req := httptest.NewRequest("GET", tc.path, nil)
		req.RemoteAddr, req.Host = tc.remote, "localhost:7777"
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != tc.want || !strings.Contains(rec.Body.String(), tc.body) {
			t.Errorf("%s: %d %q, want %d containing %q", tc.name, rec.Code, rec.Body.String(), tc.want, tc.body)
		}
	}
}

const local, phone = "127.0.0.1:5000", "192.168.1.20:5000"

func TestPages(t *testing.T) {
	h := New(game.NewRoom(t.TempDir()), web, Options{})
	check(t, h, []request{
		{"health", "/health", phone, http.StatusOK, "ok"},
		{"control page", "/control", local, http.StatusOK, "id=app"},
		{"host page", "/host", local, http.StatusOK, "id=app"},
		{"play page", "/play", phone, http.StatusOK, "id=app"},
		{"asset", "/assets/app.js", phone, http.StatusOK, "linos"},
		{"root on host", "/", local, http.StatusFound, "/control"},
		{"root on phone", "/", phone, http.StatusFound, "/play"},
	})
}

func TestMedia(t *testing.T) {
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "basic"), 0o755)
	os.WriteFile(filepath.Join(dir, "basic", "manifest.json"), []byte(`{"version":1,"title":"B","tracks":[
		{"id":"t1","media":"a.mp3","guesses":[{"label":"Titre","type":"text","answers":["x"]}]},
		{"id":"t2","media":"b.mp3","guesses":[{"label":"Titre","type":"text","answers":["x"]}]},
		{"id":"t3","media":"c.mp3","guesses":[{"label":"Titre","type":"text","answers":["x"]}]},
		{"id":"t4","media":"d.mp3","guesses":[{"label":"Titre","type":"text","answers":["x"]}]}]}`), 0o644)
	os.WriteFile(filepath.Join(dir, "basic", "a.mp3"), []byte("audio"), 0o644)
	// An ID3v2.3 tag holding one APIC frame: the jacket, here the first bytes of a PNG or a text.
	jacket := func(picture string) []byte {
		body := "\x00image/png\x00\x03\x00" + picture
		frame := append([]byte{'A', 'P', 'I', 'C', 0, 0, 0, byte(len(body)), 0, 0}, body...)
		return append([]byte{'I', 'D', '3', 3, 0, 0, 0, 0, 0, byte(len(frame))}, frame...)
	}
	os.WriteFile(filepath.Join(dir, "basic", "b.mp3"), jacket("\x89PNG\r\n\x1a\n"), 0o644)
	os.WriteFile(filepath.Join(dir, "basic", "c.mp3"), jacket("<script>"), 0o644)
	os.WriteFile(filepath.Join(dir, "basic", "d.mp3"), jacket("RIFF\x00\x00\x00\x00WEBPVP8 "), 0o644)

	room := game.NewRoom(dir)
	ctrl := room.Connect(game.RoleControl)
	room.Receive(ctrl, game.NewMessage("join", nil))
	room.Receive(ctrl, game.NewMessage("configure", map[string]string{"pack": "basic"}))
	for m := range ctrl.Messages() {
		if m.Type == "configured" {
			break
		}
	}
	check(t, New(room, web, Options{}), []request{
		{"host machine", "/media/a.mp3", local, http.StatusOK, "audio"},
		{"phone", "/media/a.mp3", phone, http.StatusForbidden, ""},
		{"not in manifest", "/media/manifest.json", local, http.StatusNotFound, ""},
		{"jacket", "/cover/b.mp3", local, http.StatusOK, "PNG"},
		{"WebP jacket", "/cover/d.mp3", local, http.StatusOK, "WEBP"},
		{"jacket from a phone", "/cover/b.mp3", phone, http.StatusForbidden, ""},
		{"no jacket", "/cover/a.mp3", local, http.StatusNotFound, ""},
		{"jacket that is no picture", "/cover/c.mp3", local, http.StatusNotFound, ""},
		{"jacket of an unknown file", "/cover/z.mp3", local, http.StatusNotFound, ""},
	})
}

func TestJoinAndQR(t *testing.T) {
	h := New(game.NewRoom(t.TempDir()), web, Options{})
	check(t, h, []request{
		{"join from phone", "/api/join", phone, http.StatusForbidden, ""},
		{"qr", "/qr.png?data=http://192.168.1.10:7777/play", local, http.StatusOK, "PNG"},
		{"qr without data", "/qr.png", local, http.StatusBadRequest, ""},
		{"qr from phone", "/qr.png?data=x", phone, http.StatusForbidden, ""},
	})

	for host, port := range map[string]string{"localhost:7777": ":7777/play", "localhost": ":80/play"} {
		req := httptest.NewRequest("GET", "/api/join", nil)
		req.RemoteAddr, req.Host = local, host
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		var got struct{ URLs []string }
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
			t.Fatalf("join: %v (%s)", err, rec.Body)
		}
		for _, u := range got.URLs {
			if !strings.HasPrefix(u, "http://") || !strings.HasSuffix(u, port) {
				t.Errorf("Host %s: url %q, want http://<ip>%s", host, u, port)
			}
		}
	}

	// Reached by a name (or any address but the loopback), players are given that address, over
	// HTTPS when a proxy says so; on [::1] the local addresses stay. Here as an admin signed in.
	const token = "0123456789abcdef0123456789abcdef"
	admin := New(game.NewRoom(t.TempDir()), web, Options{AdminToken: token})
	join := func(host, proto string) string {
		req := httptest.NewRequest("GET", "/api/join", nil)
		req.RemoteAddr, req.Host = phone, host
		req.AddCookie(&http.Cookie{Name: adminCookie, Value: token})
		if proto != "" {
			req.Header.Set("X-Forwarded-Proto", proto)
		}
		rec := httptest.NewRecorder()
		admin.ServeHTTP(rec, req)
		// The join key, drawn at start, is checked by TestJoinKey.
		return regexp.MustCompile(`\?k=[A-Z0-9]+`).ReplaceAllString(strings.TrimSpace(rec.Body.String()), "")
	}
	for host, want := range map[string]string{
		"linos.example:49154": `{"urls":["http://linos.example:49154/play"]}`,
		"192.168.1.20:49154":  `{"urls":["http://192.168.1.20:49154/play"]}`,
	} {
		if got := join(host, ""); got != want {
			t.Errorf("Host %s: %s, want %s", host, got, want)
		}
	}
	if got := join("linos.example", "https"); got != `{"urls":["https://linos.example/play"]}` {
		t.Errorf("behind HTTPS: %s", got)
	}
	if got := join("[::1]:49154", ""); strings.Contains(got, "[::1]") {
		t.Errorf("loopback must give the local addresses: %s", got)
	}

	// In a container or behind a proxy, the address given at startup is the only one shown.
	h = New(game.NewRoom(t.TempDir()), web, Options{PublicURL: "https://quiz.example/"})
	check(t, h, []request{{"public address", "/api/join", local, http.StatusOK, `{"urls":["https://quiz.example/play"]}`}})
}

func TestFrontErrorReport(t *testing.T) {
	h := New(game.NewRoom(t.TempDir()), web, Options{})
	post := func(body string) int {
		req := httptest.NewRequest("POST", "/api/log", strings.NewReader(body))
		req.RemoteAddr = phone
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	if code := post(`{"page":"/play","message":"x is undefined","stack":"at play.tsx:1"}`); code != http.StatusNoContent {
		t.Errorf("valid report: %d, want 204", code)
	}
	if code := post("not json"); code != http.StatusBadRequest {
		t.Errorf("invalid report: %d, want 400", code)
	}
	if code := post(`{"message":"` + strings.Repeat("a", maxFrontReport) + `"}`); code != http.StatusBadRequest {
		t.Errorf("oversized report: %d, want 400", code)
	}
	// A flood is cut off: 3 reports were counted above.
	for range maxFrontReports - 3 {
		post(`{"message":"x"}`)
	}
	if code := post(`{"message":"x"}`); code != http.StatusTooManyRequests {
		t.Errorf("report past the limit: %d, want 429", code)
	}
}

func TestLogFileLimit(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "linos.log")
	os.WriteFile(path, []byte("old;"), 0o644)
	l, err := OpenLog(path, 10)
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range []string{"aaaa;", "bbbb;", "c;"} { // 4+5 bytes fit, the next starts a new file
		if _, err := l.Write([]byte(line)); err != nil {
			t.Fatal(err)
		}
	}
	l.Close()
	current, _ := os.ReadFile(path)
	previous, _ := os.ReadFile(path + ".1")
	if string(previous) != "old;aaaa;" || string(current) != "bbbb;c;" {
		t.Fatalf("linos.log = %q, linos.log.1 = %q", current, previous)
	}

	if _, err := OpenLog(dir, 10); err == nil {
		t.Fatal("a folder cannot be the journal")
	}
	l, _ = OpenLog(path, 1)
	defer l.Close()
	l.path = filepath.Join(dir, "gone", "linos.log") // the new file cannot be created
	if _, err := l.Write([]byte("x")); err == nil {
		t.Fatal("a journal that cannot restart must report it")
	}
}

func TestWebSocketThroughRequestLog(t *testing.T) {
	srv := httptest.NewServer(New(game.NewRoom(t.TempDir()), web, Options{}))
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http")+"/ws", nil)
	if err != nil {
		t.Fatalf("upgrade through the request logger: %v", err)
	}
	defer c.CloseNow()
	if err := wsjson.Write(ctx, c, game.NewMessage("join", nil)); err != nil {
		t.Fatal(err)
	}
	var m game.Message
	if err := wsjson.Read(ctx, c, &m); err != nil || m.Type != "welcome" {
		t.Fatalf("read = %v %v, want welcome", m, err)
	}
}

func TestNetworkHelpers(t *testing.T) {
	prev, prevAllow := network.Command, allowFirewall
	t.Cleanup(func() { network.Command, allowFirewall = prev, prevAllow })
	network.Command = func(string, ...string) ([]byte, error) { return []byte("Public"), nil }
	var fail error
	allowFirewall = func(string) error { return fail }
	h := New(game.NewRoom(t.TempDir()), web, Options{})

	check(t, h, []request{{"network info", "/api/network", local, http.StatusOK, `"hotspot":"192.168.137."`}})

	firewall := func(remote, origin string) int {
		req := httptest.NewRequest("POST", "/api/firewall", nil)
		req.RemoteAddr, req.Host = remote, "localhost:7777"
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	if code := firewall(phone, ""); code != http.StatusForbidden {
		t.Errorf("from phone: %d, want 403", code)
	}
	if code := firewall(local, "http://evil.example"); code != http.StatusForbidden {
		t.Errorf("cross-origin: %d, want 403", code)
	}
	if code := firewall(local, "http://localhost:7777"); code != http.StatusNoContent {
		t.Errorf("same origin: %d, want 204", code)
	}
	fail = errors.New("UAC refused")
	if code := firewall(local, ""); code != http.StatusInternalServerError {
		t.Errorf("refused prompt: %d, want 500", code)
	}
}

func TestStart(t *testing.T) {
	// The real launcher, on a harmless program.
	if err := Start("go", "version"); err != nil {
		t.Fatal(err)
	}
}

func TestOpenBrowser(t *testing.T) {
	oldStart, oldOS := Start, goos
	t.Cleanup(func() { Start, goos = oldStart, oldOS })
	var got []string
	Start = func(name string, args ...string) error {
		got = append(got, name+" "+strings.Join(args, " "))
		return nil
	}
	for _, goos = range []string{"windows", "darwin", "linux"} {
		OpenBrowser("http://localhost:7777/control")
	}
	want := []string{
		rundll32() + " url.dll,FileProtocolHandler http://localhost:7777/control",
		"open http://localhost:7777/control",
		"xdg-open http://localhost:7777/control",
	}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("commands = %q", got)
	}
}

func TestRundll32Path(t *testing.T) {
	t.Setenv("SystemRoot", "")
	if got := rundll32(); got != filepath.Join(`C:\Windows`, "System32", "rundll32.exe") {
		t.Fatalf("rundll32 without SystemRoot = %s", got)
	}
	t.Setenv("SystemRoot", `D:\Win`)
	if got := rundll32(); got != filepath.Join(`D:\Win`, "System32", "rundll32.exe") {
		t.Fatalf("rundll32 = %s", got)
	}
}

func TestImport(t *testing.T) {
	room := game.NewRoom(t.TempDir())
	h := New(room, web, Options{Edit: true})
	post := func(remote, origin, contentType string, body *bytes.Buffer) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", "/api/import?start=10&duration=20&via=device", body)
		req.RemoteAddr, req.Host = remote, "localhost:7777"
		req.Header.Set("Content-Type", contentType)
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	upload := func(name string) (*bytes.Buffer, string) {
		var buf bytes.Buffer
		w := multipart.NewWriter(&buf)
		part, _ := w.CreateFormFile("files", name)
		part.Write([]byte("audio"))
		w.Close()
		return &buf, w.FormDataContentType()
	}

	buf, ct := upload("Artist - Song.mp3")
	rec := post(local, "http://localhost:7777", ct, buf)
	var res struct {
		Pack   string
		Tracks int
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil || rec.Code != http.StatusOK || res.Tracks != 1 {
		t.Fatalf("import = %d %s", rec.Code, rec.Body)
	}
	if _, err := os.Stat(filepath.Join(room.PacksDir(), res.Pack, "manifest.json")); err != nil {
		t.Fatalf("imported pack not written: %v", err)
	}

	buf, ct = upload("song.mp3")
	if rec := post(phone, "", ct, buf); rec.Code != http.StatusForbidden {
		t.Errorf("from a phone: %d, want 403", rec.Code)
	}
	buf, ct = upload("song.mp3")
	if rec := post(local, "http://evil.example", ct, buf); rec.Code != http.StatusForbidden {
		t.Errorf("cross-origin: %d, want 403", rec.Code)
	}
	if rec := post(local, "", "text/plain", bytes.NewBufferString("x")); rec.Code != http.StatusBadRequest {
		t.Errorf("not multipart: %d, want 400", rec.Code)
	}
	buf, ct = upload("notes.txt")
	if rec := post(local, "", ct, buf); rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "no audio file") {
		t.Errorf("no audio: %d %s, want 400", rec.Code, rec.Body)
	}
}
