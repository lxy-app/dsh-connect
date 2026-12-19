package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/deepseek/dsh-connect/server/internal/protocol"
)

var (
	generatedExpertNamePattern     = regexp.MustCompile(`^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$`)
	generatedExpertRevisionPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

func validGeneratedExpertName(name string) bool {
	return len(name) > 0 && len(name) <= 64 && generatedExpertNamePattern.MatchString(name)
}

func validGeneratedExpertRef(ref protocol.MobileGeneratedExpertRef) bool {
	return validGeneratedExpertName(ref.Name) && generatedExpertRevisionPattern.MatchString(ref.Revision)
}

// parseMobileGeneratedExpert keeps omitted (ordinary prompt) distinct from an
// explicit null or malformed object, which must never silently become ordinary.
func parseMobileGeneratedExpert(raw json.RawMessage) (*protocol.MobileGeneratedExpertRef, *protocol.Error) {
	if len(raw) == 0 {
		return nil, nil
	}
	if string(bytes.TrimSpace(raw)) == "null" {
		return nil, errorPtr(protocol.NewError(protocol.CodeInvalidRequest, "expert must be an object", false))
	}
	var ref protocol.MobileGeneratedExpertRef
	if commandError := decodeRawJSON(raw, &ref); commandError != nil {
		return nil, commandError
	}
	return &ref, nil
}

// validGeneratedExpertMetaText mirrors the Connector's bounded display fields
// without ever accepting role text or paths.
func validGeneratedExpertMetaText(value string, maxBytes int) bool {
	if !utf8.ValidString(value) || strings.TrimSpace(value) == "" || len(value) > maxBytes {
		return false
	}
	for _, r := range value {
		if r == '\n' || r == '\r' || r == '\t' {
			continue
		}
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

func expectedGeneratedExpertCommand(name, revision string) string {
	return "/dshc-expert-" + name + "-" + revision[:12]
}

func validMobileGeneratedExpertList(response protocol.MobileGeneratedExpertListResponse) bool {
	if len(response.Experts) > 200 || response.UnavailableCount < 0 || response.UnavailableCount > 200 {
		return false
	}
	seen := make(map[string]struct{}, len(response.Experts))
	for _, expert := range response.Experts {
		if !validGeneratedExpertName(expert.Name) || !generatedExpertRevisionPattern.MatchString(expert.Revision) {
			return false
		}
		if _, duplicate := seen[expert.Name]; duplicate {
			return false
		}
		seen[expert.Name] = struct{}{}
		if expert.Command != expectedGeneratedExpertCommand(expert.Name, expert.Revision) {
			return false
		}
		if !validGeneratedExpertMetaText(expert.DisplayName, 128) ||
			!validGeneratedExpertMetaText(expert.Profession, 128) ||
			!validGeneratedExpertMetaText(expert.Description, 4096) {
			return false
		}
	}
	return true
}

func validMobileExpertRejection(rejection *protocol.MobileExpertRejection) bool {
	if rejection == nil {
		return true
	}
	if rejection.At < 0 {
		return false
	}
	switch rejection.Reason {
	case "legacy", "malformed", "ambiguous", "unavailable", "not-injected":
		return true
	default:
		return false
	}
}

// handleMobileDeviceGeneratedExperts lists local AI-created experts through the
// paired desktop. It requires read scope and never caches role text or paths.
func (s *Server) handleMobileDeviceGeneratedExperts(w http.ResponseWriter, r *http.Request) {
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
	requestID, err := randomToken("req_")
	if err != nil {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "could not generate requestId", true))
		return
	}
	result, commandError := s.router.Execute(r.Context(), protocol.MethodExpertGeneratedList, deviceID, requestID,
		map[string]string{"workspaceId": workspaceID}, s.config.CommandTimeout)
	if commandError != nil {
		writeAPIError(w, *normalizeExpertConnectorError(commandError))
		return
	}
	var response protocol.MobileGeneratedExpertListResponse
	if commandError := decodeRawJSON(result, &response); commandError != nil {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "desktop returned an invalid generated expert list", false))
		return
	}
	if response.Experts == nil {
		response.Experts = []protocol.MobileGeneratedExpert{}
	}
	if !validMobileGeneratedExpertList(response) {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "desktop returned an inconsistent generated expert list", false))
		return
	}
	writeJSON(w, http.StatusOK, response)
}
