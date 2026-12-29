package process

import "time"

// releaseTreeKill runs tree in the background. direct runs if tree fails or is still running after directAfter.
func releaseTreeKill(tree func() error, direct func(), directAfter time.Duration) {
	go func() {
		done := make(chan error, 1)
		go func() { done <- tree() }()
		timer := time.NewTimer(directAfter)
		select {
		case err := <-done:
			if !timer.Stop() {
				<-timer.C
			}
			if err != nil {
				direct()
			}
		case <-timer.C:
			direct()
		}
	}()
}
