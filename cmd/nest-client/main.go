// nest-client implements the remote CLI without linking the daemon or client bundle.
package main

import (
	"os"

	"github.com/my-name-is-yu/nest/internal/cli"
)

func main() { os.Exit(cli.Main(os.Args[1:], nil)) }
