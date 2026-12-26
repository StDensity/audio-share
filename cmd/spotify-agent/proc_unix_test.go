//go:build unix

package main

import (
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestParseProcStat(t *testing.T) {
	rest := []string{"S", "1", "1234", "1234"}
	for len(rest) < 19 {
		rest = append(rest, "0")
	}
	rest = append(rest, "98765")
	raw := "1234 (spotify (main)) " + strings.Join(rest, " ")

	stat, err := parseProcStat(raw)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if stat.State != 'S' || stat.PGID != 1234 || stat.StartTime != 98765 {
		t.Fatalf("stat = %+v", stat)
	}

	if _, err := parseProcStat("garbage"); err == nil {
		t.Fatal("parseProcStat accepted garbage")
	}
}

func TestIsSpotifyMain(t *testing.T) {
	cases := []struct {
		name       string
		exe        string
		argv       []string
		spotifyBin string
		want       bool
	}{
		{
			name:       "packaged wrapper basename",
			exe:        "/usr/share/spotify/spotify",
			argv:       []string{"/usr/share/spotify/spotify"},
			spotifyBin: "/usr/bin/spotify",
			want:       true,
		},
		{
			name:       "exact path",
			exe:        "/opt/custom/myplayer",
			argv:       []string{"/opt/custom/myplayer"},
			spotifyBin: "/opt/custom/myplayer",
			want:       true,
		},
		{
			name:       "renderer helper",
			exe:        "/usr/share/spotify/spotify",
			argv:       []string{"/usr/share/spotify/spotify", "--type=renderer"},
			spotifyBin: "/usr/bin/spotify",
			want:       false,
		},
		{
			name:       "gpu helper",
			exe:        "/usr/share/spotify/spotify",
			argv:       []string{"/usr/share/spotify/spotify", "--type=gpu-process"},
			spotifyBin: "/usr/bin/spotify",
			want:       false,
		},
		{
			name:       "crashpad helper",
			exe:        "/usr/share/spotify/spotify",
			argv:       []string{"/usr/share/spotify/spotify", "--crashpad-handler"},
			spotifyBin: "/usr/bin/spotify",
			want:       false,
		},
		{
			name:       "wrong executable",
			exe:        "/usr/bin/other",
			argv:       []string{"/usr/bin/other"},
			spotifyBin: "/usr/bin/spotify",
			want:       false,
		},
		{
			name:       "empty cmdline",
			exe:        "/usr/share/spotify/spotify",
			argv:       nil,
			spotifyBin: "/usr/bin/spotify",
			want:       false,
		},
		{
			name:       "unrelated basename",
			exe:        "/tmp/not-spotify",
			argv:       []string{"/tmp/not-spotify"},
			spotifyBin: "spotify",
			want:       false,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isSpotifyMain(tc.exe, tc.argv, tc.spotifyBin); got != tc.want {
				t.Fatalf("isSpotifyMain = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestInspectProcessRejectsWrongUIDAndExecutable(t *testing.T) {
	uid := uint32(os.Getuid())
	if uid == ^uint32(0) {
		t.Skip("no other uid available")
	}
	if _, err := inspectProcess(os.Getpid(), "definitely-not-spotify", uid+1); !errors.Is(err, errProcUID) {
		t.Fatalf("wrong uid error = %v, want errProcUID", err)
	}
	if _, err := inspectProcess(os.Getpid(), "definitely-not-spotify", uid); !errors.Is(err, errProcIdentity) {
		t.Fatalf("wrong exe error = %v, want errProcIdentity", err)
	}
}

func TestProcessIdentityAliveDetectsReuse(t *testing.T) {
	info, err := describeProcess(os.Getpid())
	if err != nil {
		t.Fatalf("describe self: %v", err)
	}
	alive, err := processIdentityAlive(info)
	if err != nil || !alive {
		t.Fatalf("self alive = %v, err = %v", alive, err)
	}
	info.StartTime++
	alive, err = processIdentityAlive(info)
	if err != nil {
		t.Fatalf("reuse check: %v", err)
	}
	if alive {
		t.Fatal("processIdentityAlive accepted a reused PID")
	}
}

func TestInspectAdoptSignalAndWaitRealProcess(t *testing.T) {
	cmd, bin := startFakeSpotify(t)
	info, err := (unixProcTable{}).Lookup(cmd.Process.Pid, bin)
	if err != nil {
		t.Fatalf("Lookup: %v", err)
	}
	if info.Pid != cmd.Process.Pid {
		t.Fatalf("pid = %d, want %d", info.Pid, cmd.Process.Pid)
	}
	if info.PGID != cmd.Process.Pid {
		t.Fatalf("pgid = %d, want group leader %d", info.PGID, cmd.Process.Pid)
	}

	proc := (unixProcTable{}).Adopt(info)
	if alive, err := processIdentityAlive(info); err != nil || !alive {
		t.Fatalf("adopted process alive = %v err = %v", alive, err)
	}
	if err := proc.SignalGroup(SignalTERM); err != nil {
		t.Fatalf("SignalGroup: %v", err)
	}

	done := make(chan error, 1)
	go func() { done <- proc.Wait() }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Wait: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("adopted Wait hung after SIGTERM")
	}
	_ = cmd.Wait()
}

func TestProcScanFindsNoUnrelatedProcess(t *testing.T) {
	// In a test container there should be no process whose executable is named
	// "definitely-not-spotify"; the scan must not return the test binary.
	_, ok, err := (unixProcTable{}).Scan("definitely-not-spotify")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if ok {
		t.Fatal("Scan adopted an unrelated process")
	}
}

// TestSpotifyAdoptionHelperProcess is not a real test: it is re-executed by the
// adoption test through a copy of the test binary named "spotify".
func TestSpotifyAdoptionHelperProcess(t *testing.T) {
	if os.Getenv("SPOTIFY_AGENT_HELPER") != "1" {
		return
	}
	time.Sleep(2 * time.Minute)
}

func startFakeSpotify(t *testing.T) (*exec.Cmd, string) {
	t.Helper()
	src, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	dir := t.TempDir()
	bin := filepath.Join(dir, "spotify")
	in, err := os.Open(src)
	if err != nil {
		t.Fatalf("open test binary: %v", err)
	}
	defer func() { _ = in.Close() }()
	out, err := os.OpenFile(bin, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		t.Fatalf("create fake spotify: %v", err)
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		t.Fatalf("copy fake spotify: %v", err)
	}
	if err := out.Close(); err != nil {
		t.Fatalf("close fake spotify: %v", err)
	}

	cmd := exec.Command(bin, "-test.run=TestSpotifyAdoptionHelperProcess")
	cmd.Env = append(os.Environ(), "SPOTIFY_AGENT_HELPER=1")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Stdout = io.Discard
	cmd.Stderr = io.Discard
	if err := cmd.Start(); err != nil {
		t.Fatalf("start fake spotify: %v", err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	})
	return cmd, bin
}
