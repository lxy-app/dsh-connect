package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/deepseek/dsh-connect/server/internal/protocol"
)

func TestMobileQueueValidatesTargetBeforeDispatch(t *testing.T) {
	s := &Server{config: Config{MaxPayloadBytes: 4096}}
	for _, tc := range []struct {
		name, query, body string
		status            int
		code              string
	}{
		{"list requires mobile actor", "?deviceId=d&workspaceId=w", "", 401, protocol.CodeUnauthorized},
		{"cursor requires revision", "?deviceId=d&workspaceId=w&itemId=i&offset=0", "", 400, protocol.CodeInvalidRequest},
		{"invalid offset", "?deviceId=d&workspaceId=w&itemId=i&offset=-1&revision=r", "", 400, protocol.CodeInvalidRequest},
		{"update requires mobile actor", "", `{"deviceId":"d","workspaceId":"w","requestId":"r","itemId":"i","action":"steer"}`, 401, protocol.CodeUnauthorized},
		{"invalid action", "", `{"deviceId":"d","workspaceId":"w","requestId":"r","itemId":"i","action":"cancel"}`, 400, protocol.CodeInvalidRequest},
		{"rejects prompt body", "", `{"deviceId":"d","workspaceId":"w","requestId":"r","itemId":"i","action":"steer","text":"duplicate"}`, 400, protocol.CodeInvalidRequest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			if tc.body != "" {
				r := httptest.NewRequest(http.MethodPost, "/queue", strings.NewReader(tc.body))
				r.SetPathValue("sessionId", "s")
				s.handleMobileQueueUpdate(w, r)
			} else {
				r := httptest.NewRequest(http.MethodGet, "/queue"+tc.query, nil)
				r.SetPathValue("sessionId", "s")
				s.handleMobileQueueList(w, r)
			}
			assertErrorResponse(t, w.Code, w.Body.Bytes(), tc.status, tc.code)
		})
	}
}
