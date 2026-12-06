package server

import (
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/deepseek/dsh-connect/server/internal/protocol"
	"github.com/deepseek/dsh-connect/server/internal/store"
)

func (s *Server) handleMobileDeviceExperts(w http.ResponseWriter, r *http.Request) {
	deviceID := r.PathValue("deviceId")
	workspaceID := r.URL.Query().Get("workspaceId")
	if !validID(deviceID) || !validID(workspaceID) {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "valid deviceId and workspaceId are required", false))
		return
	}
	if _, commandError := s.authorizeMobileSession(r, deviceID, workspaceID, "", "read"); commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	// Keep the authenticated, read-scoped route for old clients, but never
	// forward the retired expert directory to a desktop Connector.
	writeAPIError(w, protocol.NewError(protocol.CodeMethodNotSupported, "legacy expert directory is retired", false))
}

func (s *Server) handleMobileSessionExpert(w http.ResponseWriter, r *http.Request) {
	sessionID := r.PathValue("sessionId")
	deviceID := r.URL.Query().Get("deviceId")
	workspaceID := r.URL.Query().Get("workspaceId")
	if !validID(sessionID) || !validID(deviceID) || !validID(workspaceID) {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "valid sessionId, deviceId and workspaceId are required", false))
		return
	}
	if _, commandError := s.authorizeMobileSession(r, deviceID, workspaceID, sessionID, "read"); commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	requestID, err := randomToken("req_")
	if err != nil {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "could not generate requestId", true))
		return
	}
	result, commandError := s.router.Execute(r.Context(), protocol.MethodSessionExpertGet, deviceID, requestID,
		protocol.SessionExpertGetParams{SessionID: sessionID, WorkspaceID: workspaceID}, s.config.CommandTimeout)
	if commandError != nil {
		writeAPIError(w, *normalizeExpertConnectorError(commandError))
		return
	}
	var response protocol.MobileSessionExpertResponse
	if commandError := decodeRawJSON(result, &response); commandError != nil {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "desktop returned an invalid Session expert projection", false))
		return
	}
	if response.SessionID != sessionID || response.WorkspaceID != workspaceID ||
		(response.Status != "ready" && response.Status != "unknown") ||
		(response.Current != nil && !validSessionExpertRef(*response.Current)) ||
		(response.Pending != nil && !validSessionExpertRef(*response.Pending)) ||
		!validExpertClearFlag(response.CurrentClear) || !validExpertClearFlag(response.PendingClear) ||
		(response.Current != nil && response.CurrentClear != nil) || (response.Pending != nil && response.PendingClear != nil) ||
		len(response.Error) > 512 {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "desktop returned an inconsistent Session expert projection", false))
		return
	}
	writeJSON(w, http.StatusOK, response)
}

func validExpertClearFlag(flag *bool) bool {
	return flag == nil || *flag
}

func validSessionExpertRef(ref protocol.SessionExpertRef) bool {
	return validExpertRef(protocol.ExpertRef{ExpertID: ref.ExpertID, Version: ref.Version, SHA256: ref.SHA256})
}

func (s *Server) handleMobileSessionExpertPrompt(w http.ResponseWriter, r *http.Request) {
	sessionID := r.PathValue("sessionId")
	var request protocol.MobileExpertPromptRequest
	if commandError := decodeJSON(w, r, expertRequestLimit(s.config.MaxPayloadBytes), &request); commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	selection, selectionError := parseMobileExpertSelection(request.ExpertSelection, request.ClearExpert)
	if selectionError != nil {
		writeAPIError(w, *selectionError)
		return
	}
	if !validID(request.RequestID) || !validID(request.DeviceID) || !validID(request.WorkspaceID) || !validID(sessionID) ||
		strings.TrimSpace(request.Text) == "" || len(request.Text) > 64*1024 || strings.ContainsRune(request.Text, 0) {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "requestId, deviceId, workspaceId, sessionId and non-empty text are required", false))
		return
	}
	actor, commandError := s.authorizeMobileSession(r, request.DeviceID, request.WorkspaceID, sessionID, "prompt")
	if commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	// clearExpert=false with a concrete selection is equivalent to omission and is
	// normalized away before idempotency hashing. Exit always forwards explicit true.
	var clearExpert *bool
	if selection == nil {
		clearExpert = request.ClearExpert
	}
	params := protocol.SessionExpertPromptParams{
		SessionID: sessionID, WorkspaceID: request.WorkspaceID, Mode: "queue",
		Content:        []protocol.ContentPart{{Type: "text", Text: request.Text}},
		ClientTimeZone: "UTC", ExpertSelection: selection, ClearExpert: clearExpert,
	}
	result, commandError := s.router.Execute(r.Context(), protocol.MethodSessionExpertPrompt, request.DeviceID, request.RequestID,
		params, time.Duration(request.TimeoutMS)*time.Millisecond)
	commandError = normalizeExpertConnectorError(commandError)
	var accepted protocol.SessionExpertPromptResult
	if commandError == nil {
		if decodeError := decodeRawJSON(result, &accepted); decodeError != nil ||
			accepted.SessionID != sessionID || accepted.RequestID != request.RequestID || accepted.Status != "accepted" {
			commandError = errorPtr(protocol.NewError(protocol.CodeInternalError, "desktop returned an invalid expert prompt result", false))
		}
	}
	s.auditMobileExpertPrompt(actor, r, request, selection, sessionID, commandError)
	if commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	writeJSON(w, http.StatusOK, accepted)
}

// normalizeExpertConnectorError preserves the dedicated failure-closed command
// boundary. An old Connector can never trigger session.prompt.
func normalizeExpertConnectorError(commandError *protocol.Error) *protocol.Error {
	if commandError == nil {
		return nil
	}
	switch commandError.Code {
	case "method_not_found":
		return errorPtr(protocol.NewError(protocol.CodeMethodNotSupported, "Connector does not support expert commands", false))
	case "permission_denied", "workspace_forbidden", "workspace_mismatch":
		return errorPtr(protocol.NewError(protocol.CodeForbidden, "expert Session access is not authorized", false))
	case "session-not-found":
		return errorPtr(protocol.NewError(protocol.CodeNotFound, "Session not found on the authorized desktop", false))
	default:
		return commandError
	}
}

func (s *Server) auditMobileExpertPrompt(actor mobileActor, r *http.Request, request protocol.MobileExpertPromptRequest, selection *protocol.ExpertRef, sessionID string, commandError *protocol.Error) {
	result := "success"
	errorCode := ""
	if commandError != nil {
		result = "error"
		errorCode = commandError.Code
	}
	auditDetails := expertAuditDetails{ClearExpert: selection == nil}
	if selection != nil {
		auditDetails.ExpertID = selection.ExpertID
		auditDetails.Version = selection.Version
		auditDetails.SHA256 = selection.SHA256
	}
	details, _ := json.Marshal(auditDetails)
	s.audit(store.AuditEntry{
		OccurredAt: nowUTC(), Actor: "user:" + actor.User.ID, Action: "mobile.session.expert.prompt",
		RequestID: request.RequestID, DeviceID: request.DeviceID, SessionID: sessionID,
		Result: result, ErrorCode: errorCode, SourceIP: sourceIP(r), Details: details,
	})
}
