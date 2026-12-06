package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/deepseek/dsh-connect/server/internal/protocol"
	"github.com/deepseek/dsh-connect/server/internal/store"
)

func testPagedSummaries(count int) []connectorSessionSummary {
	rows := make([]connectorSessionSummary, 0, count)
	for index := 0; index < count; index++ {
		rows = append(rows, connectorSessionSummary{
			SessionID: fmt.Sprintf("sess-%04d", index), WorkspaceID: "ws-1",
			Title:  fmt.Sprintf("Title %04d %s", index, strings.Repeat("summary", 16)),
			Status: "idle", UpdatedAt: time.Unix(int64(index), 0).UTC(),
		})
	}
	return rows
}

func TestCollectConnectorSessionsReassemblesOversizedLogicalList(t *testing.T) {
	environment := newTestEnvironment(t)
	connector := pairConnector(t, environment)
	rows := testPagedSummaries(460)
	full, err := json.Marshal(connectorSessionList{Sessions: rows})
	if err != nil || len(full) <= 64<<10 {
		t.Fatalf("test fixture must exceed the original 64KiB limit: size=%d err=%v", len(full), err)
	}
	cursors := []string{strings.Repeat("a", 32), strings.Repeat("b", 32)}
	pages := []connectorSessionList{
		{Sessions: rows[:170], NextCursor: cursors[0]},
		{Sessions: rows[170:340], NextCursor: cursors[1]},
		{Sessions: rows[340:]},
	}
	resultCh := make(chan error, 1)
	go func() {
		for index, page := range pages {
			command, readErr := readWS[protocol.Command](connector.connection)
			if readErr != nil {
				resultCh <- readErr
				return
			}
			if command.Method != protocol.MethodSessionList {
				resultCh <- fmt.Errorf("command method=%q", command.Method)
				return
			}
			var params struct {
				PageBytes  int      `json:"pageBytes"`
				PageCursor string   `json:"pageCursor"`
				Workspaces []string `json:"workspaceIds"`
			}
			if err := json.Unmarshal(command.Params, &params); err != nil || params.PageBytes != listFrameBudget || len(params.Workspaces) != 1 || params.Workspaces[0] != "ws-1" || (index > 0 && params.PageCursor != cursors[index-1]) || (index == 0 && params.PageCursor != "") {
				resultCh <- fmt.Errorf("unexpected Session list page %d params: %s (%v)", index, command.Params, err)
				return
			}
			payload, marshalErr := json.Marshal(page)
			if marshalErr != nil {
				resultCh <- marshalErr
				return
			}
			frame := protocol.Result{V: 1, Type: protocol.TypeResult, RequestID: command.RequestID, Result: payload}
			bytes, marshalErr := json.Marshal(frame)
			if marshalErr != nil || len(bytes) > listFrameBudget {
				resultCh <- fmt.Errorf("page frame exceeds limit: %d bytes (%v)", len(bytes), marshalErr)
				return
			}
			if writeErr := writeWS(connector.connection, frame); writeErr != nil {
				resultCh <- writeErr
				return
			}
		}
		resultCh <- nil
	}()
	checks := 0
	listed, commandError := environment.server.collectConnectorSessions(context.Background(), connector.deviceID, "req_initial", map[string]any{"workspaceIds": []string{"ws-1"}}, func(context.Context) *protocol.Error { checks++; return nil })
	if commandError != nil {
		t.Fatalf("paged list failed: %+v", commandError)
	}
	if err := <-resultCh; err != nil {
		t.Fatal(err)
	}
	if checks != len(pages)+1 || len(listed.Sessions) != len(rows) {
		t.Fatalf("access checks=%d rows=%d, want %d and %d", checks, len(listed.Sessions), len(pages)+1, len(rows))
	}
	for index, session := range listed.Sessions {
		if session != rows[index] {
			t.Fatalf("list row %d changed: %+v", index, session)
		}
	}
}

func TestCollectConnectorSessionsRejectsMalformedCursorWithoutPartialRows(t *testing.T) {
	environment := newTestEnvironment(t)
	connector := pairConnector(t, environment)
	resultCh := make(chan error, 1)
	go func() {
		resultCh <- answerCommand(connector.connection, protocol.MethodSessionList, map[string]any{
			"sessions": []map[string]any{{"sessionId": "s1", "workspaceId": "ws-1"}}, "nextCursor": "bad",
		})
	}()
	listed, commandError := environment.server.collectConnectorSessions(context.Background(), connector.deviceID, "req_cursor", map[string]any{"workspaceIds": []string{"ws-1"}}, func(context.Context) *protocol.Error { return nil })
	if err := <-resultCh; err != nil {
		t.Fatal(err)
	}
	if commandError == nil || commandError.Code != protocol.CodeInternalError || len(listed.Sessions) != 0 {
		t.Fatalf("malformed cursor must fail closed: list=%+v error=%+v", listed, commandError)
	}
}

func TestMobileSessionListRevocationDuringPagesDiscardsEarlierRows(t *testing.T) {
	environment := newAdminEnvironment(t)
	connector := pairConnector(t, environment.testEnvironment)
	phone := loginMobile(t, environment, testOwnerEmail, testOwnerPassword, "Revocation iPhone")
	policy := allowUserAccess(t, environment, phone.User.ID, connector.deviceID, []string{"ws-1"}, []string{"read"})
	firstSent := make(chan struct{})
	secondReceived := make(chan struct{})
	releaseSecond := make(chan struct{})
	responseErrors := make(chan error, 1)
	go func() {
		command, err := readWS[protocol.Command](connector.connection)
		if err != nil {
			responseErrors <- err
			return
		}
		first, _ := json.Marshal(connectorSessionList{Sessions: testPagedSummaries(1), NextCursor: strings.Repeat("c", 32)})
		if err := writeWS(connector.connection, protocol.Result{V: 1, Type: protocol.TypeResult, RequestID: command.RequestID, Result: first}); err != nil {
			responseErrors <- err
			return
		}
		close(firstSent)
		command, err = readWS[protocol.Command](connector.connection)
		if err != nil {
			responseErrors <- err
			return
		}
		close(secondReceived)
		<-releaseSecond
		second, _ := json.Marshal(connectorSessionList{Sessions: testPagedSummaries(2)[1:]})
		responseErrors <- writeWS(connector.connection, protocol.Result{V: 1, Type: protocol.TypeResult, RequestID: command.RequestID, Result: second})
	}()
	result := make(chan protocol.MobileSessionListResponse, 1)
	errCh := make(chan error, 1)
	go func() {
		request, err := http.NewRequest(http.MethodGet, environment.http.URL+"/v1/mobile/sessions", nil)
		if err != nil {
			errCh <- err
			return
		}
		request.Header.Set("Authorization", "Bearer "+phone.AccessToken)
		reply, err := http.DefaultClient.Do(request)
		if err != nil {
			errCh <- err
			return
		}
		defer reply.Body.Close()
		var response protocol.MobileSessionListResponse
		if err := json.NewDecoder(reply.Body).Decode(&response); err != nil {
			errCh <- err
			return
		}
		result <- response
	}()
	select {
	case <-firstSent:
	case <-time.After(3 * time.Second):
		t.Fatal("first page not sent")
	}
	select {
	case <-secondReceived:
	case <-time.After(3 * time.Second):
		t.Fatal("second page was not requested")
	}
	// Revoke while the second response is held. The final Server access check
	// must discard the already received first page.
	if _, err := environment.server.store.UpdateAccessPolicy(context.Background(), policy.PolicyID, policy.Revision, store.AccessPolicyUpdate{Enabled: boolPtr(false)}); err != nil {
		t.Fatal(err)
	}
	close(releaseSecond)
	if err := <-responseErrors; err != nil {
		t.Fatal(err)
	}
	select {
	case response := <-result:
		if len(response.Sessions) != 0 || len(response.Warnings) != 1 || response.Warnings[0].Code != protocol.CodeForbidden {
			t.Fatalf("revoked list must have no sessions and one warning: %+v", response)
		}
	case err := <-errCh:
		t.Fatal(err)
	case <-time.After(3 * time.Second):
		t.Fatal("revoked Session list did not finish")
	}
}

func boolPtr(value bool) *bool { return &value }
