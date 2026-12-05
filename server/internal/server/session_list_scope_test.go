package server

import (
	"context"
	"encoding/json"
	"net/http"
	"reflect"
	"testing"

	"github.com/deepseek/dsh-connect/server/internal/protocol"
)

func TestMobileSessionListSendsOnlySortedReadAuthorizedWorkspaceIDs(t *testing.T) {
	environment := newAdminEnvironment(t)
	connector := pairConnector(t, environment.testEnvironment)
	workspaces := []protocol.Workspace{
		{ID: "ws-z", Name: "Z", Path: "/tmp/z"},
		{ID: "ws-b", Name: "B", Path: "/tmp/b"},
		{ID: "ws-a", Name: "A", Path: "/tmp/a"},
	}
	if _, err := environment.server.store.UpdateDeviceGrants(context.Background(), connector.deviceID, workspaces, []string{"read", "prompt"}, nowUTC()); err != nil {
		t.Fatal(err)
	}
	phone := loginMobile(t, environment, testOwnerEmail, testOwnerPassword, "Scoped iPhone")
	allowUserAccess(t, environment, phone.User.ID, connector.deviceID, []string{"ws-z", "ws-a"}, []string{"read"})
	allowUserAccess(t, environment, phone.User.ID, connector.deviceID, []string{"ws-b"}, []string{"prompt"})

	// An explicit non-read workspace must be rejected before issuing any command.
	endpoint := environment.http.URL + "/v1/mobile/sessions?deviceId=" + connector.deviceID
	status, body := testRequest(t, http.MethodGet, endpoint+"&workspaceId=ws-b", phone.AccessToken, nil)
	assertErrorResponse(t, status, body, http.StatusForbidden, protocol.CodeForbidden)

	for _, tc := range []struct {
		name       string
		query      string
		wantParams []string
		wantID     string
	}{
		{"all authorized read workspaces", "", []string{"ws-a", "ws-z"}, "sess-a"},
		{"explicit read workspace", "&workspaceId=ws-z", []string{"ws-z"}, "sess-z"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			type commandAnswer struct {
				params json.RawMessage
				err    error
			}
			answers := make(chan commandAnswer, 1)
			go func() {
				// Simulate an older Connector ignoring workspaceIds and returning
				// sessions outside the hint, including a prompt-only workspace.
				params, err := answerCommandWithParams(connector.connection, protocol.MethodSessionList, map[string]any{"sessions": []map[string]any{
					{"sessionId": "sess-a", "workspaceId": "ws-a", "title": "A"},
					{"sessionId": "sess-z", "workspaceId": "ws-z", "title": "Z"},
					{"sessionId": "sess-b", "workspaceId": "ws-b", "title": "B"},
				}})
				answers <- commandAnswer{params, err}
			}()
			status, body := testRequest(t, http.MethodGet, endpoint+tc.query, phone.AccessToken, nil)
			answer := <-answers
			if answer.err != nil {
				t.Fatal(answer.err)
			}
			if status != http.StatusOK {
				t.Fatalf("session list status=%d body=%s", status, body)
			}
			var params struct {
				WorkspaceIDs []string `json:"workspaceIds"`
			}
			if err := json.Unmarshal(answer.params, &params); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(params.WorkspaceIDs, tc.wantParams) {
				t.Fatalf("session.list workspaceIds=%v, want %v", params.WorkspaceIDs, tc.wantParams)
			}
			var listed protocol.MobileSessionListResponse
			decodeTestJSON(t, body, &listed)
			if tc.query == "" {
				if len(listed.Sessions) != 2 || listed.Sessions[0].WorkspaceID == "ws-b" || listed.Sessions[1].WorkspaceID == "ws-b" {
					t.Fatalf("server leaked ungranted session: %+v", listed.Sessions)
				}
			} else if len(listed.Sessions) != 1 || listed.Sessions[0].SessionID != tc.wantID {
				t.Fatalf("server failed to enforce explicit workspace filter: %+v", listed.Sessions)
			}
		})
	}
}
