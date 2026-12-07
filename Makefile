# `make` builds for this machine; `make dist` builds a binary for each
# platform colleagues are likely to use, in dist/.

PLATFORMS = darwin/arm64 darwin/amd64 linux/amd64 linux/arm64 windows/amd64

jirazilla: *.go web/*
	go build -o $@ .

test:
	go vet ./...
	go test ./...

lint:
	golangci-lint run ./...

dist: test
	@mkdir -p dist
	@for p in $(PLATFORMS); do \
		os=$${p%/*}; arch=$${p#*/}; ext=; [ $$os = windows ] && ext=.exe; \
		echo "building dist/jirazilla-$$os-$$arch$$ext"; \
		CGO_ENABLED=0 GOOS=$$os GOARCH=$$arch go build -trimpath -ldflags=-s -o dist/jirazilla-$$os-$$arch$$ext . || exit 1; \
	done

clean:
	rm -rf jirazilla dist

.PHONY: test lint dist clean
