package server

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"math"
	"net/http"
	"time"

	"github.com/deepseek/dsh-connect/server/internal/protocol"
)

const mobileSpeechMaxChunkBytes = 16 * 1024
const mobileSpeechMaxFrameBytes = 24 * 1024

func (s *Server) handleMobileSpeechCatalog(w http.ResponseWriter, r *http.Request) {
	deviceID := r.PathValue("deviceId")
	workspaceID := r.URL.Query().Get("workspaceId")
	if !validID(deviceID) || !validID(workspaceID) {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "deviceId and workspaceId are required", false))
		return
	}
	result, commandError := s.executeMobileSpeech(r, protocol.MethodSpeechCatalog, deviceID, workspaceID, "", "", map[string]any{"workspaceId": workspaceID}, 0, false)
	if commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	var catalog protocol.MobileSpeechCatalogResponse
	if err := json.Unmarshal(result, &catalog); err != nil || !validSpeechCatalog(catalog) {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "desktop returned an invalid speech catalog", false))
		return
	}
	writeJSON(w, http.StatusOK, catalog)
}

func (s *Server) handleMobileSpeechASRStart(w http.ResponseWriter, r *http.Request) {
	var request protocol.MobileSpeechASRStartRequest
	if commandError := decodeJSON(w, r, s.config.MaxPayloadBytes, &request); commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	if !validID(request.DeviceID) || !validID(request.WorkspaceID) || !validID(request.RequestID) || (request.Language != "" && !validText(request.Language, 32)) {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "deviceId, workspaceId, requestId and language are invalid", false))
		return
	}
	params := map[string]any{"workspaceId": request.WorkspaceID}
	if request.Language != "" {
		params["language"] = request.Language
	}
	result, commandError := s.executeMobileSpeech(r, protocol.MethodSpeechASRStart, request.DeviceID, request.WorkspaceID, "", request.RequestID, params, 0, true)
	if commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	var started protocol.MobileSpeechASRStartResponse
	if err := json.Unmarshal(result, &started); err != nil || !validID(started.UploadID) || started.MaxChunkBytes < 1 || started.MaxChunkBytes > mobileSpeechMaxChunkBytes || started.MaxPCMBytes < 1 || started.MaxDurationSeconds <= 0 || started.MaxDurationSeconds > 3600 {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "desktop returned invalid speech upload limits", false))
		return
	}
	actor, _ := mobileFromContext(r.Context())
	s.registerSpeechOperation(actor, "asr", started.UploadID, request.DeviceID, request.WorkspaceID)
	writeJSON(w, http.StatusOK, started)
}

func (s *Server) handleMobileSpeechASRChunk(w http.ResponseWriter, r *http.Request) {
	var request protocol.MobileSpeechASRChunkRequest
	if commandError := decodeJSON(w, r, s.config.MaxPayloadBytes, &request); commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	if !validID(request.DeviceID) || !validID(request.WorkspaceID) || !validID(request.UploadID) || request.Seq < 0 || request.Seq > 10000 || !validSpeechAudio(request.AudioBase64, mobileSpeechMaxChunkBytes) {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "speech chunk identity, sequence or audio is invalid", false))
		return
	}
	result, commandError := s.executeMobileSpeech(r, protocol.MethodSpeechASRChunk, request.DeviceID, request.WorkspaceID, "", "", map[string]any{
		"workspaceId": request.WorkspaceID, "uploadId": request.UploadID, "seq": request.Seq, "audioBase64": request.AudioBase64,
	}, 0, false)
	if commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	var accepted protocol.MobileSpeechASRChunkResponse
	if err := json.Unmarshal(result, &accepted); err != nil || !accepted.Accepted || accepted.NextSeq < request.Seq+1 || accepted.BufferedBytes < 0 {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "desktop returned an invalid speech chunk acknowledgement", false))
		return
	}
	writeJSON(w, http.StatusOK, accepted)
}

func (s *Server) handleMobileSpeechASRFinish(w http.ResponseWriter, r *http.Request) {
	var request protocol.MobileSpeechASRFinishRequest
	if commandError := decodeJSON(w, r, s.config.MaxPayloadBytes, &request); commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	if !validID(request.DeviceID) || !validID(request.WorkspaceID) || !validID(request.UploadID) || !validID(request.RequestID) {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "deviceId, workspaceId, uploadId and requestId are required", false))
		return
	}
	result, commandError := s.executeMobileSpeech(r, protocol.MethodSpeechASRFinish, request.DeviceID, request.WorkspaceID, "", request.RequestID, map[string]any{
		"workspaceId": request.WorkspaceID, "uploadId": request.UploadID,
	}, maxCommandTimeout, true)
	if commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	var transcript protocol.MobileSpeechASRTranscript
	if err := json.Unmarshal(result, &transcript); err != nil || transcript.UploadID != request.UploadID || len(transcript.Text) > 64*1024 || transcript.AudioSeconds < 0 || transcript.InferenceSeconds < 0 || math.IsNaN(transcript.AudioSeconds) || math.IsNaN(transcript.InferenceSeconds) || math.IsInf(transcript.AudioSeconds, 0) || math.IsInf(transcript.InferenceSeconds, 0) {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "desktop returned an invalid speech transcript", false))
		return
	}
	writeJSON(w, http.StatusOK, transcript)
}

func (s *Server) handleMobileSpeechASRCancel(w http.ResponseWriter, r *http.Request) {
	var request protocol.MobileSpeechASRCancelRequest
	if commandError := decodeJSON(w, r, s.config.MaxPayloadBytes, &request); commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	if !validID(request.DeviceID) || !validID(request.WorkspaceID) || !validID(request.UploadID) {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "deviceId, workspaceId and uploadId are required", false))
		return
	}
	result, commandError := s.executeMobileSpeechCleanup(r, protocol.MethodSpeechASRCancel, request.DeviceID, map[string]any{
		"workspaceId": request.WorkspaceID, "uploadId": request.UploadID,
	})
	if commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	writeRawJSON(w, http.StatusOK, result)
}

func (s *Server) handleMobileSpeechTTSStart(w http.ResponseWriter, r *http.Request) {
	var request protocol.MobileSpeechTTSStartRequest
	if commandError := decodeJSON(w, r, s.config.MaxPayloadBytes, &request); commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	if !validID(request.DeviceID) || !validID(request.WorkspaceID) || !validID(request.SessionID) || !validID(request.MessageID) || !validID(request.RequestID) {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "speech target and requestId are required", false))
		return
	}
	result, commandError := s.executeMobileSpeech(r, protocol.MethodSpeechTTSStart, request.DeviceID, request.WorkspaceID, request.SessionID, request.RequestID, map[string]any{
		"workspaceId": request.WorkspaceID, "sessionId": request.SessionID, "messageId": request.MessageID,
	}, maxCommandTimeout, true)
	if commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	var started protocol.MobileSpeechTTSStartResponse
	if err := json.Unmarshal(result, &started); err != nil || !validID(started.PlaybackID) || started.SampleRate < 8000 || started.SampleRate > 192000 || started.SegmentCount < 1 || started.SegmentCount > 10000 || started.DispatchBelowMS < 0 || !validText(started.Voice, 128) {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "desktop returned an invalid speech playback", false))
		return
	}
	actor, _ := mobileFromContext(r.Context())
	s.registerSpeechOperation(actor, "tts", started.PlaybackID, request.DeviceID, request.WorkspaceID)
	writeJSON(w, http.StatusOK, started)
}

func (s *Server) handleMobileSpeechTTSNext(w http.ResponseWriter, r *http.Request) {
	var request protocol.MobileSpeechTTSNextRequest
	if commandError := decodeJSON(w, r, s.config.MaxPayloadBytes, &request); commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	if !validID(request.DeviceID) || !validID(request.WorkspaceID) || !validID(request.PlaybackID) || !validID(request.RequestID) || request.MaxFrames < 0 || request.MaxFrames > 2 {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "speech playback identity or frame limit is invalid", false))
		return
	}
	params := map[string]any{"workspaceId": request.WorkspaceID, "playbackId": request.PlaybackID}
	if request.MaxFrames != 0 {
		params["maxFrames"] = request.MaxFrames
	}
	result, commandError := s.executeMobileSpeech(r, protocol.MethodSpeechTTSNext, request.DeviceID, request.WorkspaceID, "", request.RequestID, params, maxCommandTimeout, false)
	if commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	var next protocol.MobileSpeechTTSNextResponse
	if err := json.Unmarshal(result, &next); err != nil || len(next.Frames) > 2 || next.SegmentIndex < 0 {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "desktop returned invalid speech frames", false))
		return
	}
	for _, frame := range next.Frames {
		if !validSpeechAudio(frame, mobileSpeechMaxFrameBytes) {
			writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "desktop returned an invalid speech frame", false))
			return
		}
	}
	writeJSON(w, http.StatusOK, next)
}

func (s *Server) handleMobileSpeechTTSStop(w http.ResponseWriter, r *http.Request) {
	var request protocol.MobileSpeechTTSStopRequest
	if commandError := decodeJSON(w, r, s.config.MaxPayloadBytes, &request); commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	if !validID(request.DeviceID) || !validID(request.WorkspaceID) || !validID(request.PlaybackID) {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "deviceId, workspaceId and playbackId are required", false))
		return
	}
	result, commandError := s.executeMobileSpeechCleanup(r, protocol.MethodSpeechTTSStop, request.DeviceID, map[string]any{
		"workspaceId": request.WorkspaceID, "playbackId": request.PlaybackID,
	})
	if commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	writeRawJSON(w, http.StatusOK, result)
}

func (s *Server) executeMobileSpeechCleanup(r *http.Request, method, deviceID string, params map[string]any) (json.RawMessage, *protocol.Error) {
	actor, ok := mobileFromContext(r.Context())
	if !ok {
		return nil, errorPtr(protocol.NewError(protocol.CodeUnauthorized, "mobile authentication required", false))
	}
	params["deviceId"] = deviceID
	_, owned := s.speechCleanupTarget(actor, method, params)
	if !owned {
		if method == protocol.MethodSpeechASRCancel {
			return json.RawMessage(`{"cancelled":true,"absent":true}`), nil
		}
		return json.RawMessage(`{"stopped":true,"absent":true}`), nil
	}
	params["ownerId"] = speechOwnerKey(actor.User.ID, actor.Device.Device.MobileDeviceID)
	delete(params, "deviceId")
	requestID, commandError := randomProtocolRequestID()
	if commandError != nil {
		return nil, commandError
	}
	result, commandError := s.router.ExecuteSpeechCleanup(r.Context(), method, deviceID, requestID, params)
	if commandError != nil && (commandError.Code == protocol.CodeDeviceOffline || commandError.Code == protocol.CodeCommandTimeout) {
		// The registered owner has been checked and the registry entry removed.
		// Connector disconnect/reconfiguration independently closes Host work.
		if method == protocol.MethodSpeechASRCancel {
			return json.RawMessage(`{"cancelled":true,"absent":true}`), nil
		}
		return json.RawMessage(`{"stopped":true,"absent":true}`), nil
	}
	return result, commandError
}

func (s *Server) executeMobileSpeech(r *http.Request, method, deviceID, workspaceID, sessionID, requestID string, params map[string]any, timeout time.Duration, audit bool) (json.RawMessage, *protocol.Error) {
	actor, commandError := s.authorizeMobileSession(r, deviceID, workspaceID, sessionID, "speech")
	if commandError != nil {
		return nil, commandError
	}
	params["ownerId"] = speechOwnerKey(actor.User.ID, actor.Device.Device.MobileDeviceID)
	switch method {
	case protocol.MethodSpeechASRChunk, protocol.MethodSpeechASRFinish:
		uploadID, _ := params["uploadId"].(string)
		if !s.speechOperationOwned(actor, "asr", uploadID, deviceID, workspaceID) {
			return nil, errorPtr(protocol.NewError(protocol.CodeForbidden, "speech upload is not owned by this mobile login", false))
		}
	case protocol.MethodSpeechTTSNext:
		playbackID, _ := params["playbackId"].(string)
		if !s.speechOperationOwned(actor, "tts", playbackID, deviceID, workspaceID) {
			return nil, errorPtr(protocol.NewError(protocol.CodeForbidden, "speech playback is not owned by this mobile login", false))
		}
	}
	if requestID == "" {
		requestID, commandError = randomProtocolRequestID()
		if commandError != nil {
			return nil, commandError
		}
	}
	result, commandError := s.router.Execute(r.Context(), method, deviceID, requestID, params, timeout)
	if audit {
		s.auditMobileSession(actor, r, "mobile."+method, deviceID, sessionID, requestID, commandError)
	}
	return result, commandError
}

func randomProtocolRequestID() (string, *protocol.Error) {
	value, err := randomToken("req_")
	if err != nil {
		return "", errorPtr(protocol.NewError(protocol.CodeInternalError, "could not allocate speech request identity", true))
	}
	return value, nil
}

func validSpeechCatalog(catalog protocol.MobileSpeechCatalogResponse) bool {
	return validSpeechState(catalog.ASR.State) && validSpeechState(catalog.TTS.State) && catalog.ASR.MaxPCMBytes >= 0 && catalog.ASR.MaxDurationSeconds >= 0 && catalog.TTS.SampleRate >= 0 && catalog.TTS.SampleRate <= 192000
}

func validSpeechState(state string) bool {
	return state == "ready" || state == "preparing" || state == "sign-in-required" || state == "unavailable"
}

func validSpeechAudio(encoded string, maxBytes int) bool {
	if encoded == "" || len(encoded) > (maxBytes/3+2)*4 {
		return false
	}
	decoded, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || len(decoded) == 0 || len(decoded) > maxBytes || len(decoded)%2 != 0 {
		return false
	}
	return base64.StdEncoding.EncodeToString(decoded) == encoded
}

func speechOwnerKey(userID, mobileDeviceID string) string {
	sum := sha256.Sum256([]byte(userID + "\x00" + mobileDeviceID))
	return hex.EncodeToString(sum[:])
}
