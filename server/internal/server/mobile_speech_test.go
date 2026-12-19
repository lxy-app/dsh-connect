package server

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/deepseek/dsh-connect/server/internal/protocol"
)

type speechFixture struct {
	environment *adminEnvironment
	connector   pairedConnector
	phone       protocol.MobileSessionResponse
}

func newSpeechFixture(t *testing.T, scopes []string) speechFixture {
	t.Helper()
	environment := newAdminEnvironment(t)
	connector := pairConnectorWithScopes(t, environment.testEnvironment, scopes)
	phone := loginMobile(t, environment, testOwnerEmail, testOwnerPassword, "Speech iPhone")
	allowUserAccess(t, environment, phone.User.ID, connector.deviceID, []string{"ws-1"}, scopes)
	return speechFixture{environment: environment, connector: connector, phone: phone}
}

type answeredSpeechCommand struct {
	params json.RawMessage
	err    error
}

func answerSpeech(connectionCommandMethod string, fixture speechFixture, result any) <-chan answeredSpeechCommand {
	done := make(chan answeredSpeechCommand, 1)
	go func() {
		params, err := answerCommandWithParams(fixture.connector.connection, connectionCommandMethod, result)
		done <- answeredSpeechCommand{params: params, err: err}
	}()
	return done
}

func TestMobileSpeechRelayEnforcesScopeOwnershipAndBounds(t *testing.T) {
	fixture := newSpeechFixture(t, []string{"read", "speech"})
	base := fixture.environment.http.URL

	catalogDone := answerSpeech(protocol.MethodSpeechCatalog, fixture, map[string]any{
		"asr": map[string]any{"state": "ready", "maxPcmBytes": 4*1024*1024 - 44, "maxDurationSeconds": 120, "providerId": "deepseek-asr"},
		"tts": map[string]any{"state": "ready", "sampleRate": 24000, "voice": "stella", "voices": []string{"stella", "tide"}},
	})
	status, body := testRequest(t, http.MethodGet, base+"/v1/mobile/devices/"+fixture.connector.deviceID+"/speech/catalog?workspaceId=ws-1", fixture.phone.AccessToken, nil)
	if err := (<-catalogDone).err; err != nil {
		t.Fatal(err)
	}
	if status != http.StatusOK {
		t.Fatalf("catalog status=%d body=%s", status, body)
	}

	startDone := answerSpeech(protocol.MethodSpeechASRStart, fixture, map[string]any{
		"uploadId": "asr-1", "maxChunkBytes": 16384, "maxPcmBytes": 4*1024*1024 - 44, "maxDurationSeconds": 120,
	})
	status, body = testRequest(t, http.MethodPost, base+"/v1/mobile/speech/asr/start", fixture.phone.AccessToken, map[string]any{
		"deviceId": fixture.connector.deviceID, "workspaceId": "ws-1", "requestId": "asr-start-1", "language": "auto",
	})
	answered := <-startDone
	if answered.err != nil {
		t.Fatal(answered.err)
	}
	var startParams map[string]any
	if err := json.Unmarshal(answered.params, &startParams); err != nil || startParams["ownerId"] == "" || startParams["workspaceId"] != "ws-1" {
		t.Fatalf("ASR start params=%s err=%v", answered.params, err)
	}
	if status != http.StatusOK {
		t.Fatalf("ASR start status=%d body=%s", status, body)
	}

	chunkDone := answerSpeech(protocol.MethodSpeechASRChunk, fixture, map[string]any{"accepted": true, "nextSeq": 1, "bufferedBytes": 2})
	status, body = testRequest(t, http.MethodPost, base+"/v1/mobile/speech/asr/chunk", fixture.phone.AccessToken, map[string]any{
		"deviceId": fixture.connector.deviceID, "workspaceId": "ws-1", "uploadId": "asr-1", "seq": 0, "audioBase64": "AQA=",
	})
	if err := (<-chunkDone).err; err != nil {
		t.Fatal(err)
	}
	if status != http.StatusOK {
		t.Fatalf("ASR chunk status=%d body=%s", status, body)
	}

	// A second login for the same user still cannot consume the first phone's upload.
	secondPhone := loginMobile(t, fixture.environment, testOwnerEmail, testOwnerPassword, "Speech iPad")
	status, body = testRequest(t, http.MethodPost, base+"/v1/mobile/speech/asr/chunk", secondPhone.AccessToken, map[string]any{
		"deviceId": fixture.connector.deviceID, "workspaceId": "ws-1", "uploadId": "asr-1", "seq": 1, "audioBase64": "AgA=",
	})
	assertErrorResponse(t, status, body, http.StatusForbidden, protocol.CodeForbidden)

	finishDone := answerSpeech(protocol.MethodSpeechASRFinish, fixture, map[string]any{
		"uploadId": "asr-1", "text": "识别文本", "audioSeconds": 1, "inferenceSeconds": 0.2,
	})
	status, body = testRequest(t, http.MethodPost, base+"/v1/mobile/speech/asr/finish", fixture.phone.AccessToken, map[string]any{
		"deviceId": fixture.connector.deviceID, "workspaceId": "ws-1", "uploadId": "asr-1", "requestId": "asr-finish-1",
	})
	if err := (<-finishDone).err; err != nil {
		t.Fatal(err)
	}
	if status != http.StatusOK {
		t.Fatalf("ASR finish status=%d body=%s", status, body)
	}

	ttsDone := answerSpeech(protocol.MethodSpeechTTSStart, fixture, map[string]any{
		"playbackId": "tts-1", "sampleRate": 24000, "segmentCount": 1, "dispatchBelowMs": 15000, "voice": "stella",
	})
	status, body = testRequest(t, http.MethodPost, base+"/v1/mobile/speech/tts/start", fixture.phone.AccessToken, map[string]any{
		"deviceId": fixture.connector.deviceID, "workspaceId": "ws-1", "sessionId": "sess-1", "messageId": "assistant-1", "requestId": "tts-start-1",
	})
	if err := (<-ttsDone).err; err != nil {
		t.Fatal(err)
	}
	if status != http.StatusOK {
		t.Fatalf("TTS start status=%d body=%s", status, body)
	}

	pcm := base64.StdEncoding.EncodeToString(make([]byte, 9600))
	nextDone := answerSpeech(protocol.MethodSpeechTTSNext, fixture, map[string]any{"frames": []string{pcm}, "done": false, "segmentIndex": 0})
	status, body = testRequest(t, http.MethodPost, base+"/v1/mobile/speech/tts/next", fixture.phone.AccessToken, map[string]any{
		"deviceId": fixture.connector.deviceID, "workspaceId": "ws-1", "playbackId": "tts-1", "requestId": "tts-next-1", "maxFrames": 1,
	})
	if err := (<-nextDone).err; err != nil {
		t.Fatal(err)
	}
	if status != http.StatusOK {
		t.Fatalf("TTS next status=%d body=%s", status, body)
	}

	cancelDone := answerSpeech(protocol.MethodSpeechASRCancel, fixture, map[string]any{"cancelled": true, "absent": false})
	status, body = testRequest(t, http.MethodPost, base+"/v1/mobile/speech/asr/cancel", fixture.phone.AccessToken, map[string]any{
		"deviceId": fixture.connector.deviceID, "workspaceId": "ws-1", "uploadId": "asr-1",
	})
	if err := (<-cancelDone).err; err != nil {
		t.Fatal(err)
	}
	if status != http.StatusOK {
		t.Fatalf("ASR cancel status=%d body=%s", status, body)
	}

	stopDone := answerSpeech(protocol.MethodSpeechTTSStop, fixture, map[string]any{"stopped": true, "absent": true})
	status, body = testRequest(t, http.MethodPost, base+"/v1/mobile/speech/tts/stop", fixture.phone.AccessToken, map[string]any{
		"deviceId": fixture.connector.deviceID, "workspaceId": "ws-1", "playbackId": "tts-1",
	})
	if err := (<-stopDone).err; err != nil {
		t.Fatal(err)
	}
	if status != http.StatusOK {
		t.Fatalf("TTS stop status=%d body=%s", status, body)
	}
}

func TestMobileSpeechRequiresExplicitScope(t *testing.T) {
	fixture := newSpeechFixture(t, []string{"read"})
	status, body := testRequest(t, http.MethodPost, fixture.environment.http.URL+"/v1/mobile/speech/asr/start", fixture.phone.AccessToken, map[string]any{
		"deviceId": fixture.connector.deviceID, "workspaceId": "ws-1", "requestId": "asr-denied",
	})
	assertErrorResponse(t, status, body, http.StatusForbidden, protocol.CodeForbidden)
}

func TestSpeechPolicyRevocationCancelsOnlyRegisteredOwnerOperation(t *testing.T) {
	fixture := newSpeechFixture(t, []string{"speech"})
	policy := allowUserAccess(t, fixture.environment, fixture.phone.User.ID, fixture.connector.deviceID, []string{"ws-1"}, []string{"speech"})
	startDone := answerSpeech(protocol.MethodSpeechASRStart, fixture, map[string]any{
		"uploadId": "asr-revoke", "maxChunkBytes": 16384, "maxPcmBytes": 1024, "maxDurationSeconds": 1,
	})
	status, body := testRequest(t, http.MethodPost, fixture.environment.http.URL+"/v1/mobile/speech/asr/start", fixture.phone.AccessToken, map[string]any{
		"deviceId": fixture.connector.deviceID, "workspaceId": "ws-1", "requestId": "asr-revoke-start",
	})
	if err := (<-startDone).err; err != nil {
		t.Fatal(err)
	}
	if status != http.StatusOK {
		t.Fatalf("start status=%d body=%s", status, body)
	}

	ownerToken, _ := fixture.environment.login(t, testOwnerEmail, testOwnerPassword)
	status, body = testRequest(t, http.MethodPatch, fixture.environment.http.URL+"/v1/admin/policies/"+policy.PolicyID, ownerToken, map[string]any{
		"revision": policy.Revision, "enabled": false,
	})
	if status != http.StatusOK {
		t.Fatalf("revoke status=%d body=%s", status, body)
	}
	params, err := answerCommandWithParams(fixture.connector.connection, protocol.MethodSpeechASRCancel, map[string]any{"cancelled": true, "absent": false})
	if err != nil {
		t.Fatal(err)
	}
	var cleanup map[string]any
	if err := json.Unmarshal(params, &cleanup); err != nil {
		t.Fatal(err)
	}
	if cleanup["uploadId"] != "asr-revoke" || cleanup["workspaceId"] != "ws-1" || cleanup["ownerId"] == "" {
		t.Fatalf("cleanup params=%v", cleanup)
	}
	if _, present := cleanup["deviceId"]; present {
		t.Fatalf("cleanup leaked unexpected deviceId into Connector params: %v", cleanup)
	}
}

func TestMobileSpeechFinalFrameCanReplayWithSameRequestID(t *testing.T) {
	fixture := newSpeechFixture(t, []string{"speech"})
	startDone := answerSpeech(protocol.MethodSpeechTTSStart, fixture, map[string]any{
		"playbackId": "tts-final", "sampleRate": 24000, "segmentCount": 1, "dispatchBelowMs": 15000, "voice": "stella",
	})
	status, body := testRequest(t, http.MethodPost, fixture.environment.http.URL+"/v1/mobile/speech/tts/start", fixture.phone.AccessToken, map[string]any{
		"deviceId": fixture.connector.deviceID, "workspaceId": "ws-1", "sessionId": "sess-1", "messageId": "assistant-1", "requestId": "tts-final-start",
	})
	if err := (<-startDone).err; err != nil {
		t.Fatal(err)
	}
	if status != http.StatusOK {
		t.Fatalf("start status=%d body=%s", status, body)
	}
	result := map[string]any{"frames": []string{"AQA="}, "done": true, "segmentIndex": 1}
	for attempt := 0; attempt < 2; attempt++ {
		nextDone := answerSpeech(protocol.MethodSpeechTTSNext, fixture, result)
		status, body = testRequest(t, http.MethodPost, fixture.environment.http.URL+"/v1/mobile/speech/tts/next", fixture.phone.AccessToken, map[string]any{
			"deviceId": fixture.connector.deviceID, "workspaceId": "ws-1", "playbackId": "tts-final", "requestId": "tts-final-next", "maxFrames": 1,
		})
		if err := (<-nextDone).err; err != nil {
			t.Fatal(err)
		}
		if status != http.StatusOK {
			t.Fatalf("final replay attempt=%d status=%d body=%s", attempt, status, body)
		}
	}
}
