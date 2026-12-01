package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/deepseek/dsh-connect/server/internal/protocol"
)

var mobileFeedbackCategories = map[string]struct{}{
	"task-result":                 {},
	"instruction-following":       {},
	"product-interaction":         {},
	"service-stability":           {},
	"resource-cost":               {},
	"security-privacy-permission": {},
	"other":                       {},
}

func (s *Server) handleMobileFeedbackList(w http.ResponseWriter, r *http.Request) {
	sessionID := r.PathValue("sessionId")
	query := r.URL.Query()
	deviceID, workspaceID := query.Get("deviceId"), query.Get("workspaceId")
	if !validID(sessionID) || !validID(deviceID) || !validID(workspaceID) {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "sessionId, deviceId and workspaceId are required", false))
		return
	}
	if _, commandError := s.authorizeMobileSession(r, deviceID, workspaceID, sessionID, "prompt"); commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	requestID, err := randomToken("req_")
	if err != nil {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "could not generate requestId", true))
		return
	}
	result, commandError := s.router.Execute(r.Context(), protocol.MethodSessionFeedbackList, deviceID, requestID, protocol.SessionFeedbackListParams{
		SessionID: sessionID, WorkspaceID: workspaceID,
	}, s.config.CommandTimeout)
	commandError = normalizeMobileFeedbackError(commandError)
	if commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	var response protocol.MobileMessageFeedbackListResponse
	if commandError = decodeMobileFeedbackResult(result, &response); commandError != nil || response.Items == nil {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "desktop returned an invalid message feedback list", false))
		return
	}
	for _, item := range response.Items {
		if !validMobileMessageFeedback(item, "") {
			writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "desktop returned an invalid message feedback item", false))
			return
		}
	}
	writeJSON(w, http.StatusOK, response)
}

func (s *Server) handleMobileFeedbackPut(w http.ResponseWriter, r *http.Request) {
	sessionID, messageID := r.PathValue("sessionId"), r.PathValue("messageId")
	var request protocol.MobileMessageFeedbackPutRequest
	if commandError := decodeJSON(w, r, s.config.MaxPayloadBytes, &request); commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	deviceID, workspaceID := r.URL.Query().Get("deviceId"), r.URL.Query().Get("workspaceId")
	params, commandError := mobileFeedbackPutParams(sessionID, workspaceID, messageID, request)
	if commandError != nil || !validID(deviceID) {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "valid requestId, sessionId, messageId, deviceId, workspaceId, rating and ifVersion are required", false))
		return
	}
	actor, commandError := s.authorizeMobileSession(r, deviceID, workspaceID, sessionID, "prompt")
	if commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	result, commandError := s.router.Execute(r.Context(), protocol.MethodSessionFeedbackPut, deviceID, request.RequestID, params, s.config.CommandTimeout)
	commandError = normalizeMobileFeedbackError(commandError)
	var item protocol.MobileMessageFeedback
	if commandError == nil {
		commandError = decodeMobileFeedbackResult(result, &item)
		if commandError == nil && (!validMobileMessageFeedback(item, messageID) || item.Rating != request.Rating ||
			!mobileFeedbackOptionalMatches(item.Note, params.Note) || !mobileFeedbackOptionalMatches(item.Category, params.Category)) {
			commandError = errorPtr(protocol.NewError(protocol.CodeInternalError, "desktop returned an inconsistent message feedback item", false))
		}
	}
	s.auditMobileSession(actor, r, "mobile.session.feedback.put", deviceID, sessionID, request.RequestID, commandError)
	if commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	writeJSON(w, http.StatusOK, item)
}

func (s *Server) handleMobileFeedbackDelete(w http.ResponseWriter, r *http.Request) {
	sessionID, messageID := r.PathValue("sessionId"), r.PathValue("messageId")
	var request protocol.MobileMessageFeedbackDeleteRequest
	if commandError := decodeJSON(w, r, s.config.MaxPayloadBytes, &request); commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	deviceID, workspaceID := r.URL.Query().Get("deviceId"), r.URL.Query().Get("workspaceId")
	if !validID(request.RequestID) || !validID(sessionID) || !validID(messageID) || !validID(deviceID) || !validID(workspaceID) {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "requestId, sessionId, messageId, deviceId and workspaceId are required", false))
		return
	}
	ifVersion, commandError := mobileFeedbackVersion(request.IfVersion, false)
	if commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	actor, commandError := s.authorizeMobileSession(r, deviceID, workspaceID, sessionID, "prompt")
	if commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	params := protocol.SessionFeedbackDeleteParams{
		SessionID: sessionID, WorkspaceID: workspaceID, MessageID: messageID, IfVersion: *ifVersion,
	}
	result, commandError := s.router.Execute(r.Context(), protocol.MethodSessionFeedbackDelete, deviceID, request.RequestID, params, s.config.CommandTimeout)
	commandError = normalizeMobileFeedbackError(commandError)
	var response protocol.MobileMessageFeedbackDeleteResponse
	if commandError == nil {
		commandError = decodeMobileFeedbackResult(result, &response)
		if commandError == nil && !response.Absent {
			commandError = errorPtr(protocol.NewError(protocol.CodeInternalError, "desktop did not confirm message feedback deletion", false))
		}
	}
	s.auditMobileSession(actor, r, "mobile.session.feedback.delete", deviceID, sessionID, request.RequestID, commandError)
	if commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	writeJSON(w, http.StatusOK, response)
}

func mobileFeedbackPutParams(sessionID, workspaceID, messageID string, request protocol.MobileMessageFeedbackPutRequest) (protocol.SessionFeedbackPutParams, *protocol.Error) {
	if !validID(request.RequestID) || !validID(sessionID) || !validID(workspaceID) || !validID(messageID) ||
		(request.Rating != "positive" && request.Rating != "negative") {
		return protocol.SessionFeedbackPutParams{}, errorPtr(protocol.NewError(protocol.CodeInvalidRequest, "invalid message feedback target, requestId or rating", false))
	}
	category, commandError := mobileFeedbackOptionalString(request.Category, "category")
	if commandError != nil {
		return protocol.SessionFeedbackPutParams{}, commandError
	}
	if category != nil {
		if _, ok := mobileFeedbackCategories[*category]; !ok {
			return protocol.SessionFeedbackPutParams{}, errorPtr(protocol.NewError(protocol.CodeInvalidRequest, "unsupported message feedback category", false))
		}
	}
	note, commandError := mobileFeedbackOptionalString(request.Note, "note")
	if commandError != nil {
		return protocol.SessionFeedbackPutParams{}, commandError
	}
	if note != nil && strings.TrimSpace(*note) == "" {
		return protocol.SessionFeedbackPutParams{}, errorPtr(protocol.NewError(protocol.CodeInvalidRequest, "feedback note must not be blank", false))
	}
	ifVersion, commandError := mobileFeedbackVersion(request.IfVersion, true)
	if commandError != nil {
		return protocol.SessionFeedbackPutParams{}, commandError
	}
	return protocol.SessionFeedbackPutParams{
		SessionID: sessionID, WorkspaceID: workspaceID, MessageID: messageID, Rating: request.Rating,
		Category: category, Note: note, IfVersion: ifVersion,
	}, nil
}

func mobileFeedbackOptionalString(raw json.RawMessage, field string) (*string, *protocol.Error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var value string
	if bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return nil, errorPtr(protocol.NewError(protocol.CodeInvalidRequest, field+" must be a string", false))
	}
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil, errorPtr(protocol.NewError(protocol.CodeInvalidRequest, field+" must be a string", false))
	}
	return &value, nil
}

func mobileFeedbackVersion(raw json.RawMessage, nullable bool) (*string, *protocol.Error) {
	if len(raw) == 0 {
		return nil, errorPtr(protocol.NewError(protocol.CodeInvalidRequest, "ifVersion is required", false))
	}
	if nullable && bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return nil, nil
	}
	var value string
	if err := json.Unmarshal(raw, &value); err != nil || value == "" || len(value) > 512 || strings.ContainsRune(value, 0) {
		suffix := ""
		if nullable {
			suffix = " or null"
		}
		return nil, errorPtr(protocol.NewError(protocol.CodeInvalidRequest, "ifVersion must be an opaque version string"+suffix, false))
	}
	return &value, nil
}

func validMobileMessageFeedback(item protocol.MobileMessageFeedback, expectedMessageID string) bool {
	if !validID(item.MessageID) || (expectedMessageID != "" && item.MessageID != expectedMessageID) ||
		(item.Rating != "positive" && item.Rating != "negative") || item.Version == "" || len(item.Version) > 512 ||
		item.CreatedAt < 0 || item.UpdatedAt < item.CreatedAt || (item.Note != "" && strings.TrimSpace(item.Note) == "") {
		return false
	}
	if item.Category != "" {
		if _, ok := mobileFeedbackCategories[item.Category]; !ok {
			return false
		}
	}
	return true
}

func mobileFeedbackOptionalMatches(actual string, expected *string) bool {
	return (expected == nil && actual == "") || (expected != nil && actual == *expected)
}

func decodeMobileFeedbackResult(raw json.RawMessage, destination any) *protocol.Error {
	if commandError := decodeRawJSON(raw, destination); commandError != nil {
		return errorPtr(protocol.NewError(protocol.CodeInternalError, "desktop returned an invalid message feedback response", false))
	}
	return nil
}

func normalizeMobileFeedbackError(commandError *protocol.Error) *protocol.Error {
	if commandError == nil {
		return nil
	}
	switch commandError.Code {
	case "method_not_found":
		return errorPtr(protocol.NewError(protocol.CodeMethodNotSupported, "Connector does not support message feedback", false))
	case "method_not_supported":
		return commandError
	case "permission_denied", "workspace_forbidden", "workspace_mismatch":
		return errorPtr(protocol.NewError(protocol.CodeForbidden, "message feedback access is not authorized for this Session", false))
	case "version-conflict":
		return errorPtr(protocol.NewError(protocol.CodeConflict, "message feedback version conflict", false))
	case "session-not-found", "target-not-found":
		return errorPtr(protocol.NewError(protocol.CodeNotFound, "message feedback Session or target was not found", false))
	case "note-blank":
		return errorPtr(protocol.NewError(protocol.CodeInvalidRequest, "feedback note must not be blank", false))
	case "note-too-large":
		return errorPtr(protocol.NewError(protocol.CodePayloadTooLarge, "feedback note exceeds the Host size limit", false))
	default:
		return commandError
	}
}
