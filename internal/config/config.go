// Package config defines shared audio configuration types and validation
// constants used by the control service, capture/encode pipeline and WebRTC
// transport. It intentionally does not read .env files or process environment.
package config

const (
	SourceSynthetic = "synthetic"
	SourceFile      = "file"
	SourcePulse     = "pulse"

	EnvDevelopment = "development"
	EnvProduction  = "production"
)

// Audio describes the capture and encoding format.
type Audio struct {
	// Source selects the capture implementation: synthetic, file or pulse.
	Source string
	// FilePath is the media file used by the file source.
	FilePath string
	// Device is the PulseAudio/PipeWire monitor source used by the pulse source.
	Device string
	// BitrateKbps is the Opus target bitrate in kbit/s.
	BitrateKbps int
	// SampleRate is the encoder input sample rate in Hz.
	SampleRate int
	// Channels is the number of interleaved channels.
	Channels int
}

// SupportedBitrates lists the Opus bitrates accepted by this release.
var SupportedBitrates = []int{96, 128, 192}
