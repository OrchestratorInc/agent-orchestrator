package verify

import (
	"context"
	"fmt"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"time"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// Docker is the need for Docker with Compose. Any other need is a program.
const Docker = "docker"

// programName is what a need may be called: it is also the name of the system
// package that brings the program.
var programName = regexp.MustCompile(`^[a-z0-9][a-z0-9.+-]*$`)

// callsDocker finds Docker as a program of a command, not in a file's name.
var callsDocker = regexp.MustCompile(`(?:^|[\s;&|("'])docker(?:-compose)?(?:$|[\s;&|)"'])`)

// AllNeeds are the programs that the recipe's commands use: those it names in
// needs, and Docker when a command calls it.
func (r Recipe) AllNeeds() []string {
	needs := slices.Clone(r.Needs)
	if !slices.Contains(needs, Docker) && slices.ContainsFunc([]string{r.Start, r.Test, r.Stop}, callsDocker.MatchString) {
		needs = append(needs, Docker)
	}
	return needs
}

// checkNeeds is what is wrong with a recipe's needs.
func checkNeeds(needs []string) error {
	for _, need := range needs {
		if !programName.MatchString(need) {
			return fmt.Errorf("needs: %q is not the name of a program, such as docker or python3", need)
		}
	}
	return nil
}

// Lacks is why this machine does not have what need is, or "".
func Lacks(ctx context.Context, need string) string {
	if need != Docker {
		if _, err := exec.LookPath(need); err != nil {
			return need + " is not installed on this machine"
		}
		return ""
	}
	if _, err := exec.LookPath(Docker); err != nil {
		return "Docker is not installed on this machine"
	}
	ctx, cancel := context.WithTimeout(ctx, dockerStartTimeout)
	defer cancel()
	if out, err := dockerQuestion(ctx, "docker version --format '{{.Server.Version}}'").CombinedOutput(); err != nil {
		lines := strings.Split(strings.TrimSpace(string(out)), "\n")
		return "Docker does not answer on this machine (" + strings.TrimSpace(lines[len(lines)-1]) + ")"
	}
	if dockerQuestion(ctx, "docker compose version").Run() != nil {
		return "Docker Compose is not installed on this machine"
	}
	return ""
}

// dockerQuestion is a shell that ends with ctx, also when docker left a child that holds its output open.
func dockerQuestion(ctx context.Context, line string) *exec.Cmd {
	cmd := shell(ctx, line)
	aoprocess.ConfigureTreeCancellation(cmd)
	cmd.WaitDelay = time.Second
	return cmd
}

// shell runs line in a shell. A person that was just added to the docker group
// gets it here: their running programs, AO among them, still go without it.
func shell(ctx context.Context, line string) *exec.Cmd {
	if joinedDockerGroup() {
		return aoprocess.CommandContext(ctx, "sg", Docker, "-c", line)
	}
	return aoprocess.CommandContext(ctx, "sh", "-c", line)
}
