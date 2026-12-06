package server

import (
	"context"
	"encoding/json"
	"time"

	"github.com/deepseek/dsh-connect/server/internal/protocol"
)

const (
	listFrameBudget   = 56 << 10
	listPagesMax      = 128
	listRowsMax       = 20_000
	listBytesMax      = 8 << 20
	listRequestBudget = 21 * time.Second // mobile App's list GET expires at 25 seconds
)

// collectConnectorSessions handles old one-frame Connectors and new paged
// snapshots. A later-page error discards every earlier page, never a partial list.
func (s *Server) collectConnectorSessions(
	parent context.Context, deviceID, firstRequestID string, base map[string]any,
	authorize func(context.Context) *protocol.Error,
) (connectorSessionList, *protocol.Error) {
	frameBytes := listFrameBudget
	if configured := int(s.config.MaxPayloadBytes) - 256; configured < frameBytes {
		frameBytes = configured
	}
	if frameBytes < 1024 {
		return connectorSessionList{}, errorPtr(protocol.NewError(protocol.CodePayloadTooLarge, "Server frame limit is too small for Session list pages", false))
	}
	ctx, cancel := context.WithTimeout(parent, listRequestBudget)
	defer cancel()
	all := make([]connectorSessionSummary, 0)
	seenCursors := make(map[string]struct{})
	seenSessions := make(map[string]struct{})
	requestID, cursor := firstRequestID, ""
	totalBytes := 0
	for page := 0; page < listPagesMax; page++ {
		if err := ctx.Err(); err != nil {
			return connectorSessionList{}, errorPtr(protocol.NewError(protocol.CodeCommandTimeout, "Session list request timed out", true))
		}
		if commandError := authorize(ctx); commandError != nil {
			return connectorSessionList{}, commandError
		}
		params := make(map[string]any, len(base)+2)
		for key, value := range base {
			params[key] = value
		}
		params["pageBytes"] = frameBytes
		if cursor != "" {
			params["pageCursor"] = cursor
		}
		raw, commandError := s.router.Execute(ctx, protocol.MethodSessionList, deviceID, requestID, params, s.config.CommandTimeout)
		if commandError != nil {
			return connectorSessionList{}, commandError
		}
		totalBytes += len(raw)
		if totalBytes > listBytesMax {
			return connectorSessionList{}, errorPtr(protocol.NewError(protocol.CodePayloadTooLarge, "Session list exceeds aggregation byte limit", false))
		}
		var listed connectorSessionList
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(raw, &fields); err != nil || len(fields["sessions"]) == 0 || string(fields["sessions"]) == "null" {
			return connectorSessionList{}, errorPtr(protocol.NewError(protocol.CodeInternalError, "desktop returned an invalid Session list page", false))
		}
		if err := json.Unmarshal(raw, &listed); err != nil {
			return connectorSessionList{}, errorPtr(protocol.NewError(protocol.CodeInternalError, "desktop returned an invalid Session list page", false))
		}
		if len(all)+len(listed.Sessions) > listRowsMax {
			return connectorSessionList{}, errorPtr(protocol.NewError(protocol.CodePayloadTooLarge, "Session list exceeds aggregation row limit", false))
		}
		for _, item := range listed.Sessions {
			sessionID := item.SessionID
			if sessionID == "" {
				sessionID = item.ID
			}
			if sessionID == "" || item.WorkspaceID == "" {
				continue // existing Server filtering still rejects malformed rows
			}
			key := item.WorkspaceID + "\x00" + sessionID
			if _, duplicate := seenSessions[key]; duplicate {
				return connectorSessionList{}, errorPtr(protocol.NewError(protocol.CodeInternalError, "desktop repeated a Session list entry", false))
			}
			seenSessions[key] = struct{}{}
		}
		all = append(all, listed.Sessions...)
		if listed.NextCursor == "" {
			if len(fields["nextCursor"]) > 0 {
				return connectorSessionList{}, errorPtr(protocol.NewError(protocol.CodeInternalError, "desktop returned an invalid Session list cursor", false))
			}
			if commandError := authorize(ctx); commandError != nil {
				return connectorSessionList{}, commandError
			}
			return connectorSessionList{Sessions: all}, nil
		}
		if len(listed.Sessions) == 0 || len(listed.NextCursor) != 32 || !validListCursor(listed.NextCursor) {
			return connectorSessionList{}, errorPtr(protocol.NewError(protocol.CodeInternalError, "desktop returned an invalid Session list cursor", false))
		}
		if _, repeated := seenCursors[listed.NextCursor]; repeated {
			return connectorSessionList{}, errorPtr(protocol.NewError(protocol.CodeInternalError, "desktop repeated a Session list cursor", false))
		}
		seenCursors[listed.NextCursor] = struct{}{}
		cursor = listed.NextCursor
		nextRequestID, tokenErr := randomToken("req_")
		if tokenErr != nil {
			return connectorSessionList{}, errorPtr(protocol.NewError(protocol.CodeInternalError, "could not generate Session list request ID", true))
		}
		requestID = nextRequestID
	}
	return connectorSessionList{}, errorPtr(protocol.NewError(protocol.CodePayloadTooLarge, "Session list exceeds page limit", false))
}

func validListCursor(cursor string) bool {
	for _, char := range cursor {
		if (char < 'a' || char > 'z') && (char < 'A' || char > 'Z') && (char < '0' || char > '9') && char != '-' && char != '_' {
			return false
		}
	}
	return true
}
