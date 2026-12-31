package cli

import "testing"

func TestSensitiveSnapshots(t *testing.T) {
	for _, name := range []string{".env", ".env.production", "sub/.ENV.local", ".npmrc", "id_rsa", ".ssh/id_ed25519", ".aws/credentials", "creds/example.KEY", "key.pem", "admin.token"} {
		if !sensitive(name, nil) {
			t.Error(name)
		}
	}
	for _, name := range []string{"environment.txt", ".gitignore", "id_rsa.pub", ".env/ordinary", "example.key.txt"} {
		if sensitive(name, nil) {
			t.Error(name)
		}
	}
	for _, marker := range []string{"PRIVATE KEY", "PGP PRIVATE KEY BLOCK", "OPENSSH PRIVATE KEY", "RSA PRIVATE KEY", "EC PRIVATE KEY", "ENCRYPTED PRIVATE KEY"} {
		if !sensitive("backup", []byte("header\n-----BEGIN "+marker+"-----\nfixture")) {
			t.Error(marker)
		}
	}
}
