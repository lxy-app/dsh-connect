package server

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/deepseek/dsh-connect/server/internal/protocol"
	"github.com/deepseek/dsh-connect/server/internal/store"
	"github.com/go-chi/chi/v5"
)

const (
	defaultInvitationTTL = 7 * 24 * time.Hour
	maxInvitationTTL     = 30 * 24 * time.Hour
	invitationResendWait = time.Minute
)

func (s *Server) invitationRoutes(mux chi.Router) {
	mux.Route("/v1/invitations", func(r chi.Router) {
		routePOST(r, "/validate", s.handleInvitationValidate)
		routePOST(r, "/email-verifications", s.handleInvitationEmailVerificationCreate)
		routePOST(r, "/email-verifications/{verificationId}/confirm", s.handleInvitationEmailVerificationConfirm)
		routePOST(r, "/activate", s.handleInvitationActivate)
	})
}

// ---------- Admin invitation lifecycle ----------

type createInvitationRequest struct {
	ExpiresInHours int    `json:"expiresInHours,omitempty"`
	InternalNote   string `json:"internalNote,omitempty"`
}

type invitationUserView struct {
	ID          string `json:"id"`
	Email       string `json:"email"`
	DisplayName string `json:"displayName"`
}

type invitationView struct {
	ID           string              `json:"invitationId"`
	CodeSuffix   string              `json:"codeSuffix"`
	Status       string              `json:"status"`
	CreatedBy    string              `json:"createdBy"`
	InternalNote string              `json:"internalNote,omitempty"`
	CreatedAt    time.Time           `json:"createdAt"`
	ExpiresAt    time.Time           `json:"expiresAt"`
	RedeemedAt   *time.Time          `json:"redeemedAt,omitempty"`
	RedeemedBy   *invitationUserView `json:"redeemedBy,omitempty"`
	RevokedBy    string              `json:"revokedBy,omitempty"`
	RevokedAt    *time.Time          `json:"revokedAt,omitempty"`
}

type createInvitationResponse struct {
	Invitation invitationView `json:"invitation"`
	Code       string         `json:"code"`
}

type invitationListResponse struct {
	Invitations []invitationView `json:"invitations"`
}

func (s *Server) handleAdminCreateInvitation(w http.ResponseWriter, r *http.Request) {
	var request createInvitationRequest
	if commandError := decodeJSON(w, r, s.config.MaxPayloadBytes, &request); commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	if request.ExpiresInHours == 0 {
		request.ExpiresInHours = int(defaultInvitationTTL / time.Hour)
	}
	if request.ExpiresInHours < 1 || request.ExpiresInHours > int(maxInvitationTTL/time.Hour) || utf8.RuneCountInString(request.InternalNote) > 256 || strings.ContainsAny(request.InternalNote, "\x00\r\n") {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "expiresInHours must be between 1 and 720 and internalNote must be at most 256 safe characters", false))
		return
	}
	code, err := randomInvitationCode()
	if err != nil {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "could not generate invitation code", true))
		return
	}
	invitationID, err := randomToken("inv_")
	if err != nil {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "could not generate invitation identity", true))
		return
	}
	actor, _ := adminFromContext(r.Context())
	createdBy := actor.User.ID
	if actor.ViaBearer {
		createdBy = "bootstrap"
	}
	now := nowUTC()
	record, err := s.store.CreateInvitation(r.Context(), store.Invitation{
		ID: invitationID, CodeHash: store.HashToken(code), CodeSuffix: invitationCodeSuffix(code),
		CreatedBy: createdBy, InternalNote: strings.TrimSpace(request.InternalNote),
		CreatedAt: now, ExpiresAt: now.Add(time.Duration(request.ExpiresInHours) * time.Hour),
	})
	if err != nil {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "could not persist invitation", true))
		return
	}
	s.recordInvitationAudit(r, "admin.invitation.create", "success", "", invitationID, "")
	writeJSON(w, http.StatusCreated, createInvitationResponse{Invitation: s.invitationView(r, record), Code: code})
}

func (s *Server) handleAdminInvitations(w http.ResponseWriter, r *http.Request) {
	records, err := s.store.Invitations(r.Context(), 200)
	if err != nil {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "could not load invitations", true))
		return
	}
	result := make([]invitationView, 0, len(records))
	for _, record := range records {
		result = append(result, s.invitationView(r, record))
	}
	writeJSON(w, http.StatusOK, invitationListResponse{Invitations: result})
}

func (s *Server) handleAdminRevokeInvitation(w http.ResponseWriter, r *http.Request) {
	invitationID := r.PathValue("invitationId")
	if !validID(invitationID) {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "valid invitationId required", false))
		return
	}
	actor, _ := adminFromContext(r.Context())
	revokedBy := actor.User.ID
	if actor.ViaBearer {
		revokedBy = "bootstrap"
	}
	record, err := s.store.RevokeInvitation(r.Context(), invitationID, revokedBy, nowUTC())
	if errors.Is(err, store.ErrInvitationNotFound) {
		writeAPIError(w, protocol.NewError(protocol.CodeNotFound, "invitation not found", false))
		return
	}
	if err != nil {
		writeAPIError(w, invitationProtocolError(err))
		return
	}
	s.recordInvitationAudit(r, "admin.invitation.revoke", "success", "", invitationID, "")
	writeJSON(w, http.StatusOK, s.invitationView(r, record))
}

func (s *Server) invitationView(r *http.Request, record store.Invitation) invitationView {
	view := invitationView{
		ID: record.ID, CodeSuffix: record.CodeSuffix, Status: record.Status(nowUTC()),
		CreatedBy: record.CreatedBy, InternalNote: record.InternalNote,
		CreatedAt: record.CreatedAt, ExpiresAt: record.ExpiresAt,
		RedeemedAt: record.RedeemedAt, RevokedBy: record.RevokedBy, RevokedAt: record.RevokedAt,
	}
	if record.RedeemedByUserID != "" {
		if activated, err := s.store.UserByID(r.Context(), record.RedeemedByUserID); err == nil {
			view.RedeemedBy = &invitationUserView{ID: activated.ID, Email: activated.Email, DisplayName: activated.DisplayName}
		}
	}
	return view
}

// ---------- Visitor validation and email verification ----------

type validateInvitationRequest struct {
	Code string `json:"code"`
}

type validateInvitationResponse struct {
	InvitationID string    `json:"invitationId"`
	ExpiresAt    time.Time `json:"expiresAt"`
}

func (s *Server) handleInvitationValidate(w http.ResponseWriter, r *http.Request) {
	var request validateInvitationRequest
	if commandError := decodeJSON(w, r, s.config.MaxPayloadBytes, &request); commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	normalized, ok := normalizeInvitationCode(request.Code)
	if !ok {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "a complete invitation code is required", false))
		return
	}
	rateKey := "validate:" + sourceIP(r)
	if !s.invitationRateLimiter.allow(rateKey, nowUTC()) {
		writeAPIError(w, protocol.NewError(protocol.CodeRateLimited, "too many invitation attempts; try again later", false))
		return
	}
	record, err := s.store.InvitationByCodeHash(r.Context(), store.HashToken(normalized), nowUTC())
	if err != nil {
		s.invitationRateLimiter.failure(rateKey, nowUTC())
		writeAPIError(w, invitationProtocolError(err))
		return
	}
	s.invitationRateLimiter.success(rateKey)
	writeJSON(w, http.StatusOK, validateInvitationResponse{InvitationID: record.ID, ExpiresAt: record.ExpiresAt})
}

type createInvitationEmailVerificationRequest struct {
	InvitationID string `json:"invitationId"`
	Email        string `json:"email"`
}

type invitationEmailVerificationResponse struct {
	VerificationID     string    `json:"verificationId"`
	Email              string    `json:"email"`
	ExpiresAt          time.Time `json:"expiresAt"`
	ResendAfterSeconds int       `json:"resendAfterSeconds"`
}

func (s *Server) handleInvitationEmailVerificationCreate(w http.ResponseWriter, r *http.Request) {
	var request createInvitationEmailVerificationRequest
	if commandError := decodeJSON(w, r, s.config.MaxPayloadBytes, &request); commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	request.Email = store.NormalizeEmail(request.Email)
	if !validID(request.InvitationID) || !validEmail(request.Email) {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "valid invitationId and email are required", false))
		return
	}
	rateKey := "email:" + sourceIP(r)
	emailRateKey := "email-address:" + request.Email
	if !s.invitationRateLimiter.consume(rateKey, nowUTC()) || !s.invitationRateLimiter.consume(emailRateKey, nowUTC()) {
		writeAPIError(w, protocol.NewError(protocol.CodeRateLimited, "too many verification emails; try again later", false))
		return
	}
	record, err := s.store.InvitationByID(r.Context(), request.InvitationID)
	if err == nil {
		err = invitationStatusErrorForServer(record, nowUTC())
	}
	if err != nil {
		writeAPIError(w, invitationProtocolError(err))
		return
	}
	if s.invitationEmailSender == nil {
		writeAPIError(w, protocol.NewError(protocol.CodeInvitationEmailUnavailable, "invitation email delivery is not configured", true))
		return
	}
	verificationID := invitationVerificationIdentity(s.config.BootstrapToken, record.ID, request.Email)
	code, err := randomInvitationEmailCode()
	if err != nil {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "could not generate email verification code", true))
		return
	}
	now := nowUTC()
	expiresAt := now.Add(s.config.InvitationCodeTTL)
	verification, err := s.store.UpsertInvitationVerification(
		r.Context(), verificationID, record.ID, request.Email,
		invitationVerificationCodeHash(s.config.BootstrapToken, verificationID, code), expiresAt, now,
	)
	if err != nil {
		writeAPIError(w, invitationProtocolError(err))
		return
	}
	if err := s.invitationEmailSender.SendInvitationVerification(r.Context(), verification.Email, code, expiresAt); err != nil {
		s.recordInvitationAudit(r, "invitation.email.send", "error", protocol.CodeInvitationEmailFailed, record.ID, "")
		writeAPIError(w, protocol.NewError(protocol.CodeInvitationEmailFailed, "could not deliver verification email; try again", true))
		return
	}
	s.recordInvitationAudit(r, "invitation.email.send", "success", "", record.ID, "")
	writeJSON(w, http.StatusCreated, invitationEmailVerificationResponse{
		VerificationID: verification.ID, Email: verification.Email, ExpiresAt: expiresAt,
		ResendAfterSeconds: int(invitationResendWait / time.Second),
	})
}

type confirmInvitationEmailVerificationRequest struct {
	Code string `json:"code"`
}

type confirmInvitationEmailVerificationResponse struct {
	InvitationID    string    `json:"invitationId"`
	Email           string    `json:"email"`
	ActivationToken string    `json:"activationToken"`
	ExpiresAt       time.Time `json:"expiresAt"`
}

func (s *Server) handleInvitationEmailVerificationConfirm(w http.ResponseWriter, r *http.Request) {
	verificationID := r.PathValue("verificationId")
	var request confirmInvitationEmailVerificationRequest
	if commandError := decodeJSON(w, r, s.config.MaxPayloadBytes, &request); commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	if !validID(verificationID) || !validInvitationEmailCode(request.Code) {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "valid verificationId and six-digit code are required", false))
		return
	}
	rateKey := "confirm:" + sourceIP(r)
	if !s.invitationRateLimiter.allow(rateKey, nowUTC()) {
		writeAPIError(w, protocol.NewError(protocol.CodeRateLimited, "too many verification attempts; try again later", false))
		return
	}
	activationToken, err := randomToken("iva_")
	if err != nil {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "could not generate activation token", true))
		return
	}
	expiresAt := nowUTC().Add(s.config.InvitationActivationTTL)
	record, err := s.store.ConfirmInvitationEmailVerification(
		r.Context(), verificationID,
		invitationVerificationCodeHash(s.config.BootstrapToken, verificationID, request.Code),
		store.HashToken(activationToken), expiresAt, nowUTC(),
	)
	if err != nil {
		s.invitationRateLimiter.failure(rateKey, nowUTC())
		writeAPIError(w, invitationProtocolError(err))
		return
	}
	s.invitationRateLimiter.success(rateKey)
	writeJSON(w, http.StatusOK, confirmInvitationEmailVerificationResponse{
		InvitationID: record.InvitationID, Email: record.Email,
		ActivationToken: activationToken, ExpiresAt: expiresAt,
	})
}

// ---------- Atomic account activation and session recovery ----------

type activateInvitationRequest struct {
	RequestID       string `json:"requestId"`
	VerificationID  string `json:"verificationId"`
	ActivationToken string `json:"activationToken"`
	DisplayName     string `json:"displayName"`
	Password        string `json:"password"`
	AcceptedTerms   bool   `json:"acceptedTerms"`
	AcceptedPrivacy bool   `json:"acceptedPrivacy"`
}

func (s *Server) handleInvitationActivate(w http.ResponseWriter, r *http.Request) {
	var request activateInvitationRequest
	if commandError := decodeJSON(w, r, s.config.MaxPayloadBytes, &request); commandError != nil {
		writeAPIError(w, *commandError)
		return
	}
	request.DisplayName = strings.TrimSpace(request.DisplayName)
	if !validID(request.RequestID) || !validID(request.VerificationID) || !validID(request.ActivationToken) ||
		!validInvitationText(request.DisplayName, 128) || len(request.Password) < 8 || len(request.Password) > 72 || !request.AcceptedTerms || !request.AcceptedPrivacy {
		writeAPIError(w, protocol.NewError(protocol.CodeInvalidRequest, "requestId, verificationId, activationToken, displayName, an 8-72 byte password, and accepted terms/privacy are required", false))
		return
	}
	rateKey := "activate:" + sourceIP(r)
	if !s.invitationRateLimiter.allow(rateKey, nowUTC()) {
		writeAPIError(w, protocol.NewError(protocol.CodeRateLimited, "too many activation attempts; try again later", false))
		return
	}
	passwordHash, err := store.HashPassword(request.Password)
	if err != nil {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "could not secure password", true))
		return
	}
	userID, err := randomToken("usr_")
	if err != nil {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "could not generate user identity", true))
		return
	}
	user, replay, err := s.store.ActivateInvitation(r.Context(), store.ActivateInvitationInput{
		VerificationID: request.VerificationID, ActivationTokenHash: store.HashToken(request.ActivationToken),
		RequestID:   request.RequestID,
		RequestHash: invitationActivationRequestHash(s.config.BootstrapToken, request),
		UserID:      userID, DisplayName: request.DisplayName, PasswordHash: passwordHash, Now: nowUTC(),
	})
	if err != nil {
		s.invitationRateLimiter.failure(rateKey, nowUTC())
		s.recordInvitationAudit(r, "invitation.activate", "error", invitationProtocolError(err).Code, "", request.RequestID)
		writeAPIError(w, invitationProtocolError(err))
		return
	}
	token, err := randomToken("adm_")
	if err != nil {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "could not generate session token", true))
		return
	}
	sessionID, err := randomToken("ses_")
	if err != nil {
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "could not generate session identity", true))
		return
	}
	if replay {
		_, err = s.store.CreateAdminSessionWithPassword(r.Context(), token, sessionID, user.ID, s.sessionTTL(), sourceIP(r), r.UserAgent(), request.Password)
	} else {
		_, err = s.store.CreateAdminSession(r.Context(), token, sessionID, user.ID, s.sessionTTL(), sourceIP(r), r.UserAgent())
	}
	if err != nil {
		if errors.Is(err, store.ErrInvitationActivationInvalid) {
			writeAPIError(w, invitationProtocolError(err))
			return
		}
		if errors.Is(err, store.ErrUserDisabled) {
			writeAPIError(w, protocol.NewError(protocol.CodeForbidden, "account is disabled", false))
			return
		}
		writeAPIError(w, protocol.NewError(protocol.CodeInternalError, "could not persist session", true))
		return
	}
	s.invitationRateLimiter.success(rateKey)
	s.audit(store.AuditEntry{
		OccurredAt: nowUTC(), Actor: "user:" + user.ID, Action: "invitation.activate",
		RequestID: request.RequestID, Result: "success", SourceIP: sourceIP(r),
	})
	user.PasswordHash = ""
	status := http.StatusCreated
	if replay {
		status = http.StatusOK
	}
	writeJSON(w, status, loginResponse{Token: token, ExpiresAt: nowUTC().Add(s.sessionTTL()), User: user})
}

// ---------- Helpers ----------

func randomInvitationCode() (string, error) {
	code, err := randomPairingCode()
	if err != nil {
		return "", err
	}
	return "DSHC-" + code, nil
}

func normalizeInvitationCode(value string) (string, bool) {
	value = strings.ToUpper(strings.TrimSpace(value))
	value = strings.ReplaceAll(value, "-", "")
	if !strings.HasPrefix(value, "DSHC") || len(value) != len("DSHC")+24 {
		return "", false
	}
	raw := strings.TrimPrefix(value, "DSHC")
	for _, character := range raw {
		if (character < 'A' || character > 'Z') && (character < '2' || character > '7') {
			return "", false
		}
	}
	var result strings.Builder
	result.WriteString("DSHC")
	for index, character := range raw {
		if index%4 == 0 {
			result.WriteByte('-')
		}
		result.WriteRune(character)
	}
	return result.String(), true
}

func invitationCodeSuffix(code string) string {
	normalized, _ := normalizeInvitationCode(code)
	return normalized[len(normalized)-4:]
}

func randomInvitationEmailCode() (string, error) {
	value, err := rand.Int(rand.Reader, big.NewInt(1000000))
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%06d", value.Int64()), nil
}

func validInvitationEmailCode(code string) bool {
	if len(code) != 6 {
		return false
	}
	for _, character := range code {
		if character < '0' || character > '9' {
			return false
		}
	}
	return true
}

func validInvitationText(value string, maxCharacters int) bool {
	return value != "" && utf8.RuneCountInString(value) <= maxCharacters && !strings.ContainsAny(value, "\x00\r\n")
}

func invitationVerificationCodeHash(secret, verificationID, code string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte("invitation-email-v1\x00" + verificationID + "\x00" + code))
	return hex.EncodeToString(mac.Sum(nil))
}

func invitationVerificationIdentity(secret, invitationID, email string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte("invitation-verification-id-v1\x00" + invitationID + "\x00" + email))
	return "ivf_" + hex.EncodeToString(mac.Sum(nil))
}

func invitationActivationRequestHash(secret string, request activateInvitationRequest) string {
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(strings.Join([]string{
		"invitation-activation-v1", request.VerificationID, request.ActivationToken,
		request.DisplayName, request.Password,
	}, "\x00")))
	return hex.EncodeToString(mac.Sum(nil))
}

func invitationStatusErrorForServer(record store.Invitation, now time.Time) error {
	switch record.Status(now) {
	case store.InvitationStatusRedeemed:
		return store.ErrInvitationUsed
	case store.InvitationStatusExpired:
		return store.ErrInvitationExpired
	case store.InvitationStatusRevoked:
		return store.ErrInvitationRevoked
	default:
		return nil
	}
}

func invitationProtocolError(err error) protocol.Error {
	switch {
	case errors.Is(err, store.ErrInvitationNotFound):
		return protocol.NewError(protocol.CodeInvitationInvalid, "invitation code is invalid", false)
	case errors.Is(err, store.ErrInvitationUsed):
		return protocol.NewError(protocol.CodeInvitationUsed, "invitation has already been used", false)
	case errors.Is(err, store.ErrInvitationExpired):
		return protocol.NewError(protocol.CodeInvitationExpired, "invitation has expired", false)
	case errors.Is(err, store.ErrInvitationRevoked):
		return protocol.NewError(protocol.CodeInvitationRevoked, "invitation has been revoked", false)
	case errors.Is(err, store.ErrInvitationVerificationNotFound), errors.Is(err, store.ErrInvitationVerificationInvalid):
		return protocol.NewError(protocol.CodeInvitationVerificationInvalid, "email verification code is invalid", false)
	case errors.Is(err, store.ErrInvitationVerificationExpired):
		return protocol.NewError(protocol.CodeInvitationVerificationExpired, "email verification code has expired", false)
	case errors.Is(err, store.ErrInvitationVerificationAttempts):
		return protocol.NewError(protocol.CodeInvitationVerificationAttempts, "too many verification attempts; request a new code", false)
	case errors.Is(err, store.ErrInvitationVerificationRateLimited):
		return protocol.NewError(protocol.CodeRateLimited, "too many verification attempts; try again later", false)
	case errors.Is(err, store.ErrInvitationActivationInvalid):
		return protocol.NewError(protocol.CodeInvitationActivationInvalid, "activation token is invalid or expired", false)
	case errors.Is(err, store.ErrInvitationActivationConflict):
		return protocol.NewError(protocol.CodeInvitationActivationConflict, "requestId was already used with different activation input", false)
	case errors.Is(err, store.ErrUserEmailTaken):
		return protocol.NewError(protocol.CodeConflict, "email is already registered", false)
	case errors.Is(err, store.ErrUserDisabled):
		return protocol.NewError(protocol.CodeForbidden, "account is disabled", false)
	default:
		return protocol.NewError(protocol.CodeInternalError, "could not process invitation", true)
	}
}

func (s *Server) recordInvitationAudit(r *http.Request, action, result, errorCode, invitationID, requestID string) {
	actor := auditActor(r)
	var details json.RawMessage
	if invitationID != "" {
		encoded, _ := json.Marshal(map[string]string{"invitationId": invitationID})
		details = encoded
	}
	s.audit(store.AuditEntry{
		OccurredAt: nowUTC(), Actor: actor, Action: action, RequestID: requestID,
		Result: result, ErrorCode: errorCode, SourceIP: sourceIP(r), Details: details,
	})
}
