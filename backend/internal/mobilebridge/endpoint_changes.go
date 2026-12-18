package mobilebridge

import "sync"

// EndpointChanges tells subscribers that the advertised endpoints changed.
type EndpointChanges struct {
	mu   sync.Mutex
	subs map[chan struct{}]struct{}
}

// Notify wakes every subscriber without blocking. Wakes a subscriber has not
// read yet collapse into one.
func (c *EndpointChanges) Notify() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for ch := range c.subs {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

// Subscribe returns a channel that receives a value after each change, and a
// function that ends the subscription. The first value is there at once, for a
// change the subscriber may have missed before it subscribed.
func (c *EndpointChanges) Subscribe() (<-chan struct{}, func()) {
	ch := make(chan struct{}, 1)
	ch <- struct{}{}
	c.mu.Lock()
	if c.subs == nil {
		c.subs = make(map[chan struct{}]struct{})
	}
	c.subs[ch] = struct{}{}
	c.mu.Unlock()
	return ch, func() {
		c.mu.Lock()
		delete(c.subs, ch)
		c.mu.Unlock()
	}
}
