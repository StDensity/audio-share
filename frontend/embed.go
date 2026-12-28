// Package frontend contains the embedded browser frontend.
package frontend

import "embed"

// Files holds the embedded control pages and static assets. The control
// frontend is built from frontend/control/client into control/index.html and
// control/static; the client source and dependencies are intentionally not
// embedded. The control/ pages belong to the audiocontrol binary.
//
//go:embed control/index.html control/login.html control/desktop.html control/setup.html control/static
var Files embed.FS
