package server

import (
	"sync"
	"time"
)

const (
	invitationAttemptWindow = time.Minute
	invitationBlockDuration = 5 * time.Minute
	invitationMaxFailures   = 5
	invitationMaxEntries    = 4096
)

type invitationAttempt struct {
	failures     int
	windowStart  time.Time
	blockedUntil time.Time
	lastSeen     time.Time
}

// invitationRateLimiter is a bounded in-process guard. Public deployments must
// also enforce equivalent limits at a shared ingress when running replicas.
type invitationRateLimiter struct {
	mu      sync.Mutex
	entries map[string]invitationAttempt
}

func newInvitationRateLimiter() *invitationRateLimiter {
	return &invitationRateLimiter{entries: make(map[string]invitationAttempt)}
}

func (l *invitationRateLimiter) allow(key string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.cleanupLocked(now)
	entry, exists := l.entries[key]
	return !exists || entry.blockedUntil.IsZero() || !now.Before(entry.blockedUntil)
}

func (l *invitationRateLimiter) failure(key string, now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.cleanupLocked(now)
	entry := l.entries[key]
	if entry.windowStart.IsZero() || now.Sub(entry.windowStart) >= invitationAttemptWindow || (!entry.blockedUntil.IsZero() && !now.Before(entry.blockedUntil)) {
		entry = invitationAttempt{windowStart: now}
	}
	entry.failures++
	entry.lastSeen = now
	if entry.failures >= invitationMaxFailures {
		entry.blockedUntil = now.Add(invitationBlockDuration)
	}
	l.entries[key] = entry
}

func (l *invitationRateLimiter) consume(key string, now time.Time) bool {
	if !l.allow(key, now) {
		return false
	}
	l.failure(key, now)
	return true
}

func (l *invitationRateLimiter) success(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.entries, key)
}

func (l *invitationRateLimiter) cleanupLocked(now time.Time) {
	if len(l.entries) < invitationMaxEntries {
		return
	}
	for key, entry := range l.entries {
		if now.Sub(entry.lastSeen) > invitationBlockDuration+invitationAttemptWindow {
			delete(l.entries, key)
		}
	}
	for len(l.entries) >= invitationMaxEntries {
		var oldestKey string
		var oldest time.Time
		for key, entry := range l.entries {
			if oldestKey == "" || entry.lastSeen.Before(oldest) {
				oldestKey, oldest = key, entry.lastSeen
			}
		}
		if oldestKey == "" {
			return
		}
		delete(l.entries, oldestKey)
	}
}
