package server

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/deepseek/dsh-connect/server/internal/protocol"
	"github.com/deepseek/dsh-connect/server/internal/store"
)

func recoveryPrompt(deviceID string) protocol.MobileExpertPromptRequest {
	return protocol.MobileExpertPromptRequest{
		RequestID: "expert_recovery_request", DeviceID: deviceID, WorkspaceID: "ws-1",
		ExpertSelection: json.RawMessage(`{"expertId":"exp_recovery","version":"v1","sha256":"` + strings.Repeat("d", 64) + `"}`),
		Text:            "恢复同一条专家输入",
	}
}

func retiredExpertParams(t *testing.T, request protocol.MobileExpertPromptRequest) protocol.SessionExpertPromptParams {
	t.Helper()
	selection, err := parseMobileExpertSelection(request.ExpertSelection, request.ClearExpert)
	if err != nil {
		t.Fatal(err)
	}
	return protocol.SessionExpertPromptParams{
		SessionID: "sess_expert", WorkspaceID: request.WorkspaceID, Mode: "queue",
		Content: []protocol.ContentPart{{Type: "text", Text: request.Text}}, ClientTimeZone: "UTC", ExpertSelection: selection,
	}
}

func TestRetiredExpertPromptDurableReplayAndConflict(t *testing.T) {
	for _, tc := range []struct {
		name         string
		result       json.RawMessage
		commandError *protocol.Error
		wantStatus   int
		wantCode     string
	}{
		{name: "accepted", result: json.RawMessage(`{"sessionId":"sess_expert","requestId":"expert_recovery_request","status":"accepted"}`), wantStatus: http.StatusOK},
		{name: "unknown", commandError: errorPtr(protocol.NewError(protocol.CodeOutcomeUnknown, "Host outcome remains unknown", true)), wantStatus: http.StatusBadGateway, wantCode: protocol.CodeOutcomeUnknown},
	} {
		t.Run(tc.name, func(t *testing.T) {
			environment := newAdminEnvironment(t)
			connector := pairConnector(t, environment.testEnvironment)
			phone := loginMobile(t, environment, testOwnerEmail, testOwnerPassword, "Replay phone")
			allowUserAccess(t, environment, phone.User.ID, connector.deviceID, []string{"ws-1"}, []string{"read", "prompt"})
			request := recoveryPrompt(connector.deviceID)
			params := retiredExpertParams(t, request)
			raw, err := json.Marshal(params)
			if err != nil {
				t.Fatal(err)
			}
			now := nowUTC()
			record := store.IdempotencyRecord{RequestID: request.RequestID, Method: protocol.MethodSessionExpertPrompt, DeviceID: connector.deviceID, RequestHash: hashRequest(protocol.MethodSessionExpertPrompt, connector.deviceID, raw), Result: tc.result, Error: tc.commandError, CreatedAt: now, CompletedAt: now}
			if err := environment.server.store.CompleteIdempotency(context.Background(), record); err != nil {
				t.Fatal(err)
			}
			path := environment.http.URL + "/v1/mobile/sessions/sess_expert/expert/prompt"
			for range 2 {
				status, body := testRequest(t, http.MethodPost, path, phone.AccessToken, request)
				if tc.wantCode != "" {
					assertErrorResponse(t, status, body, tc.wantStatus, tc.wantCode)
				} else if status != tc.wantStatus || string(body) == "" {
					t.Fatalf("accepted replay status=%d body=%s", status, body)
				}
			}
			changed := request
			changed.Text = "different content"
			status, body := testRequest(t, http.MethodPost, path, phone.AccessToken, changed)
			assertErrorResponse(t, status, body, http.StatusConflict, protocol.CodeIdempotencyConflict)
			persisted, found, err := environment.server.store.Idempotency(context.Background(), request.RequestID)
			if err != nil || !found || (tc.wantCode == protocol.CodeOutcomeUnknown && (persisted.Error == nil || persisted.Error.Code != protocol.CodeOutcomeUnknown)) {
				t.Fatalf("durable outcome changed: %+v found=%t err=%v", persisted, found, err)
			}
		})
	}
}

func TestRetiredExpertPromptJoinsExistingFlight(t *testing.T) {
	environment := newTestEnvironment(t)
	router := environment.server.router
	method := protocol.MethodSessionExpertPrompt
	deviceID := "dev_existing"
	params := protocol.SessionExpertPromptParams{SessionID: "sess_expert", WorkspaceID: "ws-1"}
	raw, err := json.Marshal(params)
	if err != nil {
		t.Fatal(err)
	}
	current := &flight{method: method, deviceID: deviceID, requestHash: hashRequest(method, deviceID, raw), done: make(chan struct{}), result: json.RawMessage(`{"status":"accepted"}`)}
	router.mu.Lock()
	router.flights["existing_flight"] = current
	router.mu.Unlock()
	defer func() { router.mu.Lock(); delete(router.flights, "existing_flight"); router.mu.Unlock() }()
	go func() { time.Sleep(10 * time.Millisecond); close(current.done) }()
	result, commandError := router.Execute(context.Background(), method, deviceID, "existing_flight", params, time.Second)
	if commandError != nil || string(result) != string(current.result) {
		t.Fatalf("shared flight result=%s err=%+v", result, commandError)
	}
	changed := params
	changed.WorkspaceID = "ws-other"
	_, commandError = router.Execute(context.Background(), method, deviceID, "existing_flight", changed, time.Second)
	if commandError == nil || commandError.Code != protocol.CodeIdempotencyConflict {
		t.Fatalf("in-flight conflict=%+v", commandError)
	}
}
