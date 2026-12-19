package protocol

// Native DSH speech methods are relayed only after both Server and Connector
// have enforced the explicit speech workspace grant. Audio is transient and is
// never persisted in Session events, attachments or audit details.
const (
	MethodSpeechCatalog   = "speech.catalog"
	MethodSpeechASRStart  = "speech.asr.start"
	MethodSpeechASRChunk  = "speech.asr.chunk"
	MethodSpeechASRFinish = "speech.asr.finish"
	MethodSpeechASRCancel = "speech.asr.cancel"
	MethodSpeechTTSStart  = "speech.tts.start"
	MethodSpeechTTSNext   = "speech.tts.next"
	MethodSpeechTTSStop   = "speech.tts.stop"
)

type MobileSpeechCatalogResponse struct {
	ASR MobileSpeechASRCatalog `json:"asr"`
	TTS MobileSpeechTTSCatalog `json:"tts"`
}

type MobileSpeechASRCatalog struct {
	State              string  `json:"state"`
	MaxPCMBytes        int     `json:"maxPcmBytes"`
	MaxDurationSeconds float64 `json:"maxDurationSeconds"`
	ProviderID         string  `json:"providerId,omitempty"`
	ProviderName       string  `json:"providerName,omitempty"`
	ProviderLocation   string  `json:"providerLocation,omitempty"`
	Language           string  `json:"language,omitempty"`
}

type MobileSpeechTTSCatalog struct {
	State      string   `json:"state"`
	Voices     []string `json:"voices,omitempty"`
	Voice      string   `json:"voice,omitempty"`
	SampleRate int      `json:"sampleRate,omitempty"`
}

type MobileSpeechASRStartRequest struct {
	DeviceID    string `json:"deviceId"`
	WorkspaceID string `json:"workspaceId"`
	RequestID   string `json:"requestId"`
	Language    string `json:"language,omitempty"`
}

type MobileSpeechASRStartResponse struct {
	UploadID           string  `json:"uploadId"`
	MaxChunkBytes      int     `json:"maxChunkBytes"`
	MaxPCMBytes        int     `json:"maxPcmBytes"`
	MaxDurationSeconds float64 `json:"maxDurationSeconds"`
}

type MobileSpeechASRChunkRequest struct {
	DeviceID    string `json:"deviceId"`
	WorkspaceID string `json:"workspaceId"`
	UploadID    string `json:"uploadId"`
	Seq         int    `json:"seq"`
	AudioBase64 string `json:"audioBase64"`
}

type MobileSpeechASRChunkResponse struct {
	Accepted      bool `json:"accepted"`
	NextSeq       int  `json:"nextSeq"`
	BufferedBytes int  `json:"bufferedBytes"`
}

type MobileSpeechASRFinishRequest struct {
	DeviceID    string `json:"deviceId"`
	WorkspaceID string `json:"workspaceId"`
	UploadID    string `json:"uploadId"`
	RequestID   string `json:"requestId"`
}

type MobileSpeechASRTranscript struct {
	UploadID         string  `json:"uploadId"`
	Text             string  `json:"text"`
	AudioSeconds     float64 `json:"audioSeconds"`
	InferenceSeconds float64 `json:"inferenceSeconds"`
}

type MobileSpeechASRCancelRequest struct {
	DeviceID    string `json:"deviceId"`
	WorkspaceID string `json:"workspaceId"`
	UploadID    string `json:"uploadId"`
}

type MobileSpeechTTSStartRequest struct {
	DeviceID    string `json:"deviceId"`
	WorkspaceID string `json:"workspaceId"`
	SessionID   string `json:"sessionId"`
	MessageID   string `json:"messageId"`
	RequestID   string `json:"requestId"`
}

type MobileSpeechTTSStartResponse struct {
	PlaybackID      string `json:"playbackId"`
	SampleRate      int    `json:"sampleRate"`
	SegmentCount    int    `json:"segmentCount"`
	DispatchBelowMS int    `json:"dispatchBelowMs"`
	Voice           string `json:"voice"`
}

type MobileSpeechTTSNextRequest struct {
	DeviceID    string `json:"deviceId"`
	WorkspaceID string `json:"workspaceId"`
	PlaybackID  string `json:"playbackId"`
	RequestID   string `json:"requestId"`
	MaxFrames   int    `json:"maxFrames,omitempty"`
}

type MobileSpeechTTSNextResponse struct {
	Frames       []string `json:"frames"`
	Done         bool     `json:"done"`
	SegmentIndex int      `json:"segmentIndex"`
}

type MobileSpeechTTSStopRequest struct {
	DeviceID    string `json:"deviceId"`
	WorkspaceID string `json:"workspaceId"`
	PlaybackID  string `json:"playbackId"`
}
