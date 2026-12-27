package agentexit

import "os/exec"

func exitSignal(*exec.ExitError) int { return 0 }
