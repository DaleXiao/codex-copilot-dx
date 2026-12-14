//go:build (!darwin && !windows) || (darwin && !cgo)

package imgmask

func platform() Engine { return nil }
