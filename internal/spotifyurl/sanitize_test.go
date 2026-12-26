package spotifyurl

import "testing"

func TestSanitizeLogin(t *testing.T) {
	tests := []struct {
		in   string
		want string
	}{
		{"https://spotify.com/pair?code=ABC123\n", "https://spotify.com/pair?code=ABC123"},
		{" https://www.spotify.com/pair/?code=ABC123 ", "https://www.spotify.com/pair/?code=ABC123"},
		{"https://spotify.com/pair?code=ABC123&x=1", "https://spotify.com/pair?code=ABC123&x=1"},
		{"http://spotify.com/pair?code=ABC123", ""},
		{"https://accounts.spotify.com/login?foo=bar", ""},
		{"https://open.spotify.com/pair?code=ABC123", ""},
		{"https://evil.example/pair?code=ABC123", ""},
		{"https://spotify.com.evil.example/pair?code=ABC123", ""},
		{"https://user:pass@spotify.com/pair?code=ABC123", ""},
		{"https://spotify.com:8443/pair?code=ABC123", ""},
		{"https://spotify.com/not-pair?code=ABC123", ""},
		{"https://spotify.com/pair", ""},
		{"https://spotify.com/pair?code=%20", ""},
		{"not a url", ""},
		{"", ""},
	}
	for _, tc := range tests {
		if got := SanitizeLogin(tc.in); got != tc.want {
			t.Errorf("SanitizeLogin(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}
