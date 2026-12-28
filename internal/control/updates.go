package control

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// updateLatestReleaseURL is the only outbound URL the control service
	// contacts for update information. It is never configurable at runtime.
	updateLatestReleaseURL = "https://api.github.com/repos/StDensity/audio-share/releases/latest"
	updateRepositoryURL    = "https://github.com/StDensity/audio-share"

	updateRequestTimeout   = 8 * time.Second
	updateCacheTTL         = 24 * time.Hour
	updateManualThrottle   = time.Minute
	updateMaxResponseBytes = 512 << 10

	updateUserAgent        = "audio-share-update-checker"
	updateGitHubAPIVersion = "2022-11-28"

	updateStateDisabled        = "disabled"
	updateStateUnknown         = "unknown"
	updateStateUpdateAvailable = "update_available"
	updateStateUpToDate        = "up_to_date"
	updateStateNoRelease       = "no_release"
	updateStateError           = "error"

	updateInstallReleaseCompose = "release-compose"
	updateInstallSourceCheckout = "source-checkout"

	releaseComposeUpdateCommand = "docker compose up -d --pull always"
	sourceCheckoutUpdateCommand = "git pull && docker compose up -d --build"
)

var (
	currentVersionPattern = regexp.MustCompile(`^v?(\d+)\.(\d+)\.(\d+)$`)
	releaseTagPattern     = regexp.MustCompile(`^v(\d+)\.(\d+)\.(\d+)$`)
)

// UpdateStatus is the authenticated API payload describing the result of the
// server's latest-release check. Only trusted, server-constructed GitHub URLs
// are ever returned; upstream response text is never passed through.
type UpdateStatus struct {
	Enabled        bool   `json:"enabled"`
	State          string `json:"state"`
	CurrentVersion string `json:"currentVersion,omitempty"`
	LatestVersion  string `json:"latestVersion,omitempty"`
	ReleaseURL     string `json:"releaseUrl,omitempty"`
	APKName        string `json:"apkName,omitempty"`
	APKURL         string `json:"apkUrl,omitempty"`
	CheckedAt      string `json:"checkedAt,omitempty"`
	Error          string `json:"error,omitempty"`
	InstallMethod  string `json:"installMethod,omitempty"`
	UpdateCommand  string `json:"updateCommand,omitempty"`
	UpdateHint     string `json:"updateHint,omitempty"`
}

type stableVersion struct {
	major uint64
	minor uint64
	patch uint64
}

func parseVersionParts(parts []string) (stableVersion, bool) {
	if len(parts) != 4 {
		return stableVersion{}, false
	}
	major, err := strconv.ParseUint(parts[1], 10, 64)
	if err != nil {
		return stableVersion{}, false
	}
	minor, err := strconv.ParseUint(parts[2], 10, 64)
	if err != nil {
		return stableVersion{}, false
	}
	patch, err := strconv.ParseUint(parts[3], 10, 64)
	if err != nil {
		return stableVersion{}, false
	}
	return stableVersion{major: major, minor: minor, patch: patch}, true
}

// parseCurrentVersion accepts the numeric server/app version forms used by
// release builds (vX.Y.Z or X.Y.Z). Development/preview labels do not parse.
func parseCurrentVersion(raw string) (stableVersion, bool) {
	matches := currentVersionPattern.FindStringSubmatch(strings.TrimSpace(raw))
	if matches == nil {
		return stableVersion{}, false
	}
	return parseVersionParts(matches)
}

// parseReleaseTag only accepts the exact stable GitHub release tag form
// vX.Y.Z. Floating labels, prereleases and build metadata are not releases.
func parseReleaseTag(raw string) (stableVersion, bool) {
	matches := releaseTagPattern.FindStringSubmatch(strings.TrimSpace(raw))
	if matches == nil {
		return stableVersion{}, false
	}
	return parseVersionParts(matches)
}

func compareVersions(a, b stableVersion) int {
	if a.major != b.major {
		if a.major > b.major {
			return 1
		}
		return -1
	}
	if a.minor != b.minor {
		if a.minor > b.minor {
			return 1
		}
		return -1
	}
	if a.patch != b.patch {
		if a.patch > b.patch {
			return 1
		}
		return -1
	}
	return 0
}

type githubRelease struct {
	TagName    string        `json:"tag_name"`
	Draft      bool          `json:"draft"`
	Prerelease bool          `json:"prerelease"`
	Assets     []githubAsset `json:"assets"`
}

type githubAsset struct {
	Name               string `json:"name"`
	BrowserDownloadURL string `json:"browser_download_url"`
}

type updateCheckResult struct {
	Status            UpdateStatus
	Throttled         bool
	RetryAfterSeconds int
}

type updateChecker struct {
	mu             sync.Mutex
	enabled        bool
	currentVersion string
	apiURL         string
	client         *http.Client
	now            func() time.Time
	ttl            time.Duration
	manualThrottle time.Duration

	cached     UpdateStatus
	hasCache   bool
	cachedAt   time.Time
	lastManual time.Time
}

func newUpdateChecker(currentVersion string, enabled bool) *updateChecker {
	return &updateChecker{
		enabled:        enabled,
		currentVersion: strings.TrimSpace(currentVersion),
		apiURL:         updateLatestReleaseURL,
		client: &http.Client{
			Timeout: updateRequestTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
		now:            time.Now,
		ttl:            updateCacheTTL,
		manualThrottle: updateManualThrottle,
	}
}

func updateInstallGuidance(currentVersion string) (method, command, hint string) {
	if _, ok := parseCurrentVersion(currentVersion); ok {
		return updateInstallReleaseCompose, releaseComposeUpdateCommand,
			"Run this in the folder that contains your release Compose file. It pulls the latest images and keeps your existing data volumes."
	}
	return updateInstallSourceCheckout, sourceCheckoutUpdateCommand,
		"This build does not report a stable release version. In a source checkout, pull the latest source and rebuild the local images."
}

func (c *updateChecker) withGuidance(status UpdateStatus) UpdateStatus {
	status.Enabled = c.enabled
	status.CurrentVersion = c.currentVersion
	status.InstallMethod, status.UpdateCommand, status.UpdateHint = updateInstallGuidance(c.currentVersion)
	return status
}

func (c *updateChecker) cacheFreshLocked(now time.Time) bool {
	if !c.hasCache || c.ttl <= 0 {
		return false
	}
	elapsed := now.Sub(c.cachedAt)
	return elapsed >= 0 && elapsed < c.ttl
}

// check returns the cached status when fresh, or performs at most one
// outbound request per cache window. A manual refresh bypasses the cache but
// is throttled so repeated clicks cannot hammer GitHub.
func (c *updateChecker) check(ctx context.Context, manual bool) updateCheckResult {
	c.mu.Lock()
	defer c.mu.Unlock()

	now := c.now()
	if !c.enabled {
		return updateCheckResult{Status: c.withGuidance(UpdateStatus{State: updateStateDisabled})}
	}
	current, ok := parseCurrentVersion(c.currentVersion)
	if !ok {
		// Unknown/dev/prod/preview builds must never claim an update exists.
		return updateCheckResult{Status: c.withGuidance(UpdateStatus{State: updateStateUnknown})}
	}
	if manual && !c.lastManual.IsZero() && c.manualThrottle > 0 {
		elapsed := now.Sub(c.lastManual)
		if elapsed >= 0 && elapsed < c.manualThrottle {
			retry := int((c.manualThrottle - elapsed + time.Second - 1) / time.Second)
			if retry < 1 {
				retry = 1
			}
			status := c.cached
			if !c.hasCache {
				status = c.withGuidance(UpdateStatus{
					State: updateStateError,
					Error: "Update check was requested recently. Try again shortly.",
				})
			}
			return updateCheckResult{Status: status, Throttled: true, RetryAfterSeconds: retry}
		}
	}
	if !manual && c.cacheFreshLocked(now) {
		return updateCheckResult{Status: c.cached}
	}
	if manual {
		c.lastManual = now
	}
	status := c.fetchLatestLocked(ctx, current, now)
	c.cached = status
	c.cachedAt = now
	c.hasCache = true
	return updateCheckResult{Status: status}
}

func (c *updateChecker) fetchLatestLocked(ctx context.Context, current stableVersion, now time.Time) UpdateStatus {
	checkedAt := now.UTC().Format(time.RFC3339)
	fail := func(message string) UpdateStatus {
		return c.withGuidance(UpdateStatus{
			State:     updateStateError,
			CheckedAt: checkedAt,
			Error:     message,
		})
	}

	fetchCtx, cancel := context.WithTimeout(ctx, updateRequestTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(fetchCtx, http.MethodGet, c.apiURL, nil)
	if err != nil {
		return fail("Could not prepare the update check.")
	}
	// Never attach Authorization, cookies or any user/server identifying data.
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", updateGitHubAPIVersion)
	req.Header.Set("User-Agent", updateUserAgent)

	resp, err := c.client.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(fetchCtx.Err(), context.DeadlineExceeded) {
			return fail("Update check timed out.")
		}
		return fail("Could not reach GitHub.")
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return c.withGuidance(UpdateStatus{
			State:     updateStateNoRelease,
			CheckedAt: checkedAt,
		})
	}
	if resp.StatusCode != http.StatusOK {
		return fail(fmt.Sprintf("Update service returned HTTP %d.", resp.StatusCode))
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, updateMaxResponseBytes+1))
	if err != nil {
		return fail("Could not read the update response.")
	}
	if len(body) > updateMaxResponseBytes {
		return fail("Update response was too large.")
	}

	var release githubRelease
	if err := json.Unmarshal(body, &release); err != nil {
		return fail("Update service returned an invalid response.")
	}
	tag := strings.TrimSpace(release.TagName)
	if release.Draft || release.Prerelease {
		return c.withGuidance(UpdateStatus{
			State:     updateStateNoRelease,
			CheckedAt: checkedAt,
		})
	}
	latest, ok := parseReleaseTag(tag)
	if !ok {
		return c.withGuidance(UpdateStatus{
			State:     updateStateNoRelease,
			CheckedAt: checkedAt,
		})
	}

	status := c.withGuidance(UpdateStatus{
		LatestVersion: tag,
		ReleaseURL:    releaseNotesURL(tag),
		CheckedAt:     checkedAt,
	})
	status.APKName, status.APKURL = trustedAPKAsset(release.Assets, tag)
	if compareVersions(latest, current) > 0 {
		status.State = updateStateUpdateAvailable
	} else {
		status.State = updateStateUpToDate
	}
	return status
}

func releaseNotesURL(tag string) string {
	return updateRepositoryURL + "/releases/tag/" + url.PathEscape(tag)
}

func expectedAPKName(tag string) string {
	return "Audio-Share-" + tag + ".apk"
}

func expectedAPKURL(tag string) string {
	return updateRepositoryURL + "/releases/download/" + url.PathEscape(tag) + "/" + url.PathEscape(expectedAPKName(tag))
}

// trustedAPKAsset accepts only the exact expected release asset name and its
// canonical GitHub download URL. Any other asset URL from the API is ignored.
func trustedAPKAsset(assets []githubAsset, tag string) (string, string) {
	name := expectedAPKName(tag)
	want := expectedAPKURL(tag)
	for _, asset := range assets {
		if asset.Name == name && asset.BrowserDownloadURL == want {
			return name, want
		}
	}
	return "", ""
}

func (s *Server) handleUpdateStatus(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.auth.session(r); !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), updateRequestTimeout+2*time.Second)
	defer cancel()
	result := s.update.check(ctx, false)
	writeJSON(w, http.StatusOK, result.Status)
}

func (s *Server) handleUpdateCheck(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.authorizeMutation(w, r); !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), updateRequestTimeout+2*time.Second)
	defer cancel()
	result := s.update.check(ctx, true)
	if result.Throttled {
		w.Header().Set("Retry-After", strconv.Itoa(result.RetryAfterSeconds))
		writeJSON(w, http.StatusTooManyRequests, map[string]any{
			"error":             fmt.Sprintf("Update check was run recently. Try again in %d seconds.", result.RetryAfterSeconds),
			"retryAfterSeconds": result.RetryAfterSeconds,
			"update":            result.Status,
		})
		return
	}
	writeJSON(w, http.StatusOK, result.Status)
}
