package store_test

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/deepseek/dsh-connect/server/internal/store"
)

func createTestInvitation(t *testing.T, persistent *store.Store, id string, now time.Time) store.Invitation {
	t.Helper()
	record, err := persistent.CreateInvitation(context.Background(), store.Invitation{
		ID: id, CodeHash: store.HashToken("plaintext-" + id), CodeSuffix: "WXYZ",
		CreatedBy: "usr-owner", InternalNote: "beta", CreatedAt: now, ExpiresAt: now.Add(24 * time.Hour),
	})
	if err != nil {
		t.Fatalf("create invitation: %v", err)
	}
	return record
}

func issueTestVerification(t *testing.T, persistent *store.Store, verificationID, invitationID, email string, now time.Time) store.InvitationVerification {
	t.Helper()
	record, err := persistent.UpsertInvitationVerification(
		context.Background(), verificationID, invitationID, email, "email-code-hash-"+verificationID,
		now.Add(15*time.Minute), now,
	)
	if err != nil {
		t.Fatalf("issue verification: %v", err)
	}
	return record
}

func confirmTestVerification(t *testing.T, persistent *store.Store, verification store.InvitationVerification, now time.Time) string {
	t.Helper()
	tokenHash := store.HashToken("activation-" + verification.ID)
	if _, err := persistent.ConfirmInvitationEmailVerification(
		context.Background(), verification.ID, "email-code-hash-"+verification.ID,
		tokenHash, now.Add(15*time.Minute), now,
	); err != nil {
		t.Fatalf("confirm verification: %v", err)
	}
	return tokenHash
}

func TestInvitationLifecycleAndRevoke(t *testing.T) {
	persistent := newStore(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	created := createTestInvitation(t, persistent, "inv-active", now)

	validated, err := persistent.InvitationByCodeHash(ctx, store.HashToken("plaintext-inv-active"), now)
	if err != nil || validated.Status(now) != store.InvitationStatusActive {
		t.Fatalf("validate active invitation=%+v err=%v", validated, err)
	}
	revoked, err := persistent.RevokeInvitation(ctx, created.ID, "usr-admin", now.Add(time.Minute))
	if err != nil || revoked.Status(now.Add(time.Minute)) != store.InvitationStatusRevoked {
		t.Fatalf("revoke invitation=%+v err=%v", revoked, err)
	}
	if _, err := persistent.InvitationByCodeHash(ctx, store.HashToken("plaintext-inv-active"), now.Add(time.Minute)); !errors.Is(err, store.ErrInvitationRevoked) {
		t.Fatalf("validate revoked error=%v", err)
	}
	if _, err := persistent.RevokeInvitation(ctx, created.ID, "usr-admin", now.Add(2*time.Minute)); !errors.Is(err, store.ErrInvitationRevoked) {
		t.Fatalf("second revoke error=%v", err)
	}

	expired := createTestInvitation(t, persistent, "inv-expired", now.Add(-48*time.Hour))
	if _, err := persistent.InvitationByCodeHash(ctx, expired.CodeHash, now); !errors.Is(err, store.ErrInvitationExpired) {
		t.Fatalf("validate expired error=%v", err)
	}
	if _, err := persistent.InvitationByCodeHash(ctx, store.HashToken("unknown"), now); !errors.Is(err, store.ErrInvitationNotFound) {
		t.Fatalf("unknown invitation error=%v", err)
	}
}

func TestInvitationActivationCreatesMemberAndReplaysRequest(t *testing.T) {
	persistent := newStore(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	createTestInvitation(t, persistent, "inv-activate", now)
	verification := issueTestVerification(t, persistent, "ivf-activate", "inv-activate", "Guest@Example.com", now)
	tokenHash := confirmTestVerification(t, persistent, verification, now)
	input := store.ActivateInvitationInput{
		VerificationID: verification.ID, ActivationTokenHash: tokenHash,
		RequestID: "req-activate-1", RequestHash: "request-hash-1", UserID: "usr-guest",
		DisplayName: "Guest", PasswordHash: "bcrypt-hash", Now: now.Add(time.Minute),
	}
	activated, replay, err := persistent.ActivateInvitation(ctx, input)
	if err != nil || replay {
		t.Fatalf("activate user=%+v replay=%v err=%v", activated, replay, err)
	}
	if activated.Email != "guest@example.com" || activated.Role != store.RoleMember || activated.Status != store.UserStatusActive {
		t.Fatalf("unexpected activated user: %+v", activated)
	}
	input.UserID = "usr-must-not-be-used-on-replay"
	replayed, replay, err := persistent.ActivateInvitation(ctx, input)
	if err != nil || !replay || replayed.ID != activated.ID {
		t.Fatalf("replay user=%+v replay=%v err=%v", replayed, replay, err)
	}
	input.RequestHash = "different-request"
	if _, _, err := persistent.ActivateInvitation(ctx, input); !errors.Is(err, store.ErrInvitationActivationConflict) {
		t.Fatalf("conflicting replay error=%v", err)
	}
	if _, err := persistent.InvitationByCodeHash(ctx, store.HashToken("plaintext-inv-activate"), now.Add(2*time.Minute)); !errors.Is(err, store.ErrInvitationUsed) {
		t.Fatalf("redeemed invitation error=%v", err)
	}
	users, err := persistent.Users(ctx)
	if err != nil || len(users) != 1 {
		t.Fatalf("users after activation=%+v err=%v", users, err)
	}
}

func TestInvitationWrongEmailCodeAttemptsPersist(t *testing.T) {
	persistent := newStore(t)
	now := time.Now().UTC().Truncate(time.Millisecond)
	createTestInvitation(t, persistent, "inv-attempts", now)
	verification := issueTestVerification(t, persistent, "ivf-attempts", "inv-attempts", "guest@example.com", now)
	for attempt := 1; attempt <= 5; attempt++ {
		_, err := persistent.ConfirmInvitationEmailVerification(
			context.Background(), verification.ID, "wrong-code", store.HashToken(fmt.Sprintf("token-%d", attempt)),
			now.Add(15*time.Minute), now.Add(time.Duration(attempt)*time.Second),
		)
		if !errors.Is(err, store.ErrInvitationVerificationInvalid) {
			t.Fatalf("wrong attempt %d error=%v", attempt, err)
		}
	}
	if _, err := persistent.ConfirmInvitationEmailVerification(
		context.Background(), verification.ID, "email-code-hash-ivf-attempts", store.HashToken("valid-token"),
		now.Add(15*time.Minute), now.Add(6*time.Second),
	); !errors.Is(err, store.ErrInvitationVerificationAttempts) {
		t.Fatalf("attempt limit error=%v", err)
	}
}

func TestInvitationResendCooldownAndTokenRotation(t *testing.T) {
	persistent := newStore(t)
	now := time.Now().UTC().Truncate(time.Millisecond)
	createTestInvitation(t, persistent, "inv-resend", now)
	verification := issueTestVerification(t, persistent, "ivf-resend", "inv-resend", "guest@example.com", now)
	oldToken := confirmTestVerification(t, persistent, verification, now)
	if _, err := persistent.UpsertInvitationVerification(
		context.Background(), "ivf-new", "inv-resend", "guest@example.com", "new-code",
		now.Add(15*time.Minute), now.Add(30*time.Second),
	); !errors.Is(err, store.ErrInvitationVerificationRateLimited) {
		t.Fatalf("resend cooldown error=%v", err)
	}
	resent, err := persistent.UpsertInvitationVerification(
		context.Background(), "ivf-new", "inv-resend", "guest@example.com", "new-code",
		now.Add(16*time.Minute), now.Add(61*time.Second),
	)
	if err != nil || resent.ID != verification.ID {
		t.Fatalf("resend verification=%+v err=%v", resent, err)
	}
	input := store.ActivateInvitationInput{
		VerificationID: verification.ID, ActivationTokenHash: oldToken,
		RequestID: "req-old-token", RequestHash: "hash", UserID: "usr-old",
		DisplayName: "Guest", PasswordHash: "bcrypt", Now: now.Add(62 * time.Second),
	}
	if _, _, err := persistent.ActivateInvitation(context.Background(), input); !errors.Is(err, store.ErrInvitationActivationInvalid) {
		t.Fatalf("old activation token error=%v", err)
	}
}

func TestConcurrentInvitationActivationHasOneWinner(t *testing.T) {
	persistent := newStore(t)
	now := time.Now().UTC().Truncate(time.Millisecond)
	createTestInvitation(t, persistent, "inv-race", now)
	first := issueTestVerification(t, persistent, "ivf-race-1", "inv-race", "first@example.com", now)
	second := issueTestVerification(t, persistent, "ivf-race-2", "inv-race", "second@example.com", now)
	firstToken := confirmTestVerification(t, persistent, first, now)
	secondToken := confirmTestVerification(t, persistent, second, now)
	inputs := []store.ActivateInvitationInput{
		{VerificationID: first.ID, ActivationTokenHash: firstToken, RequestID: "req-race-1", RequestHash: "hash-1", UserID: "usr-race-1", DisplayName: "First", PasswordHash: "hash", Now: now.Add(time.Minute)},
		{VerificationID: second.ID, ActivationTokenHash: secondToken, RequestID: "req-race-2", RequestHash: "hash-2", UserID: "usr-race-2", DisplayName: "Second", PasswordHash: "hash", Now: now.Add(time.Minute)},
	}
	start := make(chan struct{})
	errorsCh := make(chan error, 2)
	var workers sync.WaitGroup
	for _, input := range inputs {
		workers.Add(1)
		go func() {
			defer workers.Done()
			<-start
			_, _, err := persistent.ActivateInvitation(context.Background(), input)
			errorsCh <- err
		}()
	}
	close(start)
	workers.Wait()
	close(errorsCh)
	succeeded, used := 0, 0
	for err := range errorsCh {
		switch {
		case err == nil:
			succeeded++
		case errors.Is(err, store.ErrInvitationUsed):
			used++
		default:
			t.Fatalf("concurrent activation error=%v", err)
		}
	}
	if succeeded != 1 || used != 1 {
		t.Fatalf("concurrent activation succeeded=%d used=%d", succeeded, used)
	}
	users, err := persistent.Users(context.Background())
	if err != nil || len(users) != 1 {
		t.Fatalf("users after race=%+v err=%v", users, err)
	}
}

func TestConcurrentSameEmailActivationKeepsOtherInvitationUsable(t *testing.T) {
	persistent := newStore(t)
	now := time.Now().UTC().Truncate(time.Millisecond)
	createTestInvitation(t, persistent, "inv-email-1", now)
	createTestInvitation(t, persistent, "inv-email-2", now)
	first := issueTestVerification(t, persistent, "ivf-email-1", "inv-email-1", "same@example.com", now)
	second := issueTestVerification(t, persistent, "ivf-email-2", "inv-email-2", "same@example.com", now)
	firstToken := confirmTestVerification(t, persistent, first, now)
	secondToken := confirmTestVerification(t, persistent, second, now)
	firstInput := store.ActivateInvitationInput{VerificationID: first.ID, ActivationTokenHash: firstToken, RequestID: "req-email-1", RequestHash: "hash-1", UserID: "usr-email-1", DisplayName: "First", PasswordHash: "hash", Now: now.Add(time.Minute)}
	secondInput := store.ActivateInvitationInput{VerificationID: second.ID, ActivationTokenHash: secondToken, RequestID: "req-email-2", RequestHash: "hash-2", UserID: "usr-email-2", DisplayName: "Second", PasswordHash: "hash", Now: now.Add(time.Minute)}

	if _, _, err := persistent.ActivateInvitation(context.Background(), firstInput); err != nil {
		t.Fatalf("first email activation: %v", err)
	}
	if _, _, err := persistent.ActivateInvitation(context.Background(), secondInput); !errors.Is(err, store.ErrUserEmailTaken) {
		t.Fatalf("duplicate email activation error=%v", err)
	}
	remaining, err := persistent.InvitationByID(context.Background(), "inv-email-2")
	if err != nil || remaining.Status(now.Add(time.Minute)) != store.InvitationStatusActive {
		t.Fatalf("duplicate email consumed other invitation=%+v err=%v", remaining, err)
	}
}

func TestConcurrentInvitationResendAndActivationHasOneWinner(t *testing.T) {
	persistent := newStore(t)
	now := time.Now().UTC().Truncate(time.Millisecond)
	createTestInvitation(t, persistent, "inv-resend-race", now)
	verification := issueTestVerification(t, persistent, "ivf-resend-race", "inv-resend-race", "guest@example.com", now)
	tokenHash := confirmTestVerification(t, persistent, verification, now)
	activation := store.ActivateInvitationInput{
		VerificationID: verification.ID, ActivationTokenHash: tokenHash,
		RequestID: "req-resend-race", RequestHash: "hash", UserID: "usr-resend-race",
		DisplayName: "Guest", PasswordHash: "hash", Now: now.Add(62 * time.Second),
	}

	start := make(chan struct{})
	results := make(chan error, 2)
	var workers sync.WaitGroup
	workers.Add(2)
	go func() {
		defer workers.Done()
		<-start
		_, _, err := persistent.ActivateInvitation(context.Background(), activation)
		results <- err
	}()
	go func() {
		defer workers.Done()
		<-start
		_, err := persistent.UpsertInvitationVerification(
			context.Background(), "ivf-resend-race-new", "inv-resend-race", "guest@example.com", "new-code",
			now.Add(16*time.Minute), now.Add(61*time.Second),
		)
		results <- err
	}()
	close(start)
	workers.Wait()
	close(results)

	for err := range results {
		switch {
		case err == nil:
			// Exactly one operation wins; inspect the final token below to tell which.
		case errors.Is(err, store.ErrInvitationActivationInvalid), errors.Is(err, store.ErrInvitationUsed):
		default:
			t.Fatalf("concurrent resend/activation error=%v", err)
		}
	}
	users, err := persistent.Users(context.Background())
	if err != nil {
		t.Fatalf("list users after resend race: %v", err)
	}
	activated := len(users)
	resent := 0
	verificationRecord, err := persistent.Client().InvitationVerification.Get(context.Background(), verification.ID)
	if err != nil {
		t.Fatalf("reload verification after resend race: %v", err)
	}
	if verificationRecord.CodeHash == "new-code" {
		resent = 1
	}
	if activated+resent != 1 {
		t.Fatalf("resend/activation winners activated=%d resent=%d", activated, resent)
	}
}

func TestInvitationReplayExpiresAndRequestIDsAreScopedToVerification(t *testing.T) {
	persistent := newStore(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	createTestInvitation(t, persistent, "inv-replay-expiry", now)
	verification := issueTestVerification(t, persistent, "ivf-replay-expiry", "inv-replay-expiry", "guest@example.com", now)
	tokenHash := confirmTestVerification(t, persistent, verification, now)
	input := store.ActivateInvitationInput{
		VerificationID: verification.ID, ActivationTokenHash: tokenHash,
		RequestID: "req-replay-expiry", RequestHash: "hash", UserID: "usr-replay-expiry",
		DisplayName: "Guest", PasswordHash: "hash", Now: now.Add(time.Minute),
	}
	if _, _, err := persistent.ActivateInvitation(ctx, input); err != nil {
		t.Fatalf("initial activation: %v", err)
	}
	input.Now = now.Add(16 * time.Minute)
	if _, _, err := persistent.ActivateInvitation(ctx, input); !errors.Is(err, store.ErrInvitationActivationInvalid) {
		t.Fatalf("expired activation replay error=%v", err)
	}

	createTestInvitation(t, persistent, "inv-shared-request-1", now)
	createTestInvitation(t, persistent, "inv-shared-request-2", now)
	for index := 1; index <= 2; index++ {
		verificationID := fmt.Sprintf("ivf-shared-request-%d", index)
		invitationID := fmt.Sprintf("inv-shared-request-%d", index)
		email := fmt.Sprintf("shared-%d@example.com", index)
		verification := issueTestVerification(t, persistent, verificationID, invitationID, email, now)
		tokenHash := confirmTestVerification(t, persistent, verification, now)
		_, _, err := persistent.ActivateInvitation(ctx, store.ActivateInvitationInput{
			VerificationID: verification.ID, ActivationTokenHash: tokenHash,
			RequestID: "req-shared-across-verifications", RequestHash: fmt.Sprintf("hash-%d", index),
			UserID: fmt.Sprintf("usr-shared-request-%d", index), DisplayName: "Guest",
			PasswordHash: "hash", Now: now.Add(2 * time.Minute),
		})
		if err != nil {
			t.Fatalf("shared requestId activation %d: %v", index, err)
		}
	}
}
