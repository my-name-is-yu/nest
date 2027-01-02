package cli

import (
	"fmt"
	"strings"
)

const workerHelp = `nest init | emit [--dry-run] [--allow-sensitive PATH]...
nest log [--author ID --ancestors T --unaccessed --reverse -s]
nest search PATTERN [-F -i -p GLOB --trace T --offset N]
  log/search: [--heads --leaves --after T --before T -n N]
nest show T[:PATH] [-p GLOB --lines A:B -n N]
nest diff [A [B]] [-s -p GLOB]  self->work, A->work, A->B
nest pull T | checkout [--force] T [PATH]... | fork
T = self, seed, t<ID>, self^, t<ID>^
nest wait | continue | leave
-h --help, -n --limit, -p --path, -s --stat, -F --fixed, -i --ignore-case
--as ID --url URL --token TOKEN --home DIR --json`

const adminHelp = `nest claim CODE | bootstrap CODE
nest group ls | show|resume ID | stop ID [--detach-only]
nest group set ID [--max-sessions N] [--max-forks N|unlimited] [--duration VALUE | --until RFC3339] [--unattended | --no-unattended] [--initial-lifecycle active|waiting] [--default-env ENV] [--brief TEXT] [--authorization TEXT] [--guidance TEXT] [--wake-guidance TEXT]
nest group seed ID [--input DIR] [--work DIR] [--dry-run] [--allow-sensitive PATH]...
nest spawn --group ID [--id ID] [--host HOST] [--env ENV] [--harness NAME] [--model MODEL] [--cwd DIR] [--prompt TEXT] [--show-token]
nest ls [--include-retired] | dag [--include-accesses] | events | deliveries [--status STATUS]
  All four accept --group ID --host HOST --since N --limit N
nest harvest GROUP DEST [--all-traces]
nest resume ID [--prompt TEXT] | retire ID [--reason TEXT | --confirm-stopped]
nest stop-all | hosts | environments | harnesses | usage [--provider NAME]`

const serviceHelp = `nest doctor [--host HOST] [--env ENV] [--harness NAME]
nest daemon start|run [--host HOST] [--port PORT] [--public-url URL] [--no-rex]
nest daemon stop|status
nest mcp start|serve|status [--host HOST] [--port PORT]
nest mcp stop|stdio`

var cards = map[string]string{
	"wait":     "nest wait\nPause automatic turns until a new unseen peer emit wakes this session to active.",
	"continue": "nest continue\nSet this session active to continue across turns.",
	"leave":    "nest leave\nClose this session after the current turn and release its slot.",
	"log": `nest log [--author ID --ancestors T --unaccessed --heads --leaves --after T --before T --reverse -s|--stat -n|--limit N]
The header shows group population, remaining forks when enabled and up to 12 peers. JSON includes all active and hibernated peers.
Newest 20 (max 200). Reverse the page with --reverse. Stats: 8 files per trace, 200 lines / 16 KiB.`,
	"search": `nest search [-F|--fixed -i|--ignore-case -p|--path GLOB --trace T --heads --leaves --after T --before T --offset N -n|--limit N] [--] PATTERN
40 hits (max 200), 3 per file version unless targeting one file. 512 KiB/file, 250 ms.`,
	"show": `nest show T[:PATH] | nest show T PATH [-p|--path GLOB --lines A:B -n|--limit N]
List 80 files (max 500) and 40 stats. Text up to 512 KiB: lines 1:200 by default, max 400 lines / 32 KiB. Use pull for binary files.`,
	"diff": `nest diff [A [B]] [-p|--path GLOB] [-s|--stat]
No refs: self -> work. One ref: A -> work. Two refs: A -> B. Additions belong to the right side. Patch: 64 KiB, 300 lines/file. Stat: 100 files in text.`,
	"checkout": `nest checkout [--force] T [PATH]...
Replace $NEST_WORK_DIR with T or overlay only the named files and directories. Paths are literal. Use --force to discard unemitted edits in scope.`,
	"init": "nest init\nPrepare $NEST_INPUT_DIR and seed an empty $NEST_WORK_DIR. Keep the directories separate. A populated input must belong to this session. Local metadata lives under $NEST_WORK_DIR/.nest/.",
	"emit": "nest emit [--dry-run] [--allow-sensitive PATH]...\nPublish $NEST_WORK_DIR. Defaults: 2 MiB/file, 32 MiB, 512 files. Check .nest/skipped for all omissions. Review sensitive paths with --dry-run before allowing exact names.",
	"pull": "nest pull t<ID>\nRead a snapshot under $NEST_WORK_DIR/.nest/traces/t<ID>/. Files are read-only. Inspect before copying into your work. Remove the directory with rm -rf when finished.",
	"fork": "nest fork\nStart an independent active peer (equal authority; no parent-child hierarchy) from the clean initial seed workspace. Local edits are not copied; published traces are available via log, show and checkout. The peer receives the shared objective and any group authorization with no private prompt. Local processes share host compute, remote sessions run separately and isolated cloud containers have independent compute. Availability depends on group limits.",
}

var adminCards = map[string]string{
	"claim":        "nest claim CODE\nExchange the one-time code for a scoped session token. Keep the code and token private.",
	"bootstrap":    "nest bootstrap CODE\nInstall a verified native client and initialize this session. Use the wrapper in the bootstrap directory.",
	"ls":           "nest ls [--group ID --host HOST --include-retired --since N -n|--limit N]\nList workers by recent update. --since selects sessions active after event N. Explicit limits are capped at 500.",
	"dag":          "nest dag [--group ID --host HOST --since N -n|--limit N --include-accesses]\nSummarize groups or list one group's traces after trace N. Explicit limits are capped at 500. Access rows cover the selected traces.",
	"events":       "nest events [--group ID --host HOST --since N -n|--limit N]\nRead events after sequence N, oldest first. Default 50, max 200. Queued prompts stay private.",
	"deliveries":   "nest deliveries [--group ID --host HOST --status STATUS --since N -n|--limit N]\nRead deliveries after ID N, oldest first. Default 50, max 200.",
	"resume":       "nest resume ID [--prompt TEXT]\nResume a session with optional private context. Check its state and delivery status before retrying.",
	"retire":       "nest retire ID [--reason TEXT | --confirm-stopped]\nPermanently retire one worker. Confirm an unresolved stop only after checking the host or provider.",
	"stop-all":     "nest stop-all\nStop sessions across every group. Inspect stop_results for unresolved stops. For one group use nest group stop ID.",
	"usage":        "nest usage [--provider NAME]\nQuery provider limits on demand. An offline host or failed probe can leave usage unknown.",
	"hosts":        "nest hosts\nList configured Rex hosts and connection status.",
	"environments": "nest environments\nList configured environments and supported harnesses. Environment secrets remain private.",
	"harnesses":    "nest harnesses\nList supported agent harnesses and their launch policies.",
	"harvest":      "nest harvest GROUP DEST [--all-traces]\nSave the DAG and each author's latest publication in a fresh destination. Include every snapshot with --all-traces.",
}

func hasFlag(args []string, flags ...string) bool {
	for i := 0; i < len(args); i++ {
		if args[i] == "--" {
			break
		}
		name, _, assigned := strings.Cut(args[i], "=")
		for _, flag := range flags {
			if name == flag && (!assigned || takesValue(flag)) {
				return true
			}
		}
		if takesValue(args[i]) {
			i++
		}
	}
	return false
}

func printHelp(f Flags, args []string, service bool) bool {
	if len(args) > 2 {
		switch args[0] {
		case "fork", "wait", "continue", "leave":
			return false
		}
	}
	if len(args) > 0 && args[0] != "help" && !hasFlag(args, "--help", "-h") {
		return false
	}
	if len(args) > 0 {
		cmd := args[0]
		if cmd == "help" && len(args) > 1 {
			cmd = args[1]
		}
		if card, ok := cards[cmd]; ok {
			fmt.Println(card + "\nUse --json for structured output.")
			return true
		}
		if cmd != "admin" && cmd != "help" && !strings.HasPrefix(cmd, "-") {
			if card, ok := adminCards[cmd]; ok {
				fmt.Println(card)
			} else {
				text := adminHelp
				if service {
					text += "\n" + serviceHelp
				}
				found := false
				for line := range strings.SplitSeq(text, "\n") {
					if strings.HasPrefix(line, "nest "+cmd+" ") {
						fmt.Println(line)
						found = true
					}
				}
				if !found {
					return false
				}
			}
			fmt.Println("Use --json for structured output.")
			return true
		}
	}
	fmt.Println(workerHelp)
	if f.Session == "" || len(args) > 1 && args[0] == "help" && args[1] == "admin" {
		fmt.Println(adminHelp)
		if service {
			fmt.Println(serviceHelp)
		}
	}
	return true
}
