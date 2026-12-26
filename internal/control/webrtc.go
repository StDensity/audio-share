package control

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	rtc "audiostream/internal/webrtc"
)

func (s *Server) handleWebRTCStatus(w http.ResponseWriter, r *http.Request) {
	csrf, expires, ok := s.auth.session(r)
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	s.auth.ensureCSRFCookie(w, r, csrf, expires)
	writeJSON(w, http.StatusOK, map[string]any{"enabled": s.rtc.Enabled()})
}

func (s *Server) handleWebRTCOffer(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.authorizeMutation(w, r); !ok {
		return
	}
	if !s.rtc.Enabled() {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "webrtc disabled"})
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, 128<<10)
	var req struct {
		Type string `json:"type"`
		SDP  string `json:"sdp"`
	}
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}
	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}
	if req.Type != "offer" || strings.TrimSpace(req.SDP) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "body must be {\"type\":\"offer\",\"sdp\":\"...\"}"})
		return
	}
	lease, generation := leaseFromRequest(r)
	if lease == "" || generation == 0 {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "listener required"})
		return
	}
	current := s.listeners.Snapshot()
	if current.LeaseID == "" || current.LeaseID != lease || current.Generation != generation {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "listener superseded"})
		return
	}

	var attachment Attachment
	hooks := rtc.ListenerHooks{
		Attach: func(abort func()) error {
			attached, err := s.listeners.Attach(lease, generation, abort)
			if err != nil {
				return err
			}
			attachment = attached
			return nil
		},
		Detach: func() {
			s.listeners.Detach(lease, generation, attachment)
		},
		DetachWithoutRecovery: func() {
			s.listeners.DetachWithoutRecovery(lease, generation, attachment)
		},
	}

	session, answer, err := s.rtc.Offer(r.Context(), req.SDP, hooks)
	if err != nil {
		if r.Context().Err() != nil {
			return
		}
		switch {
		case errors.Is(err, rtc.ErrDisabled):
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "webrtc disabled"})
		case errors.Is(err, rtc.ErrBusy):
			w.Header().Set("Retry-After", "1")
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "webrtc busy"})
		case errors.Is(err, rtc.ErrClosed):
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "webrtc unavailable"})
		case errors.Is(err, rtc.ErrInvalidOffer):
			// Log only the static rejection reason, never the offer SDP itself.
			s.log.Info("webrtc offer rejected", "reason", err.Error(), "remote", clientIP(r))
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid offer"})
		case errors.Is(err, rtc.ErrAttachRejected), errors.Is(err, ErrListenerSuperseded):
			writeJSON(w, http.StatusConflict, map[string]string{"error": "listener superseded"})
		case errors.Is(err, ErrListenerBusy):
			writeJSON(w, http.StatusConflict, map[string]string{"error": "listener busy"})
		default:
			s.log.Warn("webrtc offer failed", "error", err, "remote", clientIP(r))
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "webrtc negotiation failed"})
		}
		return
	}

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(map[string]string{"type": "answer", "sdp": answer}); err != nil {
		session.Close()
	}
}
