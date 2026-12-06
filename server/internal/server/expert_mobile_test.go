package server

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/deepseek/dsh-connect/server/internal/protocol"
)

func expertTestBool(value bool) *bool { return &value }

func TestMobileExpertPromptRetiredAfterAuthorization(t *testing.T) {
	environment := newAdminEnvironment(t)
	connector := pairConnector(t, environment.testEnvironment)
	phone := loginMobile(t, environment, testOwnerEmail, testOwnerPassword, "Retirement phone")
	request := protocol.MobileExpertPromptRequest{
		RequestID: "retired_mobile_prompt", DeviceID: connector.deviceID, WorkspaceID: "ws-1",
		ExpertSelection: json.RawMessage(`{"expertId":"exp_mobile","version":"v1","sha256":"` + strings.Repeat("a", 64) + `"}`), Text: "cannot send",
	}
	path := environment.http.URL + "/v1/mobile/sessions/sess_expert/expert/prompt"
	status, body := testRequest(t, http.MethodPost, path, phone.AccessToken, request)
	assertErrorResponse(t, status, body, http.StatusForbidden, protocol.CodeForbidden)
	allowUserAccess(t, environment, phone.User.ID, connector.deviceID, []string{"ws-1"}, []string{"read", "prompt"})
	status, body = testRequest(t, http.MethodPost, path, phone.AccessToken, request)
	assertErrorResponse(t, status, body, http.StatusBadGateway, protocol.CodeMethodNotSupported)
	// The rejection is not a fabricated durable outcome; no command is forwarded.
	if _, found, err := environment.server.store.Idempotency(context.Background(), request.RequestID); err != nil || found {
		t.Fatalf("retired request persisted: found=%t err=%v", found, err)
	}
	status, body = testRequest(t, http.MethodPost, path, phone.AccessToken, request)
	assertErrorResponse(t, status, body, http.StatusBadGateway, protocol.CodeMethodNotSupported)
}

func TestMobileExpertRejectsInconsistentClearProjection(t *testing.T) {
	environment := newAdminEnvironment(t)
	connector := pairConnector(t, environment.testEnvironment)
	phone := loginMobile(t, environment, testOwnerEmail, testOwnerPassword, "Projection phone")
	allowUserAccess(t, environment, phone.User.ID, connector.deviceID, []string{"ws-1"}, []string{"read"})
	errCh := make(chan error, 1)
	go func() {
		errCh <- answerCommand(connector.connection, protocol.MethodSessionExpertGet, protocol.MobileSessionExpertResponse{
			SessionID: "sess_expert", WorkspaceID: "ws-1", Status: "ready",
			Current:      &protocol.SessionExpertRef{ExpertID: "exp_mobile", Version: "v1", SHA256: strings.Repeat("a", 64), EffectiveFromTurn: 1, SelectionSeq: 2},
			CurrentClear: expertTestBool(true),
		})
	}()
	status, body := testRequest(t, http.MethodGet, environment.http.URL+"/v1/mobile/sessions/sess_expert/expert?deviceId="+connector.deviceID+"&workspaceId=ws-1", phone.AccessToken, nil)
	assertErrorResponse(t, status, body, http.StatusInternalServerError, protocol.CodeInternalError)
	if err := <-errCh; err != nil {
		t.Fatal(err)
	}
}

func TestMobileExpertDirectoryRetiredAfterAuthorization(t *testing.T) {
	environment := newAdminEnvironment(t)
	connector := pairConnector(t, environment.testEnvironment)
	phone := loginMobile(t, environment, testOwnerEmail, testOwnerPassword, "Read only phone")
	path := "/v1/mobile/devices/" + connector.deviceID + "/experts?workspaceId=ws-1"
	status, body := testRequest(t, http.MethodGet, environment.http.URL+path, "", nil)
	assertErrorResponse(t, status, body, http.StatusUnauthorized, protocol.CodeUnauthorized)
	status, body = testRequest(t, http.MethodGet, environment.http.URL+path, phone.AccessToken, nil)
	assertErrorResponse(t, status, body, http.StatusForbidden, protocol.CodeForbidden)

	allowUserAccess(t, environment, phone.User.ID, connector.deviceID, []string{"ws-1"}, []string{"read"})
	// No desktop answer is supplied: forwarding the retired directory would
	// wait for the Connector instead of returning method_not_supported.
	status, body = testRequest(t, http.MethodGet, environment.http.URL+path, phone.AccessToken, nil)
	assertErrorResponse(t, status, body, http.StatusBadGateway, protocol.CodeMethodNotSupported)
	prompt := protocol.MobileExpertPromptRequest{
		RequestID: "read_only_prompt", DeviceID: connector.deviceID, WorkspaceID: "ws-1",
		ExpertSelection: json.RawMessage(`{"expertId":"exp_readonly","version":"v1","sha256":"` + strings.Repeat("b", 64) + `"}`), Text: "必须拒绝",
	}
	status, body = testRequest(t, http.MethodPost, environment.http.URL+"/v1/mobile/sessions/sess_expert/expert/prompt", phone.AccessToken, prompt)
	assertErrorResponse(t, status, body, http.StatusForbidden, protocol.CodeForbidden)
}

func TestMobileExpertPromptRetiredEvenWhenOffline(t *testing.T) {
	environment := newAdminEnvironment(t)
	connector := pairConnector(t, environment.testEnvironment)
	phone := loginMobile(t, environment, testOwnerEmail, testOwnerPassword, "Offline retirement phone")
	allowUserAccess(t, environment, phone.User.ID, connector.deviceID, []string{"ws-1"}, []string{"read", "prompt"})
	_ = connector.connection.Close(websocket.StatusNormalClosure, "test offline")
	deadline := time.Now().Add(time.Second)
	for environment.server.hub.Get(connector.deviceID) != nil && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if environment.server.hub.Get(connector.deviceID) != nil {
		t.Fatal("Connector did not become offline")
	}
	request := protocol.MobileExpertPromptRequest{RequestID: "offline_retired_prompt", DeviceID: connector.deviceID, WorkspaceID: "ws-1", ExpertSelection: json.RawMessage(`null`), ClearExpert: expertTestBool(true), Text: "retired"}
	status, body := testRequest(t, http.MethodPost, environment.http.URL+"/v1/mobile/sessions/sess_expert/expert/prompt", phone.AccessToken, request)
	assertErrorResponse(t, status, body, http.StatusBadGateway, protocol.CodeMethodNotSupported)
}
