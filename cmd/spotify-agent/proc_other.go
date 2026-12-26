//go:build !unix

package main

// newProcTable is only available on Unix hosts. The production binary runs
// inside the Linux Spotify container; tests that need adoption use a fake
// ProcTable on every host.
func newProcTable() ProcTable { return nil }
