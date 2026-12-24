package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"
)

func main() {
	stdin := ""
	if os.Getenv("AOEXT_READ_STDIN") == "1" {
		b, _ := io.ReadAll(os.Stdin)
		stdin = string(b)
	}
	out, _ := json.Marshal(map[string]any{
		"argv0": filepath.Base(os.Args[0]),
		"args":  os.Args[1:],
		"pid":   os.Getpid(),
		"stdin": stdin,
		"env":   os.Getenv("AOEXT_MARK"),
	})
	got := make(chan os.Signal, 1)
	if os.Getenv("AOEXT_WAIT_TERM") == "1" {
		signal.Notify(got, syscall.SIGTERM)
	}
	fmt.Println(string(out))
	fmt.Fprintln(os.Stderr, "aoext stderr")
	if os.Getenv("AOEXT_WAIT_TERM") == "1" {
		<-got
		os.Exit(42)
	}
	code, _ := strconv.Atoi(os.Getenv("AOEXT_EXIT"))
	os.Exit(code)
}
