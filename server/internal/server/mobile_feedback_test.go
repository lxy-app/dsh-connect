package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/coder/websocket"
	"github.com/deepseek/dsh-connect/server/internal/protocol"
)

type mobileFeedbackFixture struct {
	environment *adminEnvironment
	connector   pairedConnector
	phone       protocol.MobileSessionResponse
}

func newMobileFeedbackFixture(t *testing.T, scopes []string) mobileFeedbackFixture {
	t.Helper()
	environment := newAdminEnvironment(t)
	connector := pairConnector(t, environment.testEnvironment)
	phone := loginMobile(t, environment, testOwnerEmail, testOwnerPassword, "Feedback iPhone")
	allowUserAccess(t, environment, phone.User.ID, connector.deviceID, []string{"ws-1"}, scopes)
	return mobileFeedbackFixture{environment: environment, connector: connector, phone: phone}
}

func mobileFeedbackURL(fixture mobileFeedbackFixture, method string) string {
	base := fixture.environment.http.URL + "/v1/mobile/sessions/sess-1"
	query := "?deviceId=" + fixture.connector.deviceID + "&workspaceId=ws-1"
	if method == http.MethodGet {
		return base + "/feedback" + query
	}
	return base + "/messages/assistant-1/feedback" + query
}

func serveFeedbackCommand(connection *websocket.Conn, method string, result any, commandError *protocol.Error) <-chan error {
	done := make(chan error, 1)
	go func() {
		command, err := readWS[protocol.Command](connection)
		if err != nil {
			done <- err
			return
		}
		if command.Method != method {
			done <- fmt.Errorf("feedback method=%q; want %q", command.Method, method)
			return
		}
		if commandError != nil {
			done <- writeWS(connection, protocol.ErrorEnvelope{
				V: protocol.Version, Type: protocol.TypeError, RequestID: command.RequestID, Error: *commandError,
			})
			return
		}
		payload, err := json.Marshal(result)
		if err != nil {
			done <- err
			return
		}
		done <- writeWS(connection, protocol.Result{V: protocol.Version, Type: protocol.TypeResult, RequestID: command.RequestID, Result: payload})
	}()
	return done
}

func serveFeedbackMutation(connection *websocket.Conn, method, requestID string, expected map[string]any, result any) <-chan error {
	done := make(chan error, 1)
	go func() {
		command, err := readWS[protocol.Command](connection)
		if err != nil {
			done <- err
			return
		}
		if command.Method != method || command.RequestID != requestID {
			done <- fmt.Errorf("feedback mutation method=%q requestId=%q", command.Method, command.RequestID)
			return
		}
		var params map[string]any
		if err := json.Unmarshal(command.Params, &params); err != nil {
			done <- err
			return
		}
		if len(params) != len(expected) {
			done <- fmt.Errorf("feedback params=%v; want %v", params, expected)
			return
		}
		for key, value := range expected {
			if params[key] != value {
				done <- fmt.Errorf("feedback param %s=%v; want %v", key, params[key], value)
				return
			}
		}
		payload, err := json.Marshal(result)
		if err != nil {
			done <- err
			return
		}
		done <- writeWS(connection, protocol.Result{V: protocol.Version, Type: protocol.TypeResult, RequestID: command.RequestID, Result: payload})
	}()
	return done
}

func TestMobileFeedbackListPutDeleteWithoutPersistentFeedbackCopy(t *testing.T) {
	fixture := newMobileFeedbackFixture(t, []string{"read", "prompt"})
	item := map[string]any{
		"messageId": "assistant-1", "rating": "negative", "category": "instruction-following",
		"note": "遗漏了用户约束", "version": "version-1", "createdAt": 1_700_000_000_000, "updatedAt": 1_700_000_000_100,
	}
	done := serveFeedbackCommand(fixture.connector.connection, protocol.MethodSessionFeedbackList, map[string]any{"items": []any{item}}, nil)
	status, body := testRequest(t, http.MethodGet, mobileFeedbackURL(fixture, http.MethodGet), fixture.phone.AccessToken, nil)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if status != http.StatusOK {
		t.Fatalf("feedback list status=%d body=%s", status, body)
	}
	var listed protocol.MobileMessageFeedbackListResponse
	decodeTestJSON(t, body, &listed)
	if len(listed.Items) != 1 || listed.Items[0].CreatedAt != 1_700_000_000_000 || listed.Items[0].Note != item["note"].(string) {
		t.Fatalf("feedback list=%+v", listed.Items)
	}

	putBody := map[string]any{
		"requestId": "feedback-put-1", "rating": "negative", "category": "instruction-following",
		"note": item["note"], "ifVersion": nil,
	}
	done = serveFeedbackMutation(fixture.connector.connection, protocol.MethodSessionFeedbackPut, "feedback-put-1", map[string]any{
		"sessionId": "sess-1", "workspaceId": "ws-1", "messageId": "assistant-1", "rating": "negative",
		"category": "instruction-following", "note": item["note"], "ifVersion": nil,
	}, item)
	status, body = testRequest(t, http.MethodPut, mobileFeedbackURL(fixture, http.MethodPut), fixture.phone.AccessToken, putBody)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if status != http.StatusOK || !bytes.Contains(body, []byte(`"createdAt":1700000000000`)) {
		t.Fatalf("feedback put status=%d body=%s", status, body)
	}
	if _, found, err := fixture.environment.server.store.Idempotency(t.Context(), "feedback-put-1"); err != nil || found {
		t.Fatalf("feedback put persisted an idempotency result: found=%v err=%v", found, err)
	}

	deleteBody := map[string]any{"requestId": "feedback-delete-1", "ifVersion": "version-1"}
	done = serveFeedbackMutation(fixture.connector.connection, protocol.MethodSessionFeedbackDelete, "feedback-delete-1", map[string]any{
		"sessionId": "sess-1", "workspaceId": "ws-1", "messageId": "assistant-1", "ifVersion": "version-1",
	}, map[string]any{"absent": true})
	status, body = testRequest(t, http.MethodDelete, mobileFeedbackURL(fixture, http.MethodDelete), fixture.phone.AccessToken, deleteBody)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if status != http.StatusOK || string(body) != "{\"absent\":true}\n" {
		t.Fatalf("feedback delete status=%d body=%s", status, body)
	}
	if _, found, err := fixture.environment.server.store.Idempotency(t.Context(), "feedback-delete-1"); err != nil || found {
		t.Fatalf("feedback delete persisted an idempotency result: found=%v err=%v", found, err)
	}

	if persisted := dumpTable(t, fixture.environment.databaseURL, "idempotency_records"); bytes.Contains([]byte(persisted), []byte(item["note"].(string))) {
		t.Fatalf("Server persisted feedback note in idempotency store: %s", persisted)
	}
	status, body = testRequest(t, http.MethodGet, fixture.environment.http.URL+"/v1/admin/audit?action=mobile.session.feedback.put", testBootstrapToken, nil)
	if status != http.StatusOK || bytes.Contains(body, []byte(item["note"].(string))) {
		t.Fatalf("feedback audit leaked note or failed: status=%d body=%s", status, body)
	}
	if audited := dumpTable(t, fixture.environment.databaseURL, "audit_entries"); bytes.Contains([]byte(audited), []byte(item["note"].(string))) {
		t.Fatalf("Server persisted feedback note in audit store: %s", audited)
	}
}

func TestMobileFeedbackRequiresPromptWithoutSessionListPreflight(t *testing.T) {
	t.Run("prompt-only user policy can read feedback", func(t *testing.T) {
		fixture := newMobileFeedbackFixture(t, []string{"prompt"})
		done := serveFeedbackCommand(fixture.connector.connection, protocol.MethodSessionFeedbackList, map[string]any{"items": []any{}}, nil)
		status, body := testRequest(t, http.MethodGet, mobileFeedbackURL(fixture, http.MethodGet), fixture.phone.AccessToken, nil)
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		if status != http.StatusOK || string(body) != "{\"items\":[]}\n" {
			t.Fatalf("prompt-only feedback list status=%d body=%s", status, body)
		}
	})

	t.Run("desktop and user prompt-only never trigger session.list", func(t *testing.T) {
		environment := newAdminEnvironment(t)
		connector := pairConnectorWithScopes(t, environment.testEnvironment, []string{"prompt"})
		phone := loginMobile(t, environment, testOwnerEmail, testOwnerPassword, "Prompt-only feedback iPhone")
		allowUserAccess(t, environment, phone.User.ID, connector.deviceID, []string{"ws-1"}, []string{"prompt"})
		fixture := mobileFeedbackFixture{environment: environment, connector: connector, phone: phone}
		// serveFeedbackCommand expects the feedback method as the very first frame;
		// any session.list preflight fails the test instead of being answered.
		done := serveFeedbackCommand(fixture.connector.connection, protocol.MethodSessionFeedbackList, map[string]any{"items": []any{}}, nil)
		status, body := testRequest(t, http.MethodGet, mobileFeedbackURL(fixture, http.MethodGet), fixture.phone.AccessToken, nil)
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		if status != http.StatusOK || string(body) != "{\"items\":[]}\n" {
			t.Fatalf("desktop prompt-only feedback list status=%d body=%s", status, body)
		}
	})

	t.Run("read-only policy denied before Connector", func(t *testing.T) {
		fixture := newMobileFeedbackFixture(t, []string{"read"})
		for _, method := range []string{http.MethodGet, http.MethodPut, http.MethodDelete} {
			var body any
			if method == http.MethodPut {
				body = map[string]any{"requestId": "read-only-put", "rating": "positive", "ifVersion": nil}
			} else if method == http.MethodDelete {
				body = map[string]any{"requestId": "read-only-delete", "ifVersion": "version-1"}
			}
			status, response := testRequest(t, method, mobileFeedbackURL(fixture, method), fixture.phone.AccessToken, body)
			assertErrorResponse(t, status, response, http.StatusForbidden, protocol.CodeForbidden)
		}
	})
}

func TestMobileFeedbackStrictJSONDecoding(t *testing.T) {
	s := &Server{config: Config{MaxPayloadBytes: 4096}}
	putCases := []string{
		`{"requestId":"r","rating":"positive","ifVersion":null,"deviceId":"d"}`,
		`{"requestId":"r","rating":"positive","ifVersion":null,"workspaceId":"w"}`,
		`{"requestId":"r","rating":"neutral","ifVersion":null}`,
		`{"requestId":"r","rating":"positive","ifVersion":null,"category":null}`,
		`{"requestId":"r","rating":"positive","ifVersion":null,"note":null}`,
		`{"requestId":"r","rating":"positive","ifVersion":null,"note":"   "}`,
		`{"requestId":"r","rating":"positive"}`,
		`{"requestId":"r","rating":"positive","ifVersion":1}`,
		`{"requestId":"r","rating":"positive","ifVersion":null} {}`,
	}
	for _, body := range putCases {
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodPut, "/feedback?deviceId=d&workspaceId=w", strings.NewReader(body))
		r.SetPathValue("sessionId", "s")
		r.SetPathValue("messageId", "m")
		s.handleMobileFeedbackPut(w, r)
		assertErrorResponse(t, w.Code, w.Body.Bytes(), http.StatusBadRequest, protocol.CodeInvalidRequest)
	}
	deleteCases := []string{
		`{"requestId":"r","ifVersion":"v","rating":"positive"}`,
		`{"requestId":"r","ifVersion":null}`,
		`{"requestId":"r"}`,
		`{"ifVersion":"v"}`,
	}
	for _, body := range deleteCases {
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodDelete, "/feedback?deviceId=d&workspaceId=w", strings.NewReader(body))
		r.SetPathValue("sessionId", "s")
		r.SetPathValue("messageId", "m")
		s.handleMobileFeedbackDelete(w, r)
		assertErrorResponse(t, w.Code, w.Body.Bytes(), http.StatusBadRequest, protocol.CodeInvalidRequest)
	}

	// JSON whitespace around an explicit null retains the PUT create semantics;
	// this unauthenticated fixture reaches authorization instead of rejecting it.
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodPut, "/feedback?deviceId=d&workspaceId=w", strings.NewReader(`{"requestId":"r","rating":"positive","ifVersion":   null }`))
	r.SetPathValue("sessionId", "s")
	r.SetPathValue("messageId", "m")
	s.handleMobileFeedbackPut(w, r)
	assertErrorResponse(t, w.Code, w.Body.Bytes(), http.StatusUnauthorized, protocol.CodeUnauthorized)
}

func TestMobileFeedbackErrorMappingAndStrictDesktopResponses(t *testing.T) {
	fixture := newMobileFeedbackFixture(t, []string{"read", "prompt"})
	cases := []struct {
		name       string
		code       string
		wantStatus int
		wantCode   string
	}{
		{name: "version conflict", code: protocol.CodeConflict, wantStatus: http.StatusConflict, wantCode: protocol.CodeConflict},
		{name: "missing target", code: protocol.CodeNotFound, wantStatus: http.StatusNotFound, wantCode: protocol.CodeNotFound},
		{name: "invalid note", code: protocol.CodeInvalidRequest, wantStatus: http.StatusBadRequest, wantCode: protocol.CodeInvalidRequest},
		{name: "large note", code: protocol.CodePayloadTooLarge, wantStatus: http.StatusRequestEntityTooLarge, wantCode: protocol.CodePayloadTooLarge},
		{name: "old Connector", code: "method_not_found", wantStatus: http.StatusBadGateway, wantCode: protocol.CodeMethodNotSupported},
		{name: "Connector permission", code: "permission_denied", wantStatus: http.StatusForbidden, wantCode: protocol.CodeForbidden},
	}
	for index, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			requestID := fmt.Sprintf("feedback-error-%d", index)
			done := serveFeedbackCommand(fixture.connector.connection, protocol.MethodSessionFeedbackPut, nil, errorPtr(protocol.NewError(test.code, "test failure", false)))
			status, body := testRequest(t, http.MethodPut, mobileFeedbackURL(fixture, http.MethodPut), fixture.phone.AccessToken, map[string]any{
				"requestId": requestID, "rating": "positive", "ifVersion": nil,
			})
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			assertErrorResponse(t, status, body, test.wantStatus, test.wantCode)
		})
	}

	done := serveFeedbackCommand(fixture.connector.connection, protocol.MethodSessionFeedbackList, map[string]any{
		"items": []any{map[string]any{
			"messageId": "assistant-1", "rating": "positive", "version": "v1", "createdAt": 1, "updatedAt": 1, "sessionId": "sess-1",
		}},
	}, nil)
	status, body := testRequest(t, http.MethodGet, mobileFeedbackURL(fixture, http.MethodGet), fixture.phone.AccessToken, nil)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	assertErrorResponse(t, status, body, http.StatusInternalServerError, protocol.CodeInternalError)
}

func TestMobileTranscriptPersistentMessageIDMarker(t *testing.T) {
	t.Run("preserves real Host ids and omits marker for display fallback", func(t *testing.T) {
		fixture := newMobileFeedbackFixture(t, []string{"read", "prompt"})
		done := make(chan error, 1)
		go func() {
			done <- answerCommand(fixture.connector.connection, protocol.MethodSessionTranscript, map[string]any{
				"messages": []map[string]any{
					{"id": "host-message-1", "idPersistent": true, "seq": 7, "role": "assistant", "text": "real", "occurredAt": "2026-12-01T00:00:00Z"},
					{"id": "message-8", "seq": 8, "role": "assistant", "text": "fallback", "occurredAt": "2026-12-01T00:00:01Z"},
				},
				"hasMore": false, "active": false,
			})
		}()
		url := fixture.environment.http.URL + "/v1/mobile/sessions/sess-1/messages?deviceId=" + fixture.connector.deviceID + "&workspaceId=ws-1"
		status, body := testRequest(t, http.MethodGet, url, fixture.phone.AccessToken, nil)
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		if status != http.StatusOK {
			t.Fatalf("transcript status=%d body=%s", status, body)
		}
		var response protocol.MobileTranscriptResponse
		decodeTestJSON(t, body, &response)
		if len(response.Messages) != 2 || !response.Messages[0].IDPersistent || response.Messages[1].IDPersistent || response.Messages[1].ID != "message-8" {
			t.Fatalf("unexpected persistent id projection: %+v", response.Messages)
		}
	})

	t.Run("rejects a synthetic fallback falsely marked persistent", func(t *testing.T) {
		fixture := newMobileFeedbackFixture(t, []string{"read", "prompt"})
		done := make(chan error, 1)
		go func() {
			done <- answerCommand(fixture.connector.connection, protocol.MethodSessionTranscript, map[string]any{
				"messages": []map[string]any{
					{"id": "message-9", "idPersistent": true, "seq": 9, "role": "assistant", "text": "fallback", "occurredAt": "2026-12-01T00:00:00Z"},
				},
				"hasMore": false, "active": false,
			})
		}()
		url := fixture.environment.http.URL + "/v1/mobile/sessions/sess-1/messages?deviceId=" + fixture.connector.deviceID + "&workspaceId=ws-1"
		status, body := testRequest(t, http.MethodGet, url, fixture.phone.AccessToken, nil)
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		assertErrorResponse(t, status, body, http.StatusInternalServerError, protocol.CodeInternalError)
	})
}
