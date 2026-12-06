package server

import (
	"net/http"

	"github.com/deepseek/dsh-connect/server/internal/protocol"
)

// Historical expert releases remain readable; legacy review writes are retired.
func (s *Server) handleAdminExpertSubmissions(w http.ResponseWriter, r *http.Request) {
	status := r.URL.Query().Get("status")
	switch status {
	case "", protocol.ExpertStatusSubmitted, protocol.ExpertStatusPublished, protocol.ExpertStatusRejected, protocol.ExpertStatusWithdrawn:
	default:
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "invalid expert submission status", false))
		return
	}
	releases, err := s.store.ExpertReleases(r.Context(), status)
	if err != nil {
		writeExpertStoreError(w, err)
		return
	}
	if releases == nil {
		releases = []protocol.ExpertRelease{}
	}
	writeJSON(w, http.StatusOK, protocol.AdminExpertSubmissionListResponse{Submissions: releases})
}

func (s *Server) handleAdminExpertSubmission(w http.ResponseWriter, r *http.Request) {
	releaseID := r.PathValue("releaseId")
	if !validID(releaseID) {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "valid releaseId required", false))
		return
	}
	release, err := s.store.ExpertRelease(r.Context(), releaseID)
	if err != nil {
		writeExpertStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, release)
}

func (s *Server) handleAdminApproveExpertSubmission(w http.ResponseWriter, _ *http.Request) {
	writeAPIError(w, protocol.NewError(protocol.CodeMethodNotSupported, "legacy expert review is retired", false))
}

func (s *Server) handleAdminRejectExpertSubmission(w http.ResponseWriter, _ *http.Request) {
	writeAPIError(w, protocol.NewError(protocol.CodeMethodNotSupported, "legacy expert review is retired", false))
}

func (s *Server) handleAdminWithdrawExpertVersion(w http.ResponseWriter, _ *http.Request) {
	writeAPIError(w, protocol.NewError(protocol.CodeMethodNotSupported, "legacy expert review is retired", false))
}
