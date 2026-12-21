package store

import (
	"context"
	"fmt"
	"time"

	"entgo.io/ent/dialect"
	"github.com/deepseek/dsh-connect/server/ent"
	"github.com/deepseek/dsh-connect/server/ent/invitation"
	"github.com/deepseek/dsh-connect/server/ent/invitationverification"
	"github.com/deepseek/dsh-connect/server/ent/user"
)

const (
	InvitationStatusActive   = "active"
	InvitationStatusRedeemed = "redeemed"
	InvitationStatusExpired  = "expired"
	InvitationStatusRevoked  = "revoked"
)

// Invitation is the display-safe lifecycle projection. CodeHash never leaves
// the persistence layer in an API response.
type Invitation struct {
	ID               string     `json:"invitationId"`
	CodeHash         string     `json:"-"`
	CodeSuffix       string     `json:"codeSuffix"`
	CreatedBy        string     `json:"createdBy"`
	InternalNote     string     `json:"internalNote,omitempty"`
	CreatedAt        time.Time  `json:"createdAt"`
	ExpiresAt        time.Time  `json:"expiresAt"`
	RedeemedByUserID string     `json:"redeemedByUserId,omitempty"`
	RedeemedAt       *time.Time `json:"redeemedAt,omitempty"`
	RevokedBy        string     `json:"revokedBy,omitempty"`
	RevokedAt        *time.Time `json:"revokedAt,omitempty"`
}

func (record Invitation) Status(now time.Time) string {
	switch {
	case record.RedeemedAt != nil:
		return InvitationStatusRedeemed
	case record.RevokedAt != nil:
		return InvitationStatusRevoked
	case !now.Before(record.ExpiresAt):
		return InvitationStatusExpired
	default:
		return InvitationStatusActive
	}
}

func toInvitation(record *ent.Invitation) Invitation {
	return Invitation{
		ID: record.ID, CodeHash: record.CodeHash, CodeSuffix: record.CodeSuffix,
		CreatedBy: record.CreatedBy, InternalNote: record.InternalNote,
		CreatedAt: record.CreatedAt, ExpiresAt: record.ExpiresAt,
		RedeemedByUserID: record.RedeemedByUserID, RedeemedAt: record.RedeemedAt,
		RevokedBy: record.RevokedBy, RevokedAt: record.RevokedAt,
	}
}

func invitationStatusError(record Invitation, now time.Time) error {
	switch record.Status(now) {
	case InvitationStatusRedeemed:
		return ErrInvitationUsed
	case InvitationStatusExpired:
		return ErrInvitationExpired
	case InvitationStatusRevoked:
		return ErrInvitationRevoked
	default:
		return nil
	}
}

func (s *Store) CreateInvitation(ctx context.Context, record Invitation) (Invitation, error) {
	created, err := s.client.Invitation.Create().
		SetID(record.ID).
		SetCodeHash(record.CodeHash).
		SetCodeSuffix(record.CodeSuffix).
		SetCreatedBy(record.CreatedBy).
		SetInternalNote(record.InternalNote).
		SetCreatedAt(record.CreatedAt).
		SetExpiresAt(record.ExpiresAt).
		Save(ctx)
	if err != nil {
		return Invitation{}, fmt.Errorf("create invitation: %w", err)
	}
	return toInvitation(created), nil
}

func (s *Store) Invitations(ctx context.Context, limit int) ([]Invitation, error) {
	records, err := s.client.Invitation.Query().
		Order(ent.Desc(invitation.FieldCreatedAt)).
		Limit(limit).
		All(ctx)
	if err != nil {
		return nil, fmt.Errorf("list invitations: %w", err)
	}
	result := make([]Invitation, 0, len(records))
	for _, record := range records {
		result = append(result, toInvitation(record))
	}
	return result, nil
}

func (s *Store) InvitationByID(ctx context.Context, invitationID string) (Invitation, error) {
	record, err := s.client.Invitation.Query().Where(invitation.IDEQ(invitationID)).Only(ctx)
	if ent.IsNotFound(err) {
		return Invitation{}, ErrInvitationNotFound
	}
	if err != nil {
		return Invitation{}, fmt.Errorf("load invitation: %w", err)
	}
	return toInvitation(record), nil
}

func (s *Store) InvitationByCodeHash(ctx context.Context, codeHash string, now time.Time) (Invitation, error) {
	record, err := s.client.Invitation.Query().Where(invitation.CodeHashEQ(codeHash)).Only(ctx)
	if ent.IsNotFound(err) {
		return Invitation{}, ErrInvitationNotFound
	}
	if err != nil {
		return Invitation{}, fmt.Errorf("load invitation by code: %w", err)
	}
	result := toInvitation(record)
	if err := invitationStatusError(result, now); err != nil {
		return Invitation{}, err
	}
	return result, nil
}

func (s *Store) RevokeInvitation(ctx context.Context, invitationID, actor string, now time.Time) (Invitation, error) {
	tx, err := s.client.Tx(ctx)
	if err != nil {
		return Invitation{}, fmt.Errorf("begin invitation revoke transaction: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	record, err := lockInvitation(ctx, tx, invitationID, s.databaseDialect)
	if err != nil {
		return Invitation{}, err
	}
	if err := invitationStatusError(toInvitation(record), now); err != nil {
		return Invitation{}, err
	}
	if err := record.Update().
		SetRevokedBy(actor).
		SetRevokedAt(now).
		Exec(ctx); err != nil {
		return Invitation{}, fmt.Errorf("revoke invitation: %w", err)
	}
	updated, err := tx.Invitation.Query().Where(invitation.IDEQ(invitationID)).Only(ctx)
	if err != nil {
		return Invitation{}, fmt.Errorf("reload revoked invitation: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return Invitation{}, fmt.Errorf("commit invitation revoke: %w", err)
	}
	return toInvitation(updated), nil
}

// InvitationVerification is an internal persistence projection. Secret hashes
// are excluded from JSON even when tests or diagnostics serialize the record.
type InvitationVerification struct {
	ID                    string
	InvitationID          string
	Email                 string
	CodeHash              string `json:"-"`
	CodeExpiresAt         time.Time
	LastSentAt            time.Time
	FailedAttempts        int
	ActivationTokenHash   *string `json:"-"`
	ActivationExpiresAt   *time.Time
	VerifiedAt            *time.Time
	ConsumedAt            *time.Time
	ActivationRequestID   *string
	ActivationRequestHash string `json:"-"`
	ActivatedUserID       string
	CreatedAt             time.Time
	UpdatedAt             time.Time
}

func toInvitationVerification(record *ent.InvitationVerification) InvitationVerification {
	return InvitationVerification{
		ID: record.ID, InvitationID: record.InvitationID, Email: record.Email,
		CodeHash: record.CodeHash, CodeExpiresAt: record.CodeExpiresAt,
		LastSentAt:     record.LastSentAt,
		FailedAttempts: record.FailedAttempts, ActivationTokenHash: record.ActivationTokenHash,
		ActivationExpiresAt: record.ActivationExpiresAt, VerifiedAt: record.VerifiedAt,
		ConsumedAt: record.ConsumedAt, ActivationRequestID: record.ActivationRequestID,
		ActivationRequestHash: record.ActivationRequestHash, ActivatedUserID: record.ActivatedUserID,
		CreatedAt: record.CreatedAt, UpdatedAt: record.UpdatedAt,
	}
}

// UpsertInvitationVerification issues a fresh email code. Resending replaces
// the previous code and any unused activation token without consuming the invite.
func (s *Store) UpsertInvitationVerification(
	ctx context.Context,
	verificationID, invitationID, email, codeHash string,
	codeExpiresAt time.Time,
	now time.Time,
) (InvitationVerification, error) {
	email = NormalizeEmail(email)
	tx, err := s.client.Tx(ctx)
	if err != nil {
		return InvitationVerification{}, fmt.Errorf("begin invitation verification transaction: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	invitationRecord, err := lockInvitation(ctx, tx, invitationID, s.databaseDialect)
	if err != nil {
		return InvitationVerification{}, err
	}
	if err := invitationStatusError(toInvitation(invitationRecord), now); err != nil {
		return InvitationVerification{}, err
	}
	exists, err := tx.User.Query().Where(user.EmailEQ(email)).Exist(ctx)
	if err != nil {
		return InvitationVerification{}, fmt.Errorf("check invitation email: %w", err)
	}
	if exists {
		return InvitationVerification{}, ErrUserEmailTaken
	}

	record, err := tx.InvitationVerification.Query().Where(
		invitationverification.InvitationIDEQ(invitationID),
		invitationverification.EmailEQ(email),
	).Only(ctx)
	switch {
	case ent.IsNotFound(err):
		record, err = tx.InvitationVerification.Create().
			SetID(verificationID).
			SetInvitationID(invitationID).
			SetEmail(email).
			SetCodeHash(codeHash).
			SetCodeExpiresAt(codeExpiresAt).
			SetLastSentAt(now).
			SetCreatedAt(now).
			SetUpdatedAt(now).
			Save(ctx)
	case err != nil:
		return InvitationVerification{}, fmt.Errorf("load invitation verification: %w", err)
	default:
		if now.Sub(record.LastSentAt) < time.Minute {
			return InvitationVerification{}, ErrInvitationVerificationRateLimited
		}
		err = record.Update().
			SetCodeHash(codeHash).
			SetCodeExpiresAt(codeExpiresAt).
			SetLastSentAt(now).
			SetFailedAttempts(0).
			ClearActivationTokenHash().
			ClearActivationExpiresAt().
			ClearVerifiedAt().
			ClearConsumedAt().
			ClearActivationRequestID().
			SetActivationRequestHash("").
			SetActivatedUserID("").
			SetUpdatedAt(now).
			Exec(ctx)
		if err == nil {
			record, err = tx.InvitationVerification.Query().Where(invitationverification.IDEQ(record.ID)).Only(ctx)
		}
	}
	if err != nil {
		return InvitationVerification{}, fmt.Errorf("persist invitation verification: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return InvitationVerification{}, fmt.Errorf("commit invitation verification: %w", err)
	}
	return toInvitationVerification(record), nil
}

// ConfirmInvitationEmailVerification checks the short code and persists a new
// high-entropy activation token hash. Wrong-code attempts are committed so a
// transaction rollback cannot reset the brute-force counter.
func (s *Store) ConfirmInvitationEmailVerification(
	ctx context.Context,
	verificationID, codeHash, activationTokenHash string,
	activationExpiresAt time.Time,
	now time.Time,
) (InvitationVerification, error) {
	tx, err := s.client.Tx(ctx)
	if err != nil {
		return InvitationVerification{}, fmt.Errorf("begin invitation confirmation transaction: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	record, invitationRecord, err := lockInvitationVerificationWithInvitation(ctx, tx, verificationID, s.databaseDialect)
	if err != nil {
		return InvitationVerification{}, err
	}
	if err := invitationStatusError(toInvitation(invitationRecord), now); err != nil {
		return InvitationVerification{}, err
	}
	if record.ConsumedAt != nil {
		return InvitationVerification{}, ErrInvitationUsed
	}
	if record.FailedAttempts >= 5 {
		return InvitationVerification{}, ErrInvitationVerificationAttempts
	}
	if !now.Before(record.CodeExpiresAt) {
		return InvitationVerification{}, ErrInvitationVerificationExpired
	}
	if record.CodeHash != codeHash {
		if err := record.Update().
			SetFailedAttempts(record.FailedAttempts + 1).
			SetUpdatedAt(now).
			Exec(ctx); err != nil {
			return InvitationVerification{}, fmt.Errorf("record invitation verification failure: %w", err)
		}
		if err := tx.Commit(); err != nil {
			return InvitationVerification{}, fmt.Errorf("commit invitation verification failure: %w", err)
		}
		return InvitationVerification{}, ErrInvitationVerificationInvalid
	}
	if err := record.Update().
		SetActivationTokenHash(activationTokenHash).
		SetActivationExpiresAt(activationExpiresAt).
		SetVerifiedAt(now).
		SetFailedAttempts(0).
		SetUpdatedAt(now).
		Exec(ctx); err != nil {
		return InvitationVerification{}, fmt.Errorf("persist invitation activation token: %w", err)
	}
	updated, err := tx.InvitationVerification.Query().Where(invitationverification.IDEQ(verificationID)).Only(ctx)
	if err != nil {
		return InvitationVerification{}, fmt.Errorf("reload invitation verification: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return InvitationVerification{}, fmt.Errorf("commit invitation confirmation: %w", err)
	}
	return toInvitationVerification(updated), nil
}

// ActivateInvitationInput binds one stable client request to the verified email.
// PasswordHash is precomputed outside the transaction to keep bcrypt work off
// the database lock path.
type ActivateInvitationInput struct {
	VerificationID      string
	ActivationTokenHash string
	RequestID           string
	RequestHash         string
	UserID              string
	DisplayName         string
	PasswordHash        string
	Now                 time.Time
}

func (s *Store) ActivateInvitation(ctx context.Context, input ActivateInvitationInput) (User, bool, error) {
	tx, err := s.client.Tx(ctx)
	if err != nil {
		return User{}, false, fmt.Errorf("begin invitation activation transaction: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	record, invitationRecord, err := lockInvitationVerificationWithInvitation(ctx, tx, input.VerificationID, s.databaseDialect)
	if err != nil {
		return User{}, false, err
	}
	if record.ActivationTokenHash == nil || *record.ActivationTokenHash != input.ActivationTokenHash {
		return User{}, false, ErrInvitationActivationInvalid
	}
	if record.ActivationExpiresAt == nil || !input.Now.Before(*record.ActivationExpiresAt) {
		return User{}, false, ErrInvitationActivationInvalid
	}
	if record.ActivationRequestID != nil {
		if *record.ActivationRequestID != input.RequestID || record.ActivationRequestHash != input.RequestHash || record.ActivatedUserID == "" {
			return User{}, false, ErrInvitationActivationConflict
		}
		activated, err := tx.User.Query().Where(user.IDEQ(record.ActivatedUserID)).Only(ctx)
		if ent.IsNotFound(err) {
			return User{}, false, ErrInvitationActivationInvalid
		}
		if err != nil {
			return User{}, false, fmt.Errorf("reload activated invitation user: %w", err)
		}
		if activated.Status != user.StatusActive {
			return User{}, false, ErrUserDisabled
		}
		if err := tx.Commit(); err != nil {
			return User{}, false, fmt.Errorf("commit invitation activation replay: %w", err)
		}
		return toUser(activated), true, nil
	}
	if record.ConsumedAt != nil || record.VerifiedAt == nil {
		return User{}, false, ErrInvitationActivationInvalid
	}
	if err := invitationStatusError(toInvitation(invitationRecord), input.Now); err != nil {
		return User{}, false, err
	}
	exists, err := tx.User.Query().Where(user.EmailEQ(record.Email)).Exist(ctx)
	if err != nil {
		return User{}, false, fmt.Errorf("check activated invitation email: %w", err)
	}
	if exists {
		return User{}, false, ErrUserEmailTaken
	}
	created, err := tx.User.Create().
		SetID(input.UserID).
		SetEmail(record.Email).
		SetDisplayName(input.DisplayName).
		SetPasswordHash(input.PasswordHash).
		SetRole(user.RoleMember).
		SetStatus(user.StatusActive).
		SetCreatedAt(input.Now).
		SetUpdatedAt(input.Now).
		Save(ctx)
	if err != nil {
		if ent.IsConstraintError(err) {
			return User{}, false, ErrUserEmailTaken
		}
		return User{}, false, fmt.Errorf("create invited user: %w", err)
	}
	if err := invitationRecord.Update().
		SetRedeemedByUserID(created.ID).
		SetRedeemedAt(input.Now).
		Exec(ctx); err != nil {
		return User{}, false, fmt.Errorf("consume invitation: %w", err)
	}
	if err := record.Update().
		SetConsumedAt(input.Now).
		SetActivationRequestID(input.RequestID).
		SetActivationRequestHash(input.RequestHash).
		SetActivatedUserID(created.ID).
		SetUpdatedAt(input.Now).
		Exec(ctx); err != nil {
		return User{}, false, fmt.Errorf("persist invitation activation request: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return User{}, false, fmt.Errorf("commit invitation activation: %w", err)
	}
	return toUser(created), false, nil
}

func lockInvitation(ctx context.Context, tx *ent.Tx, invitationID, databaseDialect string) (*ent.Invitation, error) {
	query := tx.Invitation.Query().Where(invitation.IDEQ(invitationID))
	if databaseDialect == dialect.Postgres {
		query = query.ForUpdate()
	}
	record, err := query.Only(ctx)
	if ent.IsNotFound(err) {
		return nil, ErrInvitationNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("lock invitation: %w", err)
	}
	return record, nil
}

func lockInvitationVerification(ctx context.Context, tx *ent.Tx, verificationID, databaseDialect string) (*ent.InvitationVerification, error) {
	query := tx.InvitationVerification.Query().Where(invitationverification.IDEQ(verificationID))
	if databaseDialect == dialect.Postgres {
		query = query.ForUpdate()
	}
	record, err := query.Only(ctx)
	if ent.IsNotFound(err) {
		return nil, ErrInvitationVerificationNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("lock invitation verification: %w", err)
	}
	return record, nil
}

// lockInvitationVerificationWithInvitation uses the same invitation →
// verification lock order as resend and revoke. The first unlocked lookup only
// reads the immutable invitation id; all mutable fields are re-read after both
// locks are held, preventing PostgreSQL resend/activation deadlocks.
func lockInvitationVerificationWithInvitation(
	ctx context.Context,
	tx *ent.Tx,
	verificationID, databaseDialect string,
) (*ent.InvitationVerification, *ent.Invitation, error) {
	identity, err := tx.InvitationVerification.Query().Where(invitationverification.IDEQ(verificationID)).Only(ctx)
	if ent.IsNotFound(err) {
		return nil, nil, ErrInvitationVerificationNotFound
	}
	if err != nil {
		return nil, nil, fmt.Errorf("load invitation verification identity: %w", err)
	}
	invitationRecord, err := lockInvitation(ctx, tx, identity.InvitationID, databaseDialect)
	if err != nil {
		return nil, nil, err
	}
	record, err := lockInvitationVerification(ctx, tx, verificationID, databaseDialect)
	if err != nil {
		return nil, nil, err
	}
	return record, invitationRecord, nil
}
