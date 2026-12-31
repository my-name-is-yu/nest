TARGETS := linux-amd64 linux-arm64 darwin-amd64 darwin-arm64
ASSETS := internal/dist/assets
BUILD := go build -trimpath -ldflags='-s -w'
.PHONY: build clients test test-race dist

build: clients
	CGO_ENABLED=0 $(BUILD) -o dist/nest ./cmd/nest

clients:
	@set -e; stage=$$(mktemp -d); trap 'rm -rf "$$stage"' EXIT; \
	for target in $(TARGETS); do \
		echo "Building client $$target"; \
		CGO_ENABLED=0 GOOS=$${target%-*} GOARCH=$${target#*-} $(BUILD) -o "$$stage/client" ./cmd/nest-client; \
		gzip -nc "$$stage/client" > "$$stage/nest-$$target.gz"; \
		mv "$$stage/nest-$$target.gz" $(ASSETS)/; \
	done

test: build
	NEST_TEST_BINARY="$(CURDIR)/dist/nest" go test -count=1 -tags=release ./...

test-race: clients
	go test -race -count=1 -tags=release ./...

dist: clients notices
	go test -tags=release -count=1 ./internal/dist
	@set -e; for target in $(TARGETS); do \
		echo "Building Nest $$target"; \
		CGO_ENABLED=0 GOOS=$${target%-*} GOARCH=$${target#*-} $(BUILD) -o dist/nest-$$target ./cmd/nest; \
	done

# Collect notices from the modules linked on any supported target.
.PHONY: notices
notices:
	@set -e; mkdir -p dist; stage=$$(mktemp -d); trap 'rm -rf "$$stage"' EXIT; \
	for target in $(TARGETS); do \
		CGO_ENABLED=0 GOOS=$${target%-*} GOARCH=$${target#*-} go list -deps \
		  -f '{{with .Module}}{{if .Version}}{{.Path}} {{.Version}} {{.Dir}}{{end}}{{end}}' ./cmd/nest ./cmd/nest-client >> "$$stage/modules"; \
	done; \
	LC_ALL=C sort -u "$$stage/modules" > "$$stage/unique"; \
	{ echo 'Go runtime and standard library'; cat "$$(go env GOROOT)/LICENSE"; \
	while read -r name version dir; do \
		printf '\n%s %s\n\n' "$$name" "$$version"; \
		cat "$$dir"/LICENSE*; \
	done < "$$stage/unique"; } > dist/THIRD_PARTY_NOTICES.txt
	cp LICENSE dist/LICENSE
