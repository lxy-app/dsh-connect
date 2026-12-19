package server

import (
	"context"
	"time"

	"github.com/deepseek/dsh-connect/server/internal/protocol"
)

type speechOperation struct {
	ID             string
	Kind           string
	UserID         string
	MobileDeviceID string
	DeviceID       string
	WorkspaceID    string
	UpdatedAt      time.Time
}

func speechOperationKey(kind, id string) string { return kind + "\x00" + id }

// registerSpeechOperation binds every paid Host operation to the authenticated
// phone login, not merely to an unguessable Connector identifier.
func (s *Server) registerSpeechOperation(actor mobileActor, kind, id, deviceID, workspaceID string) {
	s.speechMu.Lock()
	defer s.speechMu.Unlock()
	s.pruneSpeechOperationsLocked()
	s.speechOperations[speechOperationKey(kind, id)] = speechOperation{
		ID: id, Kind: kind, UserID: actor.User.ID, MobileDeviceID: actor.Device.Device.MobileDeviceID,
		DeviceID: deviceID, WorkspaceID: workspaceID, UpdatedAt: nowUTC(),
	}
}

func (s *Server) speechOperationOwned(actor mobileActor, kind, id, deviceID, workspaceID string) bool {
	s.speechMu.Lock()
	defer s.speechMu.Unlock()
	op, ok := s.speechOperations[speechOperationKey(kind, id)]
	if ok {
		op.UpdatedAt = nowUTC()
		s.speechOperations[speechOperationKey(kind, id)] = op
	}
	return ok && op.UserID == actor.User.ID && op.MobileDeviceID == actor.Device.Device.MobileDeviceID && op.DeviceID == deviceID && op.WorkspaceID == workspaceID
}

func (s *Server) speechCleanupTarget(actor mobileActor, method string, params map[string]any) (speechOperation, bool) {
	kind, field := "asr", "uploadId"
	if method == protocol.MethodSpeechTTSStop {
		kind, field = "tts", "playbackId"
	}
	id, _ := params[field].(string)
	deviceID, _ := params["deviceId"].(string)
	workspaceID, _ := params["workspaceId"].(string)
	s.speechMu.Lock()
	defer s.speechMu.Unlock()
	op, ok := s.speechOperations[speechOperationKey(kind, id)]
	if !ok || op.UserID != actor.User.ID || op.MobileDeviceID != actor.Device.Device.MobileDeviceID || op.DeviceID != deviceID || op.WorkspaceID != workspaceID {
		return speechOperation{}, false
	}
	delete(s.speechOperations, speechOperationKey(kind, id))
	return op, true
}

// cancelSpeechOperations is detached from the revoked request/token: cleanup is
// still required after the credential that started paid work stops authorizing
// new operations. Only the registered cancellation method is dispatched.
func (s *Server) cancelSpeechOperations(match func(speechOperation) bool) {
	s.speechMu.Lock()
	var operations []speechOperation
	s.pruneSpeechOperationsLocked()
	for key, op := range s.speechOperations {
		if match(op) {
			operations = append(operations, op)
			delete(s.speechOperations, key)
		}
	}
	s.speechMu.Unlock()
	for _, op := range operations {
		op := op
		go func() {
			requestID, err := randomToken("req_speech_cleanup_")
			if err != nil {
				return
			}
			method := protocol.MethodSpeechASRCancel
			params := map[string]any{
				"workspaceId": op.WorkspaceID, "uploadId": op.ID,
				"ownerId": speechOwnerKey(op.UserID, op.MobileDeviceID),
			}
			if op.Kind == "tts" {
				method = protocol.MethodSpeechTTSStop
				delete(params, "uploadId")
				params["playbackId"] = op.ID
			}
			_, _ = s.router.ExecuteSpeechCleanup(context.Background(), method, op.DeviceID, requestID, params)
		}()
	}
}

func (s *Server) pruneSpeechOperationsLocked() {
	cutoff := nowUTC().Add(-20 * time.Minute)
	for key, op := range s.speechOperations {
		if op.UpdatedAt.Before(cutoff) || len(s.speechOperations) > 1024 {
			delete(s.speechOperations, key)
		}
	}
}
