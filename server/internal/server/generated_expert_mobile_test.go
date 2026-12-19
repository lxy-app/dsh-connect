package server

import (
	"net/http"
	"strings"
	"testing"

	"github.com/deepseek/dsh-connect/server/internal/protocol"
)

func generatedExpertFixture(t *testing.T, scopes []string) mobileModelFixture {
	t.Helper()
	return newMobileModelFixture(t, scopes)
}

func TestMobileGeneratedExpertDirectoryRequiresAccessAndRelaysMetadata(t *testing.T) {
	environment := newAdminEnvironment(t)
	connector := pairConnector(t, environment.testEnvironment)
	phone := loginMobile(t, environment, testOwnerEmail, testOwnerPassword, "Expert directory phone")
	path := "/v1/mobile/devices/" + connector.deviceID + "/generated-experts?workspaceId=ws-1"

	status, body := testRequest(t, http.MethodGet, environment.http.URL+path, "", nil)
	assertErrorResponse(t, status, body, http.StatusUnauthorized, protocol.CodeUnauthorized)
	status, body = testRequest(t, http.MethodGet, environment.http.URL+path, phone.AccessToken, nil)
	assertErrorResponse(t, status, body, http.StatusForbidden, protocol.CodeForbidden)

	allowUserAccess(t, environment, phone.User.ID, connector.deviceID, []string{"ws-1"}, []string{"read"})
	revision := strings.Repeat("a", 64)
	expected := map[string]any{
		"experts": []any{map[string]any{
			"name": "code-reviewer", "displayName": "代码审查", "description": "审查变更",
			"profession": "工程师", "revision": revision,
			"command": "/dshc-expert-code-reviewer-" + revision[:12],
		}},
		"unavailableCount": 1,
	}
	done := serveModelCommand(connector.connection, protocol.MethodExpertGeneratedList,
		map[string]any{"workspaceId": "ws-1"}, expected)
	status, body = testRequest(t, http.MethodGet, environment.http.URL+path, phone.AccessToken, nil)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if status != http.StatusOK {
		t.Fatalf("status=%d body=%s", status, body)
	}
	var listed protocol.MobileGeneratedExpertListResponse
	decodeTestJSON(t, body, &listed)
	if len(listed.Experts) != 1 || listed.Experts[0].Name != "code-reviewer" ||
		listed.Experts[0].Revision != revision || listed.UnavailableCount != 1 {
		t.Fatalf("unexpected directory: %+v", listed)
	}

	// A Connector response whose command does not match name+revision is rejected.
	invalid := map[string]any{
		"experts": []any{map[string]any{
			"name": "code-reviewer", "displayName": "代码审查", "description": "审查变更",
			"profession": "工程师", "revision": revision,
			"command": "/dshc-expert-other-" + revision[:12],
		}},
		"unavailableCount": 0,
	}
	done = serveModelCommand(connector.connection, protocol.MethodExpertGeneratedList,
		map[string]any{"workspaceId": "ws-1"}, invalid)
	status, body = testRequest(t, http.MethodGet, environment.http.URL+path, phone.AccessToken, nil)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	assertErrorResponse(t, status, body, http.StatusInternalServerError, protocol.CodeInternalError)
}

func TestMobileGeneratedExpertPromptValidationIdempotencyAndErrors(t *testing.T) {
	fixture := generatedExpertFixture(t, []string{"read", "prompt"})
	environment := fixture.environment
	promptURL := environment.http.URL + "/v1/mobile/sessions/sess-1/prompt"
	revision := strings.Repeat("a", 64)
	body := map[string]any{
		"requestId": "expert-prompt-1", "deviceId": fixture.connector.deviceID,
		"workspaceId": "ws-1", "mode": "queue", "text": "请审查",
		"expert": map[string]any{"name": "code-reviewer", "revision": revision},
	}

	for name, invalid := range map[string]map[string]any{
		"unknown nested field": {
			"name": "code-reviewer", "revision": revision, "extra": true,
		},
		"explicit null":    nil,
		"bad revision":     map[string]any{"name": "code-reviewer", "revision": strings.Repeat("a", 63)},
		"bad name":         map[string]any{"name": "Code Reviewer", "revision": revision},
		"missing revision": map[string]any{"name": "code-reviewer"},
	} {
		t.Run(name, func(t *testing.T) {
			request := map[string]any{
				"requestId": "invalid-" + name, "deviceId": fixture.connector.deviceID,
				"workspaceId": "ws-1", "mode": "queue", "text": "请审查",
				"expert": invalid,
			}
			if invalid == nil {
				request["expert"] = nil
			}
			status, responseBody := testRequest(t, http.MethodPost, promptURL, fixture.phone.AccessToken, request)
			assertErrorResponse(t, status, responseBody, http.StatusBadRequest, protocol.CodeInvalidRequest)
		})
	}
	steer := map[string]any{
		"requestId": "expert-prompt-steer", "deviceId": fixture.connector.deviceID,
		"workspaceId": "ws-1", "mode": "steer", "text": "请审查",
		"expert": map[string]any{"name": "code-reviewer", "revision": revision},
	}
	status, responseBody := testRequest(t, http.MethodPost, promptURL, fixture.phone.AccessToken, steer)
	assertErrorResponse(t, status, responseBody, http.StatusBadRequest, protocol.CodeInvalidRequest)

	result := map[string]any{"sessionId": "sess-1", "requestId": "expert-prompt-1", "status": "accepted"}
	done := serveModelCommand(fixture.connector.connection, protocol.MethodSessionGeneratedExpertPrompt, map[string]any{
		"sessionId": "sess-1", "workspaceId": "ws-1", "mode": "queue",
		"content":        []any{map[string]any{"type": "text", "text": "请审查"}},
		"clientTimeZone": "UTC",
		"expert":         map[string]any{"name": "code-reviewer", "revision": revision},
	}, result)
	status, responseBody = testRequest(t, http.MethodPost, promptURL, fixture.phone.AccessToken, body)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if status != http.StatusOK {
		t.Fatalf("status=%d body=%s", status, responseBody)
	}

	// The exact revision participates in request identity; a changed expert with
	// the same requestId conflicts before any Connector command is sent.
	conflict := map[string]any{
		"requestId": "expert-prompt-1", "deviceId": fixture.connector.deviceID,
		"workspaceId": "ws-1", "mode": "queue", "text": "请审查",
		"expert": map[string]any{"name": "code-reviewer", "revision": strings.Repeat("b", 64)},
	}
	status, responseBody = testRequest(t, http.MethodPost, promptURL, fixture.phone.AccessToken, conflict)
	assertErrorResponse(t, status, responseBody, http.StatusConflict, protocol.CodeIdempotencyConflict)

	changedWireError := protocol.NewError(protocol.CodeExpertChanged, "Expert revision has changed", false)
	done = serveFeedbackCommand(fixture.connector.connection, protocol.MethodSessionGeneratedExpertPrompt, nil, errorPtr(changedWireError))
	changed := map[string]any{
		"requestId": "expert-prompt-changed", "deviceId": fixture.connector.deviceID,
		"workspaceId": "ws-1", "mode": "queue", "text": "请审查",
		"expert": map[string]any{"name": "code-reviewer", "revision": revision},
	}
	status, responseBody = testRequest(t, http.MethodPost, promptURL, fixture.phone.AccessToken, changed)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	assertErrorResponse(t, status, responseBody, http.StatusConflict, protocol.CodeExpertChanged)

	done = serveFeedbackCommand(fixture.connector.connection, protocol.MethodSessionGeneratedExpertPrompt, nil,
		errorPtr(protocol.NewError("method_not_found", "unknown Connector method", false)))
	oldConnector := map[string]any{
		"requestId": "expert-prompt-old-connector", "deviceId": fixture.connector.deviceID,
		"workspaceId": "ws-1", "mode": "queue", "text": "请审查",
		"expert": map[string]any{"name": "code-reviewer", "revision": revision},
	}
	status, responseBody = testRequest(t, http.MethodPost, promptURL, fixture.phone.AccessToken, oldConnector)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	assertErrorResponse(t, status, responseBody, http.StatusBadGateway, protocol.CodeMethodNotSupported)
}

func TestMobileGeneratedExpertTranscriptRejection(t *testing.T) {
	fixture := generatedExpertFixture(t, []string{"read"})
	path := fixture.environment.http.URL + "/v1/mobile/sessions/sess-1/messages?deviceId="
	path += fixture.connector.deviceID + "&workspaceId=ws-1"
	expectedParams := map[string]any{"sessionId": "sess-1", "workspaceId": "ws-1", "limit": float64(30)}

	done := serveModelCommand(fixture.connector.connection, protocol.MethodSessionTranscript, expectedParams, map[string]any{
		"messages": []any{}, "hasMore": false, "active": false,
		"expertRejected": map[string]any{"reason": "unavailable", "at": 1234},
	})
	status, body := testRequest(t, http.MethodGet, path, fixture.phone.AccessToken, nil)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if status != http.StatusOK {
		t.Fatalf("status=%d body=%s", status, body)
	}
	var transcript protocol.MobileTranscriptResponse
	decodeTestJSON(t, body, &transcript)
	if transcript.ExpertRejected == nil || transcript.ExpertRejected.Reason != "unavailable" || transcript.ExpertRejected.At != 1234 {
		t.Fatalf("unexpected transcript rejection: %+v", transcript.ExpertRejected)
	}

	done = serveModelCommand(fixture.connector.connection, protocol.MethodSessionTranscript, expectedParams, map[string]any{
		"messages": []any{}, "hasMore": false, "active": false,
		"expertRejected": map[string]any{"reason": "invented", "at": -1},
	})
	status, body = testRequest(t, http.MethodGet, path, fixture.phone.AccessToken, nil)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if status != http.StatusOK {
		t.Fatalf("status=%d body=%s", status, body)
	}
	transcript = protocol.MobileTranscriptResponse{}
	decodeTestJSON(t, body, &transcript)
	if transcript.ExpertRejected != nil {
		t.Fatalf("invalid rejection metadata must be dropped: %+v", transcript.ExpertRejected)
	}
}
