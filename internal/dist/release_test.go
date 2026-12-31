//go:build release

package dist

import (
	"bytes"
	"debug/elf"
	"debug/macho"
	"testing"
)

func TestEmbeddedArchitectures(t *testing.T) {
	for target, machine := range map[string]elf.Machine{"linux-amd64": elf.EM_X86_64, "linux-arm64": elf.EM_AARCH64} {
		b, err := Client(target)
		if err != nil {
			t.Fatal(err)
		}
		f, err := elf.NewFile(bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		if f.Machine != machine || f.Section(".interp") != nil {
			t.Fatalf("invalid static binary for %s", target)
		}
	}
	for target, cpu := range map[string]macho.Cpu{"darwin-amd64": macho.CpuAmd64, "darwin-arm64": macho.CpuArm64} {
		b, err := Client(target)
		if err != nil {
			t.Fatal(err)
		}
		f, err := macho.NewFile(bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		if f.Cpu != cpu {
			t.Fatalf("invalid Mach-O for %s", target)
		}
	}
}
