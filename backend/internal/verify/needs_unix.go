//go:build !windows

package verify

import (
	"os"
	"os/exec"
	"os/user"
	"slices"
	"strconv"

	"golang.org/x/sys/unix"
)

const dockerSocket = "/var/run/docker.sock"

// joinedDockerGroup is whether this user is in the docker group and this
// process is not, as after an install that a restart has not followed.
func joinedDockerGroup() bool {
	if os.Getenv("DOCKER_HOST") != "" || unix.Access(dockerSocket, unix.F_OK) != nil || unix.Access(dockerSocket, unix.R_OK|unix.W_OK) == nil {
		return false
	}
	group, err := user.LookupGroup(Docker)
	if err != nil {
		return false
	}
	me, err := user.Current()
	if err != nil {
		return false
	}
	groups, err := me.GroupIds()
	if err != nil || !slices.Contains(groups, group.Gid) {
		return false
	}
	id, _ := strconv.Atoi(group.Gid)
	if mine, err := os.Getgroups(); err != nil || slices.Contains(mine, id) {
		return false
	}
	_, err = exec.LookPath("sg")
	return err == nil
}
