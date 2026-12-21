package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/deepseek/dsh-connect/server/ent/invitationverification"
	"github.com/deepseek/dsh-connect/server/internal/store"
)

type invitationEmailMessage struct {
	email     string
	code      string
	expiresAt time.Time
}

type fakeInvitationEmailSender struct {
	mu       sync.Mutex
	messages []invitationEmailMessage
	err      error
}

func (f *fakeInvitationEmailSender) SendInvitationVerification(_ context.Context, email, code string, expiresAt time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return f.err
	}
	f.messages = append(f.messages, invitationEmailMessage{email: email, code: code, expiresAt: expiresAt})
	return nil
}

func (f *fakeInvitationEmailSender) lastMessage(t *testing.T) invitationEmailMessage {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.messages) == 0 {
		t.Fatal("no invitation email sent")
	}
	return f.messages[len(f.messages)-1]
}

func newInvitationEnvironment(t *testing.T) (*adminEnvironment, *fakeInvitationEmailSender) {
	t.Helper()
	sender := &fakeInvitationEmailSender{}
	environment := newAdminEnvironmentWith(t, func(config *Config) {
		config.InvitationEmailSender = sender
	})
	return environment, sender
}

func createInvitationForTest(t *testing.T, environment *adminEnvironment, ownerToken string) createInvitationResponse {
	t.Helper()
	status, body := testRequest(t, http.MethodPost, environment.http.URL+"/v1/admin/invitations", ownerToken, map[string]any{
		"expiresInHours": 72,
		"internalNote":   "product beta",
	})
	if status != http.StatusCreated {
		t.Fatalf("create invitation status=%d body=%s", status, body)
	}
	var response createInvitationResponse
	decodeTestJSON(t, body, &response)
	if response.Code == "" || response.Invitation.ID == "" || response.Invitation.CodeSuffix == "" {
		t.Fatalf("invalid create invitation response: %+v", response)
	}
	if strings.Contains(string(body), "codeHash") {
		t.Fatal("create invitation response exposed code hash")
	}
	return response
}

func TestInvitationActivationHTTPFlowAndReplay(t *testing.T) {
	environment, sender := newInvitationEnvironment(t)
	ownerToken, _ := environment.login(t, testOwnerEmail, testOwnerPassword)
	issued := createInvitationForTest(t, environment, ownerToken)

	status, body := testRequest(t, http.MethodPost, environment.http.URL+"/v1/invitations/validate", "", map[string]string{
		"code": strings.ToLower(strings.ReplaceAll(issued.Code, "-", "")),
	})
	if status != http.StatusOK {
		t.Fatalf("validate invitation status=%d body=%s", status, body)
	}
	var validated validateInvitationResponse
	decodeTestJSON(t, body, &validated)
	if validated.InvitationID != issued.Invitation.ID {
		t.Fatalf("validated invitation=%+v", validated)
	}

	status, body = testRequest(t, http.MethodPost, environment.http.URL+"/v1/invitations/email-verifications", "", map[string]string{
		"invitationId": validated.InvitationID,
		"email":        "Guest@Example.com",
	})
	if status != http.StatusCreated {
		t.Fatalf("send email status=%d body=%s", status, body)
	}
	var verification invitationEmailVerificationResponse
	decodeTestJSON(t, body, &verification)
	message := sender.lastMessage(t)
	if message.email != "guest@example.com" || message.code != strings.TrimSpace(message.code) || len(message.code) != 6 {
		t.Fatalf("unexpected email message: %+v", message)
	}
	if strings.Contains(string(body), message.code) {
		t.Fatal("email verification code was exposed by the API")
	}

	confirmPath := environment.http.URL + "/v1/invitations/email-verifications/" + verification.VerificationID + "/confirm"
	wrongCode := "000000"
	if message.code == wrongCode {
		wrongCode = "111111"
	}
	status, body = testRequest(t, http.MethodPost, confirmPath, "", map[string]string{"code": wrongCode})
	assertErrorResponse(t, status, body, http.StatusBadRequest, "email_verification_invalid")
	status, body = testRequest(t, http.MethodPost, confirmPath, "", map[string]string{"code": message.code})
	if status != http.StatusOK {
		t.Fatalf("confirm email status=%d body=%s", status, body)
	}
	var confirmed confirmInvitationEmailVerificationResponse
	decodeTestJSON(t, body, &confirmed)
	if confirmed.ActivationToken == "" || confirmed.Email != "guest@example.com" {
		t.Fatalf("unexpected confirmation: %+v", confirmed)
	}

	activation := map[string]any{
		"requestId": "req-invited-account-1", "verificationId": verification.VerificationID,
		"activationToken": confirmed.ActivationToken, "displayName": "Invited Guest",
		"password": "guest-password-123", "acceptedTerms": true, "acceptedPrivacy": true,
	}
	status, body = testRequest(t, http.MethodPost, environment.http.URL+"/v1/invitations/activate", "", activation)
	if status != http.StatusCreated {
		t.Fatalf("activate status=%d body=%s", status, body)
	}
	var login loginResponse
	decodeTestJSON(t, body, &login)
	if login.Token == "" || login.User.Role != store.RoleMember || login.User.Status != store.UserStatusActive || login.User.Email != "guest@example.com" {
		t.Fatalf("unexpected activation login: %+v", login)
	}

	status, body = testRequest(t, http.MethodGet, environment.http.URL+"/v1/admin/auth/me", login.Token, nil)
	if status != http.StatusOK {
		t.Fatalf("activated session me status=%d body=%s", status, body)
	}
	status, body = testRequest(t, http.MethodPost, environment.http.URL+"/v1/me/pairing-codes", login.Token, nil)
	if status != http.StatusCreated {
		t.Fatalf("invited member personal pairing status=%d body=%s", status, body)
	}
	status, body = testRequest(t, http.MethodGet, environment.http.URL+"/v1/admin/users", login.Token, nil)
	assertErrorResponse(t, status, body, http.StatusForbidden, "forbidden")

	// A lost response can be retried with the same stable requestId. It creates
	// a fresh Web session for the same account rather than another user.
	status, body = testRequest(t, http.MethodPost, environment.http.URL+"/v1/invitations/activate", "", activation)
	if status != http.StatusOK {
		t.Fatalf("activation replay status=%d body=%s", status, body)
	}
	var replayed loginResponse
	decodeTestJSON(t, body, &replayed)
	if replayed.User.ID != login.User.ID || replayed.Token == "" {
		t.Fatalf("activation replay=%+v", replayed)
	}
	activation["requestId"] = "req-different-activation"
	status, body = testRequest(t, http.MethodPost, environment.http.URL+"/v1/invitations/activate", "", activation)
	assertErrorResponse(t, status, body, http.StatusConflict, "invitation_activation_conflict")

	status, body = testRequest(t, http.MethodGet, environment.http.URL+"/v1/admin/invitations", ownerToken, nil)
	if status != http.StatusOK {
		t.Fatalf("list invitations status=%d body=%s", status, body)
	}
	var listed invitationListResponse
	decodeTestJSON(t, body, &listed)
	if len(listed.Invitations) != 1 || listed.Invitations[0].Status != store.InvitationStatusRedeemed || listed.Invitations[0].RedeemedBy == nil || listed.Invitations[0].RedeemedBy.Email != "guest@example.com" {
		t.Fatalf("unexpected invitation list: %+v", listed)
	}
	if strings.Contains(string(body), issued.Code) || strings.Contains(string(body), confirmed.ActivationToken) {
		t.Fatal("invitation list exposed a plaintext credential")
	}

	status, body = testRequest(t, http.MethodPost, environment.http.URL+"/v1/invitations/validate", "", map[string]string{"code": issued.Code})
	assertErrorResponse(t, status, body, http.StatusConflict, "invitation_used")
	status, body = testRequest(t, http.MethodPost, environment.http.URL+"/v1/admin/invitations/"+issued.Invitation.ID+"/revoke", ownerToken, nil)
	assertErrorResponse(t, status, body, http.StatusConflict, "invitation_used")

	for _, table := range []string{"invitations", "invitation_verifications", "users", "audit_entries"} {
		persisted := dumpTable(t, environment.databaseURL, table)
		for _, secret := range []string{issued.Code, message.code, confirmed.ActivationToken, "guest-password-123"} {
			if strings.Contains(persisted, secret) {
				t.Fatalf("%s persisted plaintext secret", table)
			}
		}
	}

	// A replay is only a short recovery path for the same credentials. Resetting
	// the account password must prevent the original activation request from
	// minting another Web session.
	status, body = testRequest(t, http.MethodPatch, environment.http.URL+"/v1/admin/users/"+login.User.ID, ownerToken, map[string]string{
		"password": "replacement-password-456",
	})
	if status != http.StatusOK {
		t.Fatalf("reset invited password status=%d body=%s", status, body)
	}
	activation["requestId"] = "req-invited-account-1"
	status, body = testRequest(t, http.MethodPost, environment.http.URL+"/v1/invitations/activate", "", activation)
	assertErrorResponse(t, status, body, http.StatusConflict, "invitation_activation_invalid")
}

func TestInvitationAdminRBACAndStrictActivationInput(t *testing.T) {
	environment, _ := newInvitationEnvironment(t)
	ownerToken, _ := environment.login(t, testOwnerEmail, testOwnerPassword)
	issued := createInvitationForTest(t, environment, ownerToken)

	for _, item := range []struct {
		email string
		role  string
	}{
		{email: "auditor-invite@example.com", role: store.RoleAuditor},
		{email: "member-invite@example.com", role: store.RoleMember},
	} {
		status, body := testRequest(t, http.MethodPost, environment.http.URL+"/v1/admin/users", ownerToken, map[string]string{
			"email": item.email, "displayName": item.role, "password": "safe-password-123", "role": item.role,
		})
		if status != http.StatusCreated {
			t.Fatalf("create %s status=%d body=%s", item.role, status, body)
		}
		token, _ := environment.login(t, item.email, "safe-password-123")
		status, body = testRequest(t, http.MethodGet, environment.http.URL+"/v1/admin/invitations", token, nil)
		if item.role == store.RoleAuditor && status != http.StatusOK {
			t.Fatalf("auditor list invitations status=%d body=%s", status, body)
		}
		if item.role == store.RoleMember {
			assertErrorResponse(t, status, body, http.StatusForbidden, "forbidden")
		}
		status, body = testRequest(t, http.MethodPost, environment.http.URL+"/v1/admin/invitations", token, map[string]any{})
		assertErrorResponse(t, status, body, http.StatusForbidden, "forbidden")
	}

	status, body := testRequest(t, http.MethodPost, environment.http.URL+"/v1/invitations/activate", "", map[string]any{
		"requestId": "req-forged", "verificationId": "ivf-forged", "activationToken": "iva-forged",
		"displayName": "Forged", "password": "password-123", "acceptedTerms": true, "acceptedPrivacy": true,
		"role": "owner", "invitationId": issued.Invitation.ID,
	})
	assertErrorResponse(t, status, body, http.StatusBadRequest, "invalid_request")

	status, body = testRequest(t, http.MethodPost, environment.http.URL+"/v1/invitations/activate", "", map[string]any{
		"requestId": "req-long-password", "verificationId": "ivf-unknown", "activationToken": "iva-unknown",
		"displayName": "Guest", "password": strings.Repeat("p", 73), "acceptedTerms": true, "acceptedPrivacy": true,
	})
	assertErrorResponse(t, status, body, http.StatusBadRequest, "invalid_request")

	status, body = testRequest(t, http.MethodPost, environment.http.URL+"/v1/invitations/activate", "", map[string]any{
		"requestId": "req-unicode-name", "verificationId": "ivf-unknown", "activationToken": "iva-unknown",
		"displayName": strings.Repeat("界", 43), "password": "password-123", "acceptedTerms": true, "acceptedPrivacy": true,
	})
	assertErrorResponse(t, status, body, http.StatusBadRequest, "email_verification_invalid")

	status, body = testRequest(t, http.MethodPost, environment.http.URL+"/v1/admin/invitations", ownerToken, map[string]any{
		"expiresInHours": 2562048,
	})
	assertErrorResponse(t, status, body, http.StatusBadRequest, "invalid_request")
}

func TestInvitationEmailUnavailableAndExistingEmailDoNotConsumeCode(t *testing.T) {
	environment := newAdminEnvironment(t)
	ownerToken, _ := environment.login(t, testOwnerEmail, testOwnerPassword)
	issued := createInvitationForTest(t, environment, ownerToken)

	status, body := testRequest(t, http.MethodPost, environment.http.URL+"/v1/invitations/email-verifications", "", map[string]string{
		"invitationId": issued.Invitation.ID, "email": "new@example.com",
	})
	assertErrorResponse(t, status, body, http.StatusServiceUnavailable, "invitation_email_unavailable")

	environmentWithEmail, _ := newInvitationEnvironment(t)
	ownerToken, _ = environmentWithEmail.login(t, testOwnerEmail, testOwnerPassword)
	issued = createInvitationForTest(t, environmentWithEmail, ownerToken)
	status, body = testRequest(t, http.MethodPost, environmentWithEmail.http.URL+"/v1/invitations/email-verifications", "", map[string]string{
		"invitationId": issued.Invitation.ID, "email": testOwnerEmail,
	})
	assertErrorResponse(t, status, body, http.StatusConflict, "conflict")
	record, err := environmentWithEmail.server.Store().InvitationByID(context.Background(), issued.Invitation.ID)
	if err != nil || record.Status(nowUTC()) != store.InvitationStatusActive {
		t.Fatalf("failed email request consumed invitation=%+v err=%v", record, err)
	}
}

func TestInvitationEmailDeliveryFailureIsRetryableWithoutSecretLeak(t *testing.T) {
	environment, sender := newInvitationEnvironment(t)
	sender.err = errors.New("fake SMTP unavailable")
	ownerToken, _ := environment.login(t, testOwnerEmail, testOwnerPassword)
	issued := createInvitationForTest(t, environment, ownerToken)
	status, body := testRequest(t, http.MethodPost, environment.http.URL+"/v1/invitations/email-verifications", "", map[string]string{
		"invitationId": issued.Invitation.ID, "email": "guest@example.com",
	})
	assertErrorResponse(t, status, body, http.StatusServiceUnavailable, "invitation_email_failed")
	if strings.Contains(string(body), "fake SMTP unavailable") {
		t.Fatal("raw SMTP error leaked to the visitor")
	}
	status, body = testRequest(t, http.MethodPost, environment.http.URL+"/v1/invitations/email-verifications", "", map[string]string{
		"invitationId": issued.Invitation.ID, "email": "guest@example.com",
	})
	assertErrorResponse(t, status, body, http.StatusTooManyRequests, "rate_limited")
}

func TestInvitationEmailRateLimitCountsSuccessfulSends(t *testing.T) {
	environment, _ := newInvitationEnvironment(t)
	ownerToken, _ := environment.login(t, testOwnerEmail, testOwnerPassword)
	issued := createInvitationForTest(t, environment, ownerToken)

	for attempt := 1; attempt <= 6; attempt++ {
		status, body := testRequest(t, http.MethodPost, environment.http.URL+"/v1/invitations/email-verifications", "", map[string]any{
			"invitationId": issued.Invitation.ID,
			"email":        fmt.Sprintf("guest-%d@example.com", attempt),
		})
		if attempt <= 5 && status != http.StatusCreated {
			t.Fatalf("send %d status=%d body=%s", attempt, status, body)
		}
		if attempt == 6 {
			assertErrorResponse(t, status, body, http.StatusTooManyRequests, "rate_limited")
		}
	}
}

func TestInvitationEmailResendCanConfirmNewCode(t *testing.T) {
	environment, sender := newInvitationEnvironment(t)
	ownerToken, _ := environment.login(t, testOwnerEmail, testOwnerPassword)
	issued := createInvitationForTest(t, environment, ownerToken)
	send := func() invitationEmailVerificationResponse {
		t.Helper()
		status, body := testRequest(t, http.MethodPost, environment.http.URL+"/v1/invitations/email-verifications", "", map[string]string{
			"invitationId": issued.Invitation.ID, "email": "guest@example.com",
		})
		if status != http.StatusCreated {
			t.Fatalf("send verification status=%d body=%s", status, body)
		}
		var response invitationEmailVerificationResponse
		decodeTestJSON(t, body, &response)
		return response
	}

	first := send()
	firstCode := sender.lastMessage(t).code
	if _, err := environment.server.Store().Client().InvitationVerification.Update().
		Where(invitationverification.IDEQ(first.VerificationID)).
		SetLastSentAt(nowUTC().Add(-2 * time.Minute)).
		Save(context.Background()); err != nil {
		t.Fatalf("age first verification send: %v", err)
	}
	second := send()
	if second.VerificationID != first.VerificationID {
		t.Fatalf("resend changed verification id first=%s second=%s", first.VerificationID, second.VerificationID)
	}
	secondCode := sender.lastMessage(t).code
	confirmPath := environment.http.URL + "/v1/invitations/email-verifications/" + second.VerificationID + "/confirm"
	wrongCode := firstCode
	if wrongCode == secondCode {
		wrongCode = "000000"
		if wrongCode == secondCode {
			wrongCode = "111111"
		}
	}
	status, body := testRequest(t, http.MethodPost, confirmPath, "", map[string]string{"code": wrongCode})
	assertErrorResponse(t, status, body, http.StatusBadRequest, "email_verification_invalid")
	status, body = testRequest(t, http.MethodPost, confirmPath, "", map[string]string{"code": secondCode})
	if status != http.StatusOK {
		t.Fatalf("confirm resent code status=%d body=%s", status, body)
	}
}
