package server

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/deepseek/dsh-connect/server/internal/protocol"
	"github.com/deepseek/dsh-connect/server/internal/store"
)

// A manifest can grow through JSON string escaping in the outer WSS frame. Keep
// a separate bounded expert envelope so every legal 64 KiB manifest remains usable.
const maxExpertRequestBytes int64 = store.ExpertManifestMaxBytes*6 + 64*1024

func expertRequestLimit(configured int64) int64 {
	if configured > maxExpertRequestBytes {
		return configured
	}
	return maxExpertRequestBytes
}

func validExpertRef(ref protocol.ExpertRef) bool {
	if !validID(ref.ExpertID) || !validID(ref.Version) || len(ref.SHA256) != 64 {
		return false
	}
	decoded, err := hex.DecodeString(ref.SHA256)
	return err == nil && len(decoded) == 32 && hex.EncodeToString(decoded) == ref.SHA256
}

// parseMobileExpertSelection distinguishes an omitted selection from explicit
// null. Only null+clearExpert:true means ordinary assistant; null alone is invalid.
func parseMobileExpertSelection(raw json.RawMessage, clearExpert *bool) (*protocol.ExpertRef, *protocol.Error) {
	if len(raw) == 0 {
		return nil, errorPtr(protocol.NewError(protocol.CodeInvalidRequest, "expertSelection is required; use null with clearExpert:true to exit", false))
	}
	if bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		if clearExpert == nil || !*clearExpert {
			return nil, errorPtr(protocol.NewError(protocol.CodeInvalidRequest, "expertSelection:null requires clearExpert:true", false))
		}
		return nil, nil
	}
	if clearExpert != nil && *clearExpert {
		return nil, errorPtr(protocol.NewError(protocol.CodeInvalidRequest, "clearExpert:true requires expertSelection:null", false))
	}
	var ref protocol.ExpertRef
	if commandError := decodeRawJSON(raw, &ref); commandError != nil || !validExpertRef(ref) {
		return nil, errorPtr(protocol.NewError(protocol.CodeInvalidRequest, "expertSelection must be an exact ExpertRef or null with clearExpert:true", false))
	}
	return &ref, nil
}

type expertAuditDetails struct {
	ReleaseID           string `json:"releaseId,omitempty"`
	ExpertID            string `json:"expertId,omitempty"`
	Version             string `json:"version,omitempty"`
	SHA256              string `json:"sha256,omitempty"`
	SubmissionRequestID string `json:"submissionRequestId,omitempty"`
	Status              string `json:"status,omitempty"`
	Revision            int64  `json:"revision,omitempty"`
	ClearExpert         bool   `json:"clearExpert,omitempty"`
}

// recordExpertAudit persists metadata only. It never copies manifestJson,
// roleText, prompt text, review reasons or Session content into audit.
func (s *Server) recordExpertAudit(actor, action, deviceID, requestID string, release *protocol.ExpertRelease, sourceIP string, commandError *protocol.Error) {
	result := "success"
	errorCode := ""
	if commandError != nil {
		result = "error"
		errorCode = commandError.Code
	}
	entry := store.AuditEntry{
		OccurredAt: nowUTC(), Actor: actor, Action: action, DeviceID: deviceID,
		RequestID: requestID, Result: result, ErrorCode: errorCode, SourceIP: sourceIP,
	}
	if release != nil {
		details := expertAuditDetails{
			ReleaseID: release.ReleaseID, ExpertID: release.ExpertID, Version: release.Version,
			SHA256: release.SHA256, SubmissionRequestID: release.SubmissionRequestID,
			Status: release.Status, Revision: release.Revision,
		}
		if encoded, err := json.Marshal(details); err == nil {
			entry.Details = encoded
		}
	}
	s.audit(entry)
}

func expertStoreError(err error) *protocol.Error {
	switch {
	case errors.Is(err, store.ErrExpertManifestInvalid):
		return errorPtr(protocol.NewError(protocol.CodeInvalidRequest, "expert manifest or release input is invalid", false))
	case errors.Is(err, store.ErrExpertManifestTooLarge):
		return errorPtr(protocol.NewError(protocol.CodePayloadTooLarge, "expert manifest exceeds 64 KiB", false))
	case errors.Is(err, store.ErrExpertDependencyUnsupported):
		return errorPtr(protocol.NewError(protocol.CodeExpertDependencyUnsupported, "M1 requires empty Skill and MCP dependency lists", false))
	case errors.Is(err, store.ErrExpertReleaseNotFound):
		return errorPtr(protocol.NewError(protocol.CodeNotFound, "expert release not found", false))
	case errors.Is(err, store.ErrExpertVersionConflict):
		return errorPtr(protocol.NewError(protocol.CodeExpertVersionConflict, "expert id and version cannot be overwritten", false))
	case errors.Is(err, store.ErrExpertSubmissionConflict):
		return errorPtr(protocol.NewError(protocol.CodeIdempotencyConflict, "submissionRequestId was already used with different manifest bytes", false))
	case errors.Is(err, store.ErrExpertOwnershipConflict):
		return errorPtr(protocol.NewError(protocol.CodeForbidden, "only the original submitting device may submit a later version", false))
	case errors.Is(err, store.ErrExpertRevisionConflict):
		return errorPtr(protocol.NewError(protocol.CodeConflict, "expectedRevision is stale", false))
	case errors.Is(err, store.ErrExpertStateConflict):
		return errorPtr(protocol.NewError(protocol.CodeConflict, "expert release state does not allow this transition", false))
	default:
		return errorPtr(protocol.NewError(protocol.CodeInternalError, "expert catalog operation failed", true))
	}
}

func writeExpertStoreError(w http.ResponseWriter, err error) *protocol.Error {
	commandError := expertStoreError(err)
	writeAPIError(w, *commandError)
	return commandError
}
