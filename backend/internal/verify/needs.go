package verify

import (
	"context"
	"fmt"
	"os/exec"
	"regexp"
	"strings"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// Docker is the need for Docker with Compose. Any other need is a program.
const Docker = "docker"

// programName is what a need may be called: it is also the name of the system
// package that brings the program.
var programName = regexp.MustCompile(`^[a-z0-9][a-z0-9.+-]*$`)

// AllNeeds are the programs that the recipe's commands use: those it names in
// needs, else Docker when a command says docker.
func (r Recipe) AllNeeds() []string {
	if len(r.Needs) == 0 && strings.Contains(r.Start+r.Test+r.Stop, Docker) {
		return []string{Docker}
	}
	return r.Needs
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
	ctx, cancel := context.WithTimeout(ctx, dockerTimeout)
	defer cancel()
	if out, err := shell(ctx, "docker version --format '{{.Server.Version}}'").CombinedOutput(); err != nil {
		lines := strings.Split(strings.TrimSpace(string(out)), "\n")
		return "Docker does not answer on this machine (" + strings.TrimSpace(lines[len(lines)-1]) + ")"
	}
	if shell(ctx, "docker compose version").Run() != nil {
		return "Docker Compose is not installed on this machine"
	}
	return ""
}

// shell runs line in a shell. A person that was just added to the docker group
// gets it here: their running programs, AO among them, still go without it.
func shell(ctx context.Context, line string) *exec.Cmd {
	if joinedDockerGroup() {
		return aoprocess.CommandContext(ctx, "sg", Docker, "-c", line)
	}
	return aoprocess.CommandContext(ctx, "sh", "-c", line)
}
