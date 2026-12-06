package server

import (
	"testing"

	"github.com/deepseek/dsh-connect/server/internal/protocol"
)

func TestRequiredScope(t *testing.T) {
	t.Parallel()
	tests := map[string]string{
		protocol.MethodSessionList:           "read",
		protocol.MethodSessionPage:           "read",
		protocol.MethodSessionFollow:         "read",
		protocol.MethodSessionUnfollow:       "read",
		protocol.MethodSessionCreate:         "prompt",
		protocol.MethodSessionPrompt:         "prompt",
		protocol.MethodSessionModelCatalog:   "read",
		protocol.MethodSessionModelSelect:    "prompt",
		protocol.MethodSessionPresetGet:      "read",
		protocol.MethodSessionQueueList:      "read",
		protocol.MethodSessionQueueUpdate:    "prompt",
		protocol.MethodSessionFeedbackList:   "prompt",
		protocol.MethodSessionFeedbackPut:    "prompt",
		protocol.MethodSessionFeedbackDelete: "prompt",
		protocol.MethodSessionCancel:         "cancel",
		protocol.MethodExpertLocalList:       "read",
		protocol.MethodSessionExpertGet:      "read",
		protocol.MethodSessionExpertPrompt:   "prompt",
	}
	for method, expected := range tests {
		actual, ok := requiredScope(method)
		if !ok || actual != expected {
			t.Errorf("requiredScope(%q) = %q, %v; want %q, true", method, actual, ok, expected)
		}
	}
	if _, ok := requiredScope("shell.exec"); ok {
		t.Fatal("arbitrary methods must not receive a scope")
	}
	if !isDurableIdempotentMethod(protocol.MethodSessionModelSelect) {
		t.Fatal("model selection must use durable requestId idempotency")
	}
	if !isDurableIdempotentMethod(protocol.MethodSessionExpertPrompt) {
		t.Fatal("expert prompt must use durable requestId idempotency")
	}
	if isDurableIdempotentMethod(protocol.MethodSessionModelCatalog) {
		t.Fatal("read-only model catalog must not create idempotency records")
	}
	if isDurableIdempotentMethod(protocol.MethodSessionFeedbackList) ||
		isDurableIdempotentMethod(protocol.MethodSessionFeedbackPut) || isDurableIdempotentMethod(protocol.MethodSessionFeedbackDelete) {
		t.Fatal("feedback must not persist results in the Server idempotency store")
	}
}
