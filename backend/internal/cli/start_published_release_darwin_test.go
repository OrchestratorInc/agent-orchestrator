package cli

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestTemporaryPublishedReleasePassesTheSignatureCheck(t *testing.T) {
	setConfigEnv(t)
	c := &commandContext{deps: Deps{}.withDefaults()}
	ctx := context.Background()
	var out bytes.Buffer
	began := time.Now()
	app, err := c.fetchAppDarwin(ctx, &out)
	t.Logf("fetchAppDarwin took %s: app=%q err=%v\n%s", time.Since(began), app, err, out.String())
	if err != nil {
		t.Fatal(err)
	}
	began = time.Now()
	err = c.verifyDarwinApp(ctx, app, releaseTeamID)
	t.Logf("the check alone took %s: %v", time.Since(began), err)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("with another team: %v", c.verifyDarwinApp(ctx, app, "EQHXZ8M8AV"))
	f, err := os.OpenFile(filepath.Join(app, "Contents", "Resources", "app.asar"), os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString("x")
	_ = f.Close()
	err = c.verifyDarwinApp(ctx, app, releaseTeamID)
	t.Logf("after changing app.asar: %v", err)
	if err == nil {
		t.Fatal("a changed app passed the check")
	}
}
