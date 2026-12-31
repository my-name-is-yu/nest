package main

import (
	"fmt"
	"os"

	"github.com/my-name-is-yu/nest/internal/cli"
	"github.com/my-name-is-yu/nest/internal/rex"
	"github.com/my-name-is-yu/nest/internal/service"
)

func main() {
	if len(os.Args) == 3 && os.Args[1] == "internal" && os.Args[2] == "probe-openai" {
		if err := rex.ProbeOpenAI(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	os.Exit(cli.Main(os.Args[1:], service.Run))
}
