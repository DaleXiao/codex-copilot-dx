//go:build !windows

package imgmask

// ppSupported is false on non-Windows targets (e.g. macOS, which uses Apple
// Vision natively and avoids linking the pure-Go PP-OCR CNN runtime).
const ppSupported = false

func ppFilesExist(string) bool { return false }

func ppEngineFor(string) Engine { return nil }

func ppUnload() {}

func ppLoaded() bool { return false }
