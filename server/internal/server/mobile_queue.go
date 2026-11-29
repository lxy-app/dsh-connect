package server

import (
	"encoding/json"
	"net/http"
	"strconv"

	"github.com/deepseek/dsh-connect/server/internal/protocol"
)

func (s *Server) handleMobileQueueList(w http.ResponseWriter, r *http.Request) {
	sessionID := r.PathValue("sessionId")
	query := r.URL.Query()
	deviceID, workspaceID := query.Get("deviceId"), query.Get("workspaceId")
	if !validID(sessionID) || !validID(deviceID) || !validID(workspaceID) {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "sessionId, deviceId and workspaceId are required", false))
		return
	}
	params := map[string]any{"sessionId": sessionID, "workspaceId": workspaceID}
	if query.Has("itemId") || query.Has("offset") || query.Has("revision") {
		offset, err := strconv.Atoi(query.Get("offset"))
		itemID := query.Get("itemId")
		if err != nil || offset < 0 || !validID(itemID) || !validID(query.Get("revision")) {
			writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "invalid queue cursor", false))
			return
		}
		params["itemId"], params["offset"], params["revision"] = itemID, offset, query.Get("revision")
	}
	if _, e := s.authorizeMobileSession(r, deviceID, workspaceID, sessionID, "read"); e != nil {
		writeAPIError(w, *e)
		return
	}
	requestID, err := randomToken("req_")
	if err != nil {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "could not generate requestId", true))
		return
	}
	result, e := s.router.Execute(r.Context(), protocol.MethodSessionQueueList, deviceID, requestID, params, s.config.CommandTimeout)
	if e != nil {
		writeAPIError(w, *e)
		return
	}
	var page protocol.MobileQueuePage
	if json.Unmarshal(result, &page) != nil || page.Items == nil || (page.Next != nil && (!validID(page.Next.ItemID) || !validID(page.Next.Revision) || page.Next.Offset < 0 || len(page.Items) == 0)) {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "invalid desktop queue page", false))
		return
	}
	for _, item := range page.Items {
		if !validID(item.ID) || (item.RequestID != "" && !validID(item.RequestID)) {
			writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "invalid desktop queue item", false))
			return
		}
	}
	writeJSON(w, http.StatusOK, page)
}

func (s *Server) handleMobileQueueUpdate(w http.ResponseWriter, r *http.Request) {
	sessionID := r.PathValue("sessionId")
	var request protocol.MobileQueueUpdateRequest
	if e := decodeJSON(w, r, s.config.MaxPayloadBytes, &request); e != nil {
		writeAPIError(w, *e)
		return
	}
	if !validID(sessionID) || !validID(request.RequestID) || !validID(request.DeviceID) || !validID(request.WorkspaceID) || !validID(request.ItemID) || (request.Action != "remove" && request.Action != "steer") {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "invalid session, workspace, device, request, item or queue action", false))
		return
	}
	actor, e := s.authorizeMobileSession(r, request.DeviceID, request.WorkspaceID, sessionID, "prompt")
	if e != nil {
		writeAPIError(w, *e)
		return
	}
	params := map[string]string{"sessionId": sessionID, "workspaceId": request.WorkspaceID, "itemId": request.ItemID, "action": request.Action}
	result, e := s.router.Execute(r.Context(), protocol.MethodSessionQueueUpdate, request.DeviceID, request.RequestID, params, s.config.CommandTimeout)
	var ack struct {
		Accepted bool `json:"accepted"`
	}
	if e == nil && (json.Unmarshal(result, &ack) != nil || !ack.Accepted) {
		e = errorPtr(protocol.NewError(protocol.CodeInternalError, "desktop did not confirm queue action", false))
	}
	s.auditMobileSession(actor, r, "mobile.session.queue."+request.Action, request.DeviceID, sessionID, request.RequestID, e)
	if e != nil {
		writeAPIError(w, *e)
		return
	}
	writeJSON(w, http.StatusOK, ack)
}
