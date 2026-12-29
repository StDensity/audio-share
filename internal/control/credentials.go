package control

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base32"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// Session roles separate the full control-token authority from a credential
// issued by pairing. A paired credential can control playback and listen, but
// it cannot mint grants, manage sessions, open the Spotify desktop viewer,
// read the Spotify login QR, or change the Spotify process lifecycle in ways
// reserved for the primary session.
const (
	sessionRolePrimary = "primary"
	sessionRolePaired  = "paired"

	defaultPairGrantTTL       = 2 * time.Minute
	defaultPrimarySessionTTL  = 30 * 24 * time.Hour
	minPrimarySessionTTL      = time.Minute
	maxPrimarySessionTTL      = 365 * 24 * time.Hour
	defaultPairedSessionTTL   = 30 * 24 * time.Hour
	maxSessionLifetime        = 365 * 24 * time.Hour
	maxSessionRenewalInterval = 24 * time.Hour
	maxPairedSessions         = 32
	maxOutstandingPairGrants  = 128
	pairGrantBytes            = 20 // 160 bits, encoded as 32 base32 characters
	pairGrantIDBytes          = 12
	pairGrantRetention        = 10 * time.Minute
	maxSessionLabelRunes      = 48
	maxCredentialStateBytes   = 1 << 20
	credentialStateVersion    = 1
	credentialDirPermissions  = 0o700
)

var (
	errGrantInvalid   = errors.New("pairing code is invalid")
	errGrantExpired   = errors.New("pairing code expired")
	errGrantUsed      = errors.New("pairing code was already used")
	errTooManyPaired  = errors.New("too many paired devices")
	errPairGrantBusy  = errors.New("too many pending pairing codes")
	pairGrantEncoding = base32.StdEncoding.WithPadding(base32.NoPadding)
)

type sessionRecord struct {
	ID         string    `json:"id"`
	Role       string    `json:"role"`
	Label      string    `json:"label"`
	CreatedAt  time.Time `json:"createdAt"`
	LastUsedAt time.Time `json:"lastUsedAt"`
	RenewedAt  time.Time `json:"renewedAt,omitempty"`
	ExpiresAt  time.Time `json:"expiresAt"`
}

// sessionRenewalInterval bounds how often an active session may be extended:
// normally once per day, and at most half the configured idle TTL so shorter
// explicit lifetime settings still renew before they expire.
func sessionRenewalInterval(ttl time.Duration) time.Duration {
	if ttl <= 0 {
		return 0
	}
	interval := ttl / 2
	if interval > maxSessionRenewalInterval {
		return maxSessionRenewalInterval
	}
	return interval
}

func sessionExpiry(createdAt, now time.Time, ttl time.Duration) time.Time {
	expires := now.Add(ttl)
	if hardCap := createdAt.Add(maxSessionLifetime); expires.After(hardCap) {
		expires = hardCap
	}
	return expires
}

// sessionRenewAfterSeconds reports how long until the next meaningful-activity
// renewal is eligible. Zero means a renewal is due now (including legacy
// sessions created before sliding renewal was introduced).
func sessionRenewAfterSeconds(record sessionRecord, ttl time.Duration, now time.Time) int64 {
	if ttl <= 0 || record.RenewedAt.IsZero() {
		return 0
	}
	dueAt := record.RenewedAt.Add(sessionRenewalInterval(ttl))
	if !dueAt.After(now) {
		return 0
	}
	remaining := dueAt.Sub(now)
	seconds := int64(remaining / time.Second)
	if remaining%time.Second != 0 {
		seconds++
	}
	if seconds < 1 {
		seconds = 1
	}
	return seconds
}

var errSessionInactive = errors.New("session is not active")

type pairGrant struct {
	ID         string
	Hash       [sha256.Size]byte
	CreatorID  string
	CreatedAt  time.Time
	ExpiresAt  time.Time
	Consumed   bool
	ConsumedAt time.Time
	SessionID  string
}

type persistedCredentialState struct {
	Version  int             `json:"version"`
	Sessions []sessionRecord `json:"sessions"`
}

// sessionStore persists non-secret session metadata in a dedicated file. Cookie
// values and CSRF tokens are never written to disk; a server restart keeps
// valid signed cookies usable and revocations durable without storing any
// bearer secret in the credential state.
type sessionStore struct {
	mu          sync.Mutex
	path        string
	now         func() time.Time
	sessions    map[string]*sessionRecord
	grants      map[string]*pairGrant
	grantByHash map[[sha256.Size]byte]string
}

func newSessionStore(path string, now func() time.Time) (*sessionStore, error) {
	if now == nil {
		now = time.Now
	}
	store := &sessionStore{
		path:        strings.TrimSpace(path),
		now:         now,
		sessions:    make(map[string]*sessionRecord),
		grants:      make(map[string]*pairGrant),
		grantByHash: make(map[[sha256.Size]byte]string),
	}
	if err := store.load(); err != nil {
		return nil, err
	}
	return store, nil
}

func (s *sessionStore) load() error {
	if s.path == "" {
		return nil
	}
	data, err := os.ReadFile(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("read credential state %q: %w", s.path, err)
	}
	if len(data) > maxCredentialStateBytes {
		return fmt.Errorf("credential state %q is too large", s.path)
	}
	var state persistedCredentialState
	if err := json.Unmarshal(data, &state); err != nil {
		return fmt.Errorf("decode credential state %q: %w", s.path, err)
	}
	if state.Version != credentialStateVersion {
		return fmt.Errorf("credential state %q has unsupported version %d", s.path, state.Version)
	}
	now := s.now()
	changed := false
	for _, record := range state.Sessions {
		if !validSessionID(record.ID) {
			return fmt.Errorf("credential state %q contains an invalid session id", s.path)
		}
		if record.Role != sessionRolePrimary && record.Role != sessionRolePaired {
			return fmt.Errorf("credential state %q contains an invalid session role", s.path)
		}
		if record.CreatedAt.IsZero() {
			record.CreatedAt = now
		}
		if hardCap := record.CreatedAt.Add(maxSessionLifetime); record.ExpiresAt.After(hardCap) {
			record.ExpiresAt = hardCap
			changed = true
		}
		if !record.ExpiresAt.After(now) {
			changed = true
			continue
		}
		if _, exists := s.sessions[record.ID]; exists {
			return fmt.Errorf("credential state %q contains a duplicate session id", s.path)
		}
		record.Label = sanitizeSessionLabel(record.Label, record.Role)
		if record.LastUsedAt.IsZero() {
			record.LastUsedAt = record.CreatedAt
		}
		copyRecord := record
		s.sessions[record.ID] = &copyRecord
	}
	if changed {
		s.mu.Lock()
		_ = s.persistLocked()
		s.mu.Unlock()
	}
	return nil
}

func (s *sessionStore) persistLocked() error {
	if s.path == "" {
		return nil
	}
	dir := filepath.Dir(s.path)
	if err := os.MkdirAll(dir, credentialDirPermissions); err != nil {
		return fmt.Errorf("create credential state directory: %w", err)
	}
	records := make([]sessionRecord, 0, len(s.sessions))
	for _, record := range s.sessions {
		records = append(records, *record)
	}
	sort.Slice(records, func(i, j int) bool {
		if records[i].CreatedAt.Equal(records[j].CreatedAt) {
			return records[i].ID < records[j].ID
		}
		return records[i].CreatedAt.After(records[j].CreatedAt)
	})
	data, err := json.MarshalIndent(persistedCredentialState{
		Version:  credentialStateVersion,
		Sessions: records,
	}, "", "  ")
	if err != nil {
		return fmt.Errorf("encode credential state: %w", err)
	}
	data = append(data, '\n')
	return writePrivateFile(s.path, data)
}

func (s *sessionStore) pruneLocked(now time.Time) bool {
	changed := false
	for id, record := range s.sessions {
		if !record.ExpiresAt.After(now) {
			delete(s.sessions, id)
			changed = true
		}
	}
	for id, grant := range s.grants {
		// Keep a recently expired/exchanged grant briefly so status polling can
		// report the terminal state, then drop it from memory.
		if now.After(grant.ExpiresAt.Add(pairGrantRetention)) {
			delete(s.grants, id)
			if current, ok := s.grantByHash[grant.Hash]; ok && current == id {
				delete(s.grantByHash, grant.Hash)
			}
		}
	}
	return changed
}

func (s *sessionStore) createSessionLocked(role, label string, ttl time.Duration, now time.Time) (*sessionRecord, error) {
	if role != sessionRolePrimary && role != sessionRolePaired {
		return nil, errors.New("invalid session role")
	}
	if ttl <= 0 {
		return nil, errors.New("invalid session lifetime")
	}
	if role == sessionRolePaired {
		count := 0
		for _, record := range s.sessions {
			if record.Role == sessionRolePaired && record.ExpiresAt.After(now) {
				count++
			}
		}
		if count >= maxPairedSessions {
			return nil, errTooManyPaired
		}
	}
	id, err := randomSessionID()
	if err != nil {
		return nil, err
	}
	for {
		if _, exists := s.sessions[id]; !exists {
			break
		}
		id, err = randomSessionID()
		if err != nil {
			return nil, err
		}
	}
	record := &sessionRecord{
		ID:         id,
		Role:       role,
		Label:      sanitizeSessionLabel(label, role),
		CreatedAt:  now,
		LastUsedAt: now,
		RenewedAt:  now,
		ExpiresAt:  sessionExpiry(now, now, ttl),
	}
	s.sessions[id] = record
	return record, nil
}

func (s *sessionStore) createSession(role, label string, ttl time.Duration) (sessionRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	changed := s.pruneLocked(now)
	record, err := s.createSessionLocked(role, label, ttl, now)
	if err != nil {
		if changed {
			_ = s.persistLocked()
		}
		return sessionRecord{}, err
	}
	if err := s.persistLocked(); err != nil {
		delete(s.sessions, record.ID)
		return sessionRecord{}, err
	}
	return *record, nil
}

func (s *sessionStore) validate(id string, now time.Time) (sessionRecord, bool) {
	if !validSessionID(id) {
		return sessionRecord{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	record, ok := s.sessions[id]
	if !ok {
		return sessionRecord{}, false
	}
	if !record.ExpiresAt.After(now) {
		delete(s.sessions, id)
		_ = s.persistLocked()
		return sessionRecord{}, false
	}
	record.LastUsedAt = now
	return *record, true
}

// renew extends an active session by the configured idle TTL on meaningful
// user activity, capped at 365 days from creation and throttled to once per
// day (half the TTL for shorter settings). It only accepts the cookie whose
// signed expiry matches the current server-side session, so a stale stolen
// cookie can never extend or refresh the session. sign, when non-nil, is run
// before committing so a failed cookie signature cannot leave an extended
// record without a matching cookie.
func (s *sessionStore) renew(id string, cookieExpiresAt time.Time, ttl time.Duration, sign func(sessionRecord) error) (sessionRecord, bool, error) {
	if !validSessionID(id) || ttl <= 0 {
		return sessionRecord{}, false, errSessionInactive
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	record, ok := s.sessions[id]
	if !ok {
		return sessionRecord{}, false, errSessionInactive
	}
	if !record.ExpiresAt.After(now) {
		delete(s.sessions, id)
		_ = s.persistLocked()
		return sessionRecord{}, false, errSessionInactive
	}
	record.LastUsedAt = now
	if cookieExpiresAt.Unix() != record.ExpiresAt.Unix() {
		// A stale cookie from before a previous renewal may still authenticate
		// until its own signed expiry, but it cannot extend the session.
		return *record, false, nil
	}
	if !record.RenewedAt.IsZero() && now.Before(record.RenewedAt.Add(sessionRenewalInterval(ttl))) {
		return *record, false, nil
	}
	previous := *record
	updated := previous
	updated.LastUsedAt = now
	updated.RenewedAt = now
	updated.ExpiresAt = sessionExpiry(updated.CreatedAt, now, ttl)
	renewed := updated.ExpiresAt.After(previous.ExpiresAt)
	if !renewed {
		updated.ExpiresAt = previous.ExpiresAt
	}
	if renewed && sign != nil {
		if err := sign(updated); err != nil {
			return sessionRecord{}, false, err
		}
	}
	*record = updated
	if err := s.persistLocked(); err != nil {
		*record = previous
		return sessionRecord{}, false, err
	}
	return updated, renewed, nil
}

func (s *sessionStore) revoke(id string) (bool, error) {
	if !validSessionID(id) {
		return false, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.sessions[id]; !ok {
		return false, nil
	}
	record := s.sessions[id]
	delete(s.sessions, id)
	if err := s.persistLocked(); err != nil {
		// Keep memory consistent with the durable state. Reporting success when
		// the write failed could resurrect this cookie after a restart.
		s.sessions[id] = record
		return false, err
	}
	return true, nil
}

func (s *sessionStore) list() []sessionRecord {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	if s.pruneLocked(now) {
		_ = s.persistLocked()
	}
	records := make([]sessionRecord, 0, len(s.sessions))
	for _, record := range s.sessions {
		records = append(records, *record)
	}
	sort.Slice(records, func(i, j int) bool {
		if records[i].CreatedAt.Equal(records[j].CreatedAt) {
			return records[i].ID < records[j].ID
		}
		return records[i].CreatedAt.After(records[j].CreatedAt)
	})
	return records
}

func (s *sessionStore) get(id string) (sessionRecord, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	record, ok := s.sessions[id]
	if !ok {
		return sessionRecord{}, false
	}
	if !record.ExpiresAt.After(s.now()) {
		return sessionRecord{}, false
	}
	return *record, true
}

func (s *sessionStore) createGrant(creatorID string, ttl time.Duration) (id, secret string, expires time.Time, err error) {
	if ttl <= 0 {
		return "", "", time.Time{}, errors.New("invalid pairing grant lifetime")
	}
	raw := make([]byte, pairGrantBytes)
	if _, err := rand.Read(raw); err != nil {
		return "", "", time.Time{}, fmt.Errorf("generate pairing grant: %w", err)
	}
	secret = pairGrantEncoding.EncodeToString(raw)
	hash := sha256.Sum256([]byte(secret))
	idBytes := make([]byte, pairGrantIDBytes)
	if _, err := rand.Read(idBytes); err != nil {
		return "", "", time.Time{}, fmt.Errorf("generate pairing grant id: %w", err)
	}
	id = hex.EncodeToString(idBytes)

	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	s.pruneLocked(now)
	// A primary session has one active pairing code at a time. Creating a new
	// code invalidates its previous pending code rather than accumulating
	// several live secrets.
	for existingID, grant := range s.grants {
		if grant.CreatorID == creatorID && !grant.Consumed && now.Before(grant.ExpiresAt) {
			delete(s.grants, existingID)
			delete(s.grantByHash, grant.Hash)
		}
	}
	pending := 0
	for _, grant := range s.grants {
		if !grant.Consumed && now.Before(grant.ExpiresAt) {
			pending++
		}
	}
	if pending >= maxOutstandingPairGrants {
		return "", "", time.Time{}, errPairGrantBusy
	}
	g := &pairGrant{
		ID:        id,
		Hash:      hash,
		CreatorID: creatorID,
		CreatedAt: now,
		ExpiresAt: now.Add(ttl),
	}
	s.grants[id] = g
	s.grantByHash[hash] = id
	return id, secret, g.ExpiresAt, nil
}

func (s *sessionStore) grantStatus(id string) (state string, expires time.Time, sessionID string, ok bool) {
	if !validGrantID(id) {
		return "", time.Time{}, "", false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	s.pruneLocked(now)
	grant, exists := s.grants[id]
	if !exists {
		return "", time.Time{}, "", false
	}
	switch {
	case grant.Consumed:
		return "exchanged", grant.ExpiresAt, grant.SessionID, true
	case !now.Before(grant.ExpiresAt):
		return "expired", grant.ExpiresAt, "", true
	default:
		return "pending", grant.ExpiresAt, "", true
	}
}

func (s *sessionStore) revokeGrant(id, creatorID string) bool {
	if !validGrantID(id) {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	grant, exists := s.grants[id]
	if !exists {
		return false
	}
	if creatorID != "" && grant.CreatorID != creatorID {
		return false
	}
	delete(s.grants, id)
	delete(s.grantByHash, grant.Hash)
	return true
}

func (s *sessionStore) revokeGrantsByCreator(creatorID string) int {
	if creatorID == "" {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	removed := 0
	for id, grant := range s.grants {
		if grant.CreatorID != creatorID || grant.Consumed {
			continue
		}
		delete(s.grants, id)
		delete(s.grantByHash, grant.Hash)
		removed++
	}
	return removed
}

func (s *sessionStore) redeemGrant(secret, label string, ttl time.Duration) (sessionRecord, string, error) {
	normalized, ok := normalizePairingGrant(secret)
	if !ok {
		return sessionRecord{}, "", errGrantInvalid
	}
	hash := sha256.Sum256([]byte(normalized))
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	s.pruneLocked(now)
	id, exists := s.grantByHash[hash]
	if !exists {
		return sessionRecord{}, "", errGrantInvalid
	}
	grant, exists := s.grants[id]
	if !exists {
		return sessionRecord{}, "", errGrantInvalid
	}
	if grant.Consumed {
		return sessionRecord{}, grant.ID, errGrantUsed
	}
	if !now.Before(grant.ExpiresAt) {
		return sessionRecord{}, grant.ID, errGrantExpired
	}
	record, err := s.createSessionLocked(sessionRolePaired, label, ttl, now)
	if err != nil {
		return sessionRecord{}, grant.ID, err
	}
	grant.Consumed = true
	grant.ConsumedAt = now
	grant.SessionID = record.ID
	if err := s.persistLocked(); err != nil {
		delete(s.sessions, record.ID)
		grant.Consumed = false
		grant.ConsumedAt = time.Time{}
		grant.SessionID = ""
		return sessionRecord{}, grant.ID, err
	}
	return *record, grant.ID, nil
}

func randomSessionID() (string, error) {
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		return "", fmt.Errorf("generate session id: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

func validSessionID(id string) bool {
	if len(id) < 16 || len(id) > 64 {
		return false
	}
	for _, r := range id {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			continue
		}
		return false
	}
	return true
}

func validGrantID(id string) bool {
	if len(id) != pairGrantIDBytes*2 {
		return false
	}
	for _, r := range id {
		if (r >= '0' && r <= '9') || (r >= 'a' && r <= 'f') {
			continue
		}
		return false
	}
	return true
}

func normalizePairingGrant(raw string) (string, bool) {
	trimmed := strings.ToUpper(strings.TrimSpace(raw))
	var b strings.Builder
	b.Grow(len(trimmed))
	for _, r := range trimmed {
		switch r {
		case '-', ' ', '\t', '\r', '\n':
			continue
		}
		if (r >= 'A' && r <= 'Z') || (r >= '2' && r <= '7') {
			b.WriteRune(r)
			continue
		}
		return "", false
	}
	normalized := b.String()
	expected := pairGrantEncoding.EncodedLen(pairGrantBytes)
	if len(normalized) != expected {
		return "", false
	}
	return normalized, true
}

func formatPairingGrant(secret string) string {
	normalized, ok := normalizePairingGrant(secret)
	if !ok {
		return secret
	}
	var parts []string
	for i := 0; i < len(normalized); i += 4 {
		end := i + 4
		if end > len(normalized) {
			end = len(normalized)
		}
		parts = append(parts, normalized[i:end])
	}
	return strings.Join(parts, "-")
}

func sanitizeSessionLabel(label, role string) string {
	trimmed := strings.TrimSpace(label)
	var b strings.Builder
	for _, r := range trimmed {
		if r == '\t' || r == '\n' || r == '\r' || r < 0x20 || r == 0x7f {
			continue
		}
		b.WriteRune(r)
		if b.Len() >= maxSessionLabelRunes*4 {
			break
		}
	}
	clean := strings.TrimSpace(b.String())
	runes := []rune(clean)
	if len(runes) > maxSessionLabelRunes {
		clean = string(runes[:maxSessionLabelRunes])
	}
	if clean == "" {
		if role == sessionRolePaired {
			return "Paired device"
		}
		return "Browser session"
	}
	return clean
}

// encodePairingPayload builds a compact, offline-only QR payload. It is not a
// URL and is never sent to an external service; the Android app parses it
// locally, validates the HTTPS origin, asks for confirmation, and sends only
// the grant in a POST body to the authenticated exchange endpoint.
// sessionConnections tracks long-lived SSE and stream requests so revoking a
// session also closes its live connections instead of waiting for them to end.
type sessionConnections struct {
	mu        sync.Mutex
	next      uint64
	bySession map[string]map[uint64]context.CancelFunc
}

func newSessionConnections() *sessionConnections {
	return &sessionConnections{bySession: make(map[string]map[uint64]context.CancelFunc)}
}

func (s *sessionConnections) add(sessionID string, cancel context.CancelFunc) uint64 {
	if s == nil || sessionID == "" || cancel == nil {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.next++
	id := s.next
	if s.bySession[sessionID] == nil {
		s.bySession[sessionID] = make(map[uint64]context.CancelFunc)
	}
	s.bySession[sessionID][id] = cancel
	return id
}

func (s *sessionConnections) remove(sessionID string, id uint64) {
	if s == nil || sessionID == "" || id == 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	entries := s.bySession[sessionID]
	if entries == nil {
		return
	}
	delete(entries, id)
	if len(entries) == 0 {
		delete(s.bySession, sessionID)
	}
}

func (s *sessionConnections) cancelSession(sessionID string) {
	if s == nil || sessionID == "" {
		return
	}
	s.mu.Lock()
	entries := s.bySession[sessionID]
	delete(s.bySession, sessionID)
	cancels := make([]context.CancelFunc, 0, len(entries))
	for _, cancel := range entries {
		cancels = append(cancels, cancel)
	}
	s.mu.Unlock()
	for _, cancel := range cancels {
		cancel()
	}
}

func encodePairingPayload(origin, grant string) string {
	data, _ := json.Marshal(struct {
		Origin string `json:"origin"`
		Grant  string `json:"grant"`
	}{Origin: origin, Grant: grant})
	return "remoteaudio-pair:v1:" + base64.RawURLEncoding.EncodeToString(data)
}
