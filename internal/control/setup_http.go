package control

import (
	"net/http"
	"strings"
)

func (s *Server) handleSetupPage(w http.ResponseWriter, r *http.Request) {
	if !s.setup.pending() {
		if _, _, ok := s.auth.session(r); ok {
			http.Redirect(w, r, "/", http.StatusSeeOther)
			return
		}
		http.Redirect(w, r, "/login", http.StatusSeeOther)
		return
	}
	var msg string
	if code := r.URL.Query().Get("error"); code != "" {
		msg = "The setup code did not match. Check the control container logs and try again."
		switch code {
		case "ack":
			msg = "Confirm the Spotify setup acknowledgement before continuing."
		case "rate":
			msg = "Too many attempts. Wait a minute and try again."
		case "format":
			msg = "The setup form could not be read. Try again."
		case "unavailable":
			msg = "Setup has already been completed. Sign in with your control token."
		}
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if err := s.setupPage.Execute(w, struct {
		Error             string
		DiscoveryDisabled bool
	}{msg, s.cfg.discoveryDisabled}); err != nil {
		s.log.Error("render setup page", "error", err)
	}
}

func (s *Server) handleSetupComplete(w http.ResponseWriter, r *http.Request) {
	if !s.setup.pending() {
		http.Redirect(w, r, "/setup?error=unavailable", http.StatusSeeOther)
		return
	}
	if !s.sameOrigin(r) {
		s.log.Warn("rejected cross-origin setup claim", "origin", r.Header.Get("Origin"), "host", r.Host)
		http.Error(w, "cross-origin setup rejected", http.StatusForbidden)
		return
	}
	ip := clientIP(r)
	if !s.loginLimit.allowed(ip) {
		s.log.Warn("setup claim rate limited", "remote", ip)
		http.Redirect(w, r, "/setup?error=rate", http.StatusSeeOther)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	if err := r.ParseForm(); err != nil {
		http.Redirect(w, r, "/setup?error=format", http.StatusSeeOther)
		return
	}
	ack := strings.ToLower(strings.TrimSpace(r.PostFormValue("acknowledge")))
	acknowledged := ack == "on" || ack == "true" || ack == "1" || ack == "yes"
	if !s.cfg.discoveryDisabled && !acknowledged {
		http.Redirect(w, r, "/setup?error=ack", http.StatusSeeOther)
		return
	}
	claimed, already, err := s.setup.claim(r.PostFormValue("code"))
	if err != nil {
		s.log.Error("could not persist setup acknowledgement", "error", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	if already {
		http.Redirect(w, r, "/setup?error=unavailable", http.StatusSeeOther)
		return
	}
	if !claimed {
		s.loginLimit.fail(ip)
		s.log.Warn("failed setup claim", "remote", ip)
		http.Redirect(w, r, "/setup?error=code", http.StatusSeeOther)
		return
	}
	s.loginLimit.reset(ip)
	s.discoveryApproved.Store(s.setup.discoveryApproved())
	label := strings.TrimSpace(r.PostFormValue("device"))
	if label == "" {
		label = "Browser session"
	}
	session, csrf, expires, err := s.auth.issueSession(sessionRolePrimary, sanitizeSessionLabel(label, sessionRolePrimary), s.auth.ttl)
	if err != nil {
		s.log.Error("could not issue setup session", "error", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	s.auth.setCookies(w, session, csrf, expires)
	s.log.Info("first-run setup claimed", "remote", ip, "discoveryApproved", s.discoveryApproved.Load())
	http.Redirect(w, r, "/", http.StatusSeeOther)
}
