//go:build !unix

package guard

import "os"

func mapFileReadOnly(path string) ([]byte, bool, func(), error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, false, nil, err
	}
	return b, false, func() {}, nil
}
