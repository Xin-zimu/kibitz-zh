// Command compress-assets precompresses the built web client into .br (brotli)
// and .gz (gzip) siblings, so the relay can serve the smallest encoding each
// client accepts. It is pure Go — no external gzip/brotli binary — so it runs
// anywhere `go` does (including the goreleaser CI before-hook).
package main

import (
	"compress/gzip"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/andybalholm/brotli"
)

// wasmPartCount is how many independently-compressed chunks the browser core is
// split into. The client fetches them in parallel: on a lossy long-haul link a
// single TCP stream is limited by its congestion window (measured ~17 KB/s from
// China to the relay), while six parallel streams sustained ~82 KB/s — a 4.7x
// throughput gain that turns a three-minute first load into roughly half a
// minute. Six matches the per-origin HTTP/1.1 connection limit, so a seventh
// part would only queue behind the others.
const wasmPartCount = 6

// wasmPartManifest is what the client reads before fetching the parts. Sizes are
// the DECOMPRESSED byte counts, so the client can verify every part and the
// reassembled core instead of trusting a truncated stream.
type wasmPartManifest struct {
	Total int        `json:"total"`
	Parts []wasmPart `json:"parts"`
}

type wasmPart struct {
	Name string `json:"name"`
	Size int    `json:"size"`
}

// compressible extensions — text and wasm. Already-compressed assets (png, gz,
// br) are skipped.
var compressible = map[string]bool{
	".wasm": true, ".js": true, ".css": true, ".html": true,
	".json": true, ".svg": true, ".webmanifest": true, ".txt": true,
}

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: compress-assets <dir>")
		os.Exit(2)
	}
	if err := run(os.Args[1]); err != nil {
		fmt.Fprintln(os.Stderr, "compress-assets:", err)
		os.Exit(1)
	}
}

func run(dir string) error {
	if err := pinShellAssets(dir); err != nil {
		return err
	}
	// 1) Precompress every regular compressible asset (the whole shell plus the
	//    whole wasm core, which stays as the fallback for clients that cannot do
	//    parallel range fetches).
	err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		if !compressible[strings.ToLower(filepath.Ext(p))] {
			return nil
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		// brotli quality 11 for small files; 9 for the large wasm to keep the
		// dev loop snappy — 9 already beats gzip -9 and 11's extra gain is tiny.
		q := brotli.BestCompression
		if len(data) > 1<<20 {
			q = 9
		}
		if err := writeBrotli(p+".br", data, q); err != nil {
			return err
		}
		if err := writeGzip(p+".gz", data); err != nil {
			return err
		}
		fmt.Printf("  %-20s %8d  → br %8d  gz %8d\n", filepath.Base(p), len(data), fileSize(p+".br"), fileSize(p+".gz"))
		return nil
	})
	if err != nil {
		return err
	}

	// 2) Split the core into separately compressed parts + a manifest. Done after
	//    the walk so the newly written parts and manifest are not themselves
	//    swept up by the loop above.
	return splitWasm(filepath.Join(dir, "kibitz.wasm"))
}

// pinShellAssets binds the built HTML to the exact JS, CSS and WASM it was
// built with. A deployment or offline fallback can otherwise mix releases
// between requests even when all responses have the expected length.
func pinShellAssets(dir string) error {
	core, err := os.ReadFile(filepath.Join(dir, "kibitz.wasm"))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	index := filepath.Join(dir, "index.html")
	html, err := os.ReadFile(index)
	if err != nil {
		return err
	}
	asset := regexp.MustCompile(`(?:src|href)="([\w.-]+\.(?:js|css))"(?: integrity="[^"]*")?`)
	var assetErr error
	html = asset.ReplaceAllFunc(html, func(match []byte) []byte {
		parts := asset.FindSubmatch(match)
		if assetErr != nil {
			return match
		}
		data, err := os.ReadFile(filepath.Join(dir, string(parts[1])))
		if err != nil {
			assetErr = err
			return match
		}
		attribute, _, _ := strings.Cut(string(match), " ")
		return []byte(attribute + ` integrity="` + integrity(data) + `"`)
	})
	if assetErr != nil {
		return assetErr
	}
	coreAttr := regexp.MustCompile(`data-core-integrity="[^"]*"`)
	if !coreAttr.Match(html) {
		return fmt.Errorf("missing data-core-integrity in %s", index)
	}
	html = coreAttr.ReplaceAll(html, []byte(`data-core-integrity="`+integrity(core)+`"`))
	workerPath := filepath.Join(dir, "service-worker.js")
	worker, err := os.ReadFile(workerPath)
	if err != nil {
		return err
	}
	cache := regexp.MustCompile(`"kibitz-shell-[^"]+"`)
	// Include worker policy and the entry document in the cache generation.
	worker = cache.ReplaceAll(worker, []byte(`"kibitz-shell-build"`))
	release := regexp.MustCompile(`data-sw-release="[^"]*"`)
	if !release.Match(html) {
		return fmt.Errorf("missing data-sw-release in %s", index)
	}
	html = release.ReplaceAll(html, []byte(`data-sw-release=""`))
	key := sha256.Sum256(append(append([]byte{}, worker...), html...))
	worker = cache.ReplaceAll(worker, []byte(fmt.Sprintf(`"kibitz-shell-%x"`, key)))
	html = release.ReplaceAll(html, []byte(fmt.Sprintf(`data-sw-release="%x"`, key)))
	if err := os.WriteFile(workerPath, worker, 0o644); err != nil {
		return err
	}
	return os.WriteFile(index, html, 0o644)
}

func integrity(data []byte) string {
	hash := sha256.Sum256(data)
	return "sha256-" + base64.StdEncoding.EncodeToString(hash[:])
}

// splitWasm cuts the wasm core into wasmPartCount equally sized chunks, writes a
// brotli and gzip sibling for each (the relay negotiates whichever the browser
// accepts), and writes kibitz.wasm.parts.json describing them. A missing core is
// not an error: `make wasm` always builds it first, and a stale tree without one
// should still compress the shell.
func splitWasm(wasmPath string) error {
	data, err := os.ReadFile(wasmPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if len(data) == 0 {
		return nil
	}

	chunk := (len(data) + wasmPartCount - 1) / wasmPartCount
	manifest := wasmPartManifest{Total: len(data), Parts: make([]wasmPart, 0, wasmPartCount)}
	for i := 0; i < wasmPartCount; i++ {
		lo := i * chunk
		if lo >= len(data) {
			break
		}
		hi := lo + chunk
		if hi > len(data) {
			hi = len(data)
		}
		seg := data[lo:hi]
		name := fmt.Sprintf("%s.part%d", filepath.Base(wasmPath), i)
		p := filepath.Join(filepath.Dir(wasmPath), name)
		// Each part is ~1.9 MB, so use the same quality as the whole core.
		if err := writeBrotli(p+".br", seg, 9); err != nil {
			return err
		}
		if err := writeGzip(p+".gz", seg); err != nil {
			return err
		}
		manifest.Parts = append(manifest.Parts, wasmPart{Name: name, Size: len(seg)})
		fmt.Printf("  %-20s %8d  → br %8d  gz %8d\n", name, len(seg), fileSize(p+".br"), fileSize(p+".gz"))
	}

	body, err := json.Marshal(manifest)
	if err != nil {
		return err
	}
	mp := filepath.Join(filepath.Dir(wasmPath), "kibitz.wasm.parts.json")
	if err := os.WriteFile(mp, body, 0o644); err != nil {
		return err
	}
	if err := writeBrotli(mp+".br", body, brotli.BestCompression); err != nil {
		return err
	}
	if err := writeGzip(mp+".gz", body); err != nil {
		return err
	}
	fmt.Printf("  %-20s %8d parts  → br %8d  gz %8d\n", "wasm manifest", len(manifest.Parts), fileSize(mp+".br"), fileSize(mp+".gz"))
	return nil
}

func writeBrotli(path string, data []byte, quality int) error {
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	w := brotli.NewWriterLevel(f, quality)
	if _, err := w.Write(data); err != nil {
		return err
	}
	return w.Close()
}

func writeGzip(path string, data []byte) error {
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	w, err := gzip.NewWriterLevel(f, gzip.BestCompression)
	if err != nil {
		return err
	}
	if _, err := w.Write(data); err != nil {
		return err
	}
	return w.Close()
}

func fileSize(p string) int64 {
	fi, err := os.Stat(p)
	if err != nil {
		return -1
	}
	return fi.Size()
}
