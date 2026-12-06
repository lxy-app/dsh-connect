package store

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/deepseek/dsh-connect/server/ent"
	"github.com/deepseek/dsh-connect/server/ent/expert"
	"github.com/deepseek/dsh-connect/server/ent/expertrelease"
	"github.com/deepseek/dsh-connect/server/internal/protocol"
)

const ExpertManifestMaxBytes = 64 * 1024

var (
	ErrExpertManifestInvalid       = errors.New("expert manifest is invalid")
	ErrExpertManifestTooLarge      = errors.New("expert manifest exceeds 64 KiB")
	ErrExpertDependencyUnsupported = errors.New("expert dependencies are unsupported in M1")
	ErrExpertReleaseNotFound       = errors.New("expert release not found")
	ErrExpertVersionConflict       = errors.New("expert id and version already exist with different content")
	ErrExpertSubmissionConflict    = errors.New("submission request id was already used with different manifest bytes")
	ErrExpertOwnershipConflict     = errors.New("only the original submitting device may submit this expert")
	ErrExpertRevisionConflict      = errors.New("expert release revision conflict")
	ErrExpertStateConflict         = errors.New("expert release state does not allow this transition")
)

// ExpertReleaseInput is a new immutable desktop snapshot. Both device and
// natural request id are mandatory; Admin cannot create expert releases.
type ExpertReleaseInput struct {
	ReleaseID           string
	ManifestJSON        string
	SubmittedByDeviceID string
	SubmissionRequestID string
	CreatedAt           time.Time
}

// ParseExpertManifest strictly decodes one role-only manifest and computes the
// digest over its exact decoded UTF-8 bytes. It never re-serializes the input.
func ParseExpertManifest(raw string) (protocol.ExpertManifest, string, error) {
	if len(raw) == 0 || !utf8.ValidString(raw) {
		return protocol.ExpertManifest{}, "", ErrExpertManifestInvalid
	}
	if len(raw) > ExpertManifestMaxBytes {
		return protocol.ExpertManifest{}, "", ErrExpertManifestTooLarge
	}
	presence, err := validateExactManifestFields(raw)
	if err != nil {
		return protocol.ExpertManifest{}, "", err
	}
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.DisallowUnknownFields()
	var manifest protocol.ExpertManifest
	if err := decoder.Decode(&manifest); err != nil {
		return protocol.ExpertManifest{}, "", ErrExpertManifestInvalid
	}
	var extra any
	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		return protocol.ExpertManifest{}, "", ErrExpertManifestInvalid
	}
	if manifest.ManifestVersion != 1 ||
		!validExpertIdentifier(manifest.ExpertID) || !validExpertIdentifier(manifest.Version) ||
		!validExpertText(manifest.Title, 256) || !validExpertText(manifest.RoleLabel, 128) ||
		!validExpertText(manifest.Summary, 4096) || manifest.Scenarios == nil || len(manifest.Scenarios) > 32 ||
		!validExpertText(manifest.RoleText, ExpertManifestMaxBytes) ||
		(manifest.MinDshVersion != "" && manifest.MinDshVersion != "0.2.2-rc.5") {
		return protocol.ExpertManifest{}, "", ErrExpertManifestInvalid
	}
	switch manifest.CompilerVersion {
	case "dsh-connect-role-v1":
		if presence.instructions || manifest.Behavior == nil || !validExpertBehavior(*manifest.Behavior) ||
			manifest.RoleText != compileExpertRoleV1(manifest.RoleLabel, *manifest.Behavior) {
			return protocol.ExpertManifest{}, "", ErrExpertManifestInvalid
		}
	case "dsh-connect-role-v2":
		if presence.behavior || !presence.instructions || !validExpertText(manifest.Instructions, ExpertManifestMaxBytes) ||
			manifest.RoleText != manifest.Instructions {
			return protocol.ExpertManifest{}, "", ErrExpertManifestInvalid
		}
	default:
		return protocol.ExpertManifest{}, "", ErrExpertManifestInvalid
	}
	for _, scenario := range manifest.Scenarios {
		if !validExpertText(scenario, 512) {
			return protocol.ExpertManifest{}, "", ErrExpertManifestInvalid
		}
	}
	if manifest.RequiredSkills == nil || manifest.RequiredMcp == nil || manifest.AllowedMcp == nil {
		return protocol.ExpertManifest{}, "", ErrExpertManifestInvalid
	}
	if len(manifest.RequiredSkills) != 0 || len(manifest.RequiredMcp) != 0 || len(manifest.AllowedMcp) != 0 {
		return protocol.ExpertManifest{}, "", ErrExpertDependencyUnsupported
	}
	if manifestContainsForbiddenContent(manifest) {
		return protocol.ExpertManifest{}, "", ErrExpertManifestInvalid
	}
	digest := sha256.Sum256([]byte(raw))
	return manifest, hex.EncodeToString(digest[:]), nil
}

var exactManifestFields = map[string]struct{}{
	"manifestVersion": {}, "expertId": {}, "version": {}, "title": {}, "roleLabel": {}, "summary": {},
	"scenarios": {}, "behavior": {}, "instructions": {}, "roleText": {}, "compilerVersion": {}, "requiredSkills": {},
	"requiredMcp": {}, "allowedMcp": {}, "minDshVersion": {},
}

var exactBehaviorFields = map[string]struct{}{
	"identity": {}, "objectives": {}, "workflow": {}, "outputFormat": {}, "guardrails": {}, "clarification": {},
}

type expertManifestPresence struct {
	behavior     bool
	instructions bool
}

// encoding/json matches keys case-insensitively even with tags. Validate raw
// objects as well so schema-exact casing and unknown-field rejection agree.
func validateExactManifestFields(raw string) (expertManifestPresence, error) {
	var top map[string]json.RawMessage
	if err := json.Unmarshal([]byte(raw), &top); err != nil || top == nil {
		return expertManifestPresence{}, ErrExpertManifestInvalid
	}
	for name := range top {
		if _, ok := exactManifestFields[name]; !ok {
			return expertManifestPresence{}, ErrExpertManifestInvalid
		}
	}
	if behaviorRaw, exists := top["behavior"]; exists {
		var behavior map[string]json.RawMessage
		if err := json.Unmarshal(behaviorRaw, &behavior); err != nil || behavior == nil {
			return expertManifestPresence{}, ErrExpertManifestInvalid
		}
		for name := range behavior {
			if _, ok := exactBehaviorFields[name]; !ok {
				return expertManifestPresence{}, ErrExpertManifestInvalid
			}
		}
	}
	_, behavior := top["behavior"]
	_, instructions := top["instructions"]
	return expertManifestPresence{behavior: behavior, instructions: instructions}, nil
}

func validExpertBehavior(value protocol.ExpertBehavior) bool {
	for _, field := range []string{value.Identity, value.Objectives, value.Workflow, value.OutputFormat, value.Guardrails, value.Clarification} {
		if !validExpertText(field, ExpertManifestMaxBytes) {
			return false
		}
	}
	return true
}

func compileExpertRoleV1(roleLabel string, behavior protocol.ExpertBehavior) string {
	return "You are " + roleLabel + ".\n\n## Identity\n" + behavior.Identity +
		"\n\n## Objectives\n" + behavior.Objectives +
		"\n\n## Workflow\n" + behavior.Workflow +
		"\n\n## Output format\n" + behavior.OutputFormat +
		"\n\n## Guardrails\n" + behavior.Guardrails +
		"\n\n## Clarification\n" + behavior.Clarification
}

var forbiddenExpertContent = regexp.MustCompile(`(?i)(?:https?://|javascript:|<script\b|data:text/html|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bsk-[A-Za-z0-9_-]{16,}|\b(?:api[_-]?key|access[_-]?token|secret|password)\s*[:=]\s*\S+)`)
var expertIdentifier = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)

func validExpertIdentifier(value string) bool {
	return len(value) > 0 && len(value) <= 128 && expertIdentifier.MatchString(value)
}

func validExpertText(value string, maximum int) bool {
	if strings.TrimSpace(value) == "" || !utf8.ValidString(value) {
		return false
	}
	units := 0
	for _, char := range value {
		units += utf16.RuneLen(char) // Match JavaScript string.length in the Connector.
		if units > maximum || char < 0x20 && char != '\t' && char != '\n' && char != '\r' {
			return false
		}
	}
	return true
}

func manifestContainsForbiddenContent(manifest protocol.ExpertManifest) bool {
	values := []string{
		manifest.ExpertID, manifest.Version, manifest.Title, manifest.RoleLabel, manifest.Summary, manifest.RoleText,
	}
	if manifest.Behavior != nil {
		values = append(values,
			manifest.Behavior.Identity, manifest.Behavior.Objectives, manifest.Behavior.Workflow,
			manifest.Behavior.OutputFormat, manifest.Behavior.Guardrails, manifest.Behavior.Clarification,
		)
	}
	values = append(values, manifest.Scenarios...)
	for _, value := range values {
		if forbiddenExpertContent.MatchString(value) {
			return true
		}
	}
	return false
}

// CreateExpertRelease creates an immutable desktop release and enforces both
// natural request id and expert/version idempotency.
func (s *Store) CreateExpertRelease(ctx context.Context, input ExpertReleaseInput) (protocol.ExpertRelease, error) {
	if !validExpertText(input.ReleaseID, 128) || !validExpertText(input.SubmittedByDeviceID, 128) || !validExpertText(input.SubmissionRequestID, 128) {
		return protocol.ExpertRelease{}, ErrExpertManifestInvalid
	}
	existingSubmission, found, err := s.expertSubmission(ctx, input.SubmittedByDeviceID, input.SubmissionRequestID)
	if err != nil {
		return protocol.ExpertRelease{}, err
	}
	if found {
		if existingSubmission.ManifestJSON != input.ManifestJSON {
			return protocol.ExpertRelease{}, ErrExpertSubmissionConflict
		}
		return existingSubmission, nil
	}

	manifest, digest, err := ParseExpertManifest(input.ManifestJSON)
	if err != nil {
		return protocol.ExpertRelease{}, err
	}
	existing, found, err := s.expertReleaseByVersion(ctx, manifest.ExpertID, manifest.Version)
	if err != nil {
		return protocol.ExpertRelease{}, err
	}
	if found {
		return s.resolveExistingExpertVersion(ctx, input, existing, digest)
	}

	tx, err := s.client.Tx(ctx)
	if err != nil {
		return protocol.ExpertRelease{}, fmt.Errorf("begin expert release transaction: %w", err)
	}
	committed := false
	defer func() {
		if !committed {
			_ = tx.Rollback()
		}
	}()

	expertRecord, err := tx.Expert.Query().Where(expert.IDEQ(manifest.ExpertID)).Only(ctx)
	if ent.IsNotFound(err) {
		expertRecord, err = tx.Expert.Create().
			SetID(manifest.ExpertID).
			SetOriginalDeviceID(input.SubmittedByDeviceID).
			SetCreatedAt(inputCreatedAt(input.CreatedAt)).
			Save(ctx)
	}
	if err != nil {
		_ = tx.Rollback()
		if ent.IsConstraintError(err) {
			return s.resolveExpertCreateConstraint(ctx, input, digest)
		}
		return protocol.ExpertRelease{}, fmt.Errorf("load or create expert: %w", err)
	}
	if expertRecord.OriginalDeviceID != input.SubmittedByDeviceID {
		return protocol.ExpertRelease{}, ErrExpertOwnershipConflict
	}

	now := inputCreatedAt(input.CreatedAt)
	_, err = tx.ExpertRelease.Create().
		SetID(input.ReleaseID).
		SetExpertID(manifest.ExpertID).
		SetVersion(manifest.Version).
		SetManifestJSON(input.ManifestJSON).
		SetSha256(digest).
		SetStatus(expertrelease.Status(protocol.ExpertStatusSubmitted)).
		SetRevision(1).
		SetSubmittedByDeviceID(input.SubmittedByDeviceID).
		SetSubmissionRequestID(input.SubmissionRequestID).
		SetCreatedAt(now).
		SetUpdatedAt(now).
		Save(ctx)
	if err != nil {
		_ = tx.Rollback()
		if ent.IsConstraintError(err) {
			return s.resolveExpertCreateConstraint(ctx, input, digest)
		}
		return protocol.ExpertRelease{}, fmt.Errorf("create expert release: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return protocol.ExpertRelease{}, fmt.Errorf("commit expert release: %w", err)
	}
	committed = true
	return s.ExpertRelease(ctx, input.ReleaseID)
}

func inputCreatedAt(value time.Time) time.Time {
	if value.IsZero() {
		return time.Now().UTC().Truncate(time.Millisecond)
	}
	return value.UTC()
}

func (s *Store) resolveExistingExpertVersion(ctx context.Context, input ExpertReleaseInput, existing protocol.ExpertRelease, digest string) (protocol.ExpertRelease, error) {
	root, err := s.client.Expert.Query().Where(expert.IDEQ(existing.ExpertID)).Only(ctx)
	if err != nil {
		if ent.IsNotFound(err) {
			return protocol.ExpertRelease{}, fmt.Errorf("expert release has no root: %w", err)
		}
		return protocol.ExpertRelease{}, fmt.Errorf("load expert root: %w", err)
	}
	if root.OriginalDeviceID != input.SubmittedByDeviceID {
		return protocol.ExpertRelease{}, ErrExpertOwnershipConflict
	}
	if existing.SHA256 != digest {
		return protocol.ExpertRelease{}, ErrExpertVersionConflict
	}
	return existing, nil
}

func (s *Store) resolveExpertCreateConstraint(ctx context.Context, input ExpertReleaseInput, digest string) (protocol.ExpertRelease, error) {
	existingSubmission, found, err := s.expertSubmission(ctx, input.SubmittedByDeviceID, input.SubmissionRequestID)
	if err != nil {
		return protocol.ExpertRelease{}, err
	}
	if found {
		if existingSubmission.ManifestJSON != input.ManifestJSON {
			return protocol.ExpertRelease{}, ErrExpertSubmissionConflict
		}
		return existingSubmission, nil
	}
	manifest, _, err := ParseExpertManifest(input.ManifestJSON)
	if err != nil {
		return protocol.ExpertRelease{}, err
	}
	existing, found, err := s.expertReleaseByVersion(ctx, manifest.ExpertID, manifest.Version)
	if err != nil {
		return protocol.ExpertRelease{}, err
	}
	if found {
		return s.resolveExistingExpertVersion(ctx, input, existing, digest)
	}
	return protocol.ExpertRelease{}, ErrExpertVersionConflict
}

func (s *Store) expertSubmission(ctx context.Context, deviceID, requestID string) (protocol.ExpertRelease, bool, error) {
	record, err := s.client.ExpertRelease.Query().Where(
		expertrelease.SubmittedByDeviceIDEQ(deviceID),
		expertrelease.SubmissionRequestIDEQ(requestID),
	).Only(ctx)
	if ent.IsNotFound(err) {
		return protocol.ExpertRelease{}, false, nil
	}
	if err != nil {
		return protocol.ExpertRelease{}, false, fmt.Errorf("load expert submission: %w", err)
	}
	release, err := toExpertRelease(record)
	if err != nil {
		return protocol.ExpertRelease{}, false, err
	}
	// A natural submission replay returns the original create response, not a
	// later review state. Creation always used submitted/revision=1 and
	// updatedAt=createdAt; all other fields needed for that response are immutable.
	release.Status = protocol.ExpertStatusSubmitted
	release.Revision = 1
	release.UpdatedAt = release.CreatedAt
	release.ReviewedBy = ""
	release.ReviewedAt = nil
	release.ReviewReason = ""
	release.WithdrawnBy = ""
	release.WithdrawnAt = nil
	release.WithdrawReason = ""
	return release, true, nil
}

func (s *Store) expertReleaseByVersion(ctx context.Context, expertID, version string) (protocol.ExpertRelease, bool, error) {
	record, err := s.client.ExpertRelease.Query().Where(
		expertrelease.ExpertIDEQ(expertID), expertrelease.VersionEQ(version),
	).Only(ctx)
	if ent.IsNotFound(err) {
		return protocol.ExpertRelease{}, false, nil
	}
	if err != nil {
		return protocol.ExpertRelease{}, false, fmt.Errorf("load expert version: %w", err)
	}
	release, err := toExpertRelease(record)
	return release, err == nil, err
}

// ExpertRelease returns any lifecycle state for an authorized Admin reader.
func (s *Store) ExpertRelease(ctx context.Context, releaseID string) (protocol.ExpertRelease, error) {
	record, err := s.client.ExpertRelease.Query().Where(expertrelease.IDEQ(releaseID)).Only(ctx)
	if ent.IsNotFound(err) {
		return protocol.ExpertRelease{}, ErrExpertReleaseNotFound
	}
	if err != nil {
		return protocol.ExpertRelease{}, fmt.Errorf("load expert release: %w", err)
	}
	return toExpertRelease(record)
}

// ExpertReleases lists all states or one exact status, newest first.
func (s *Store) ExpertReleases(ctx context.Context, status string) ([]protocol.ExpertRelease, error) {
	query := s.client.ExpertRelease.Query()
	if status != "" {
		switch status {
		case protocol.ExpertStatusSubmitted, protocol.ExpertStatusPublished, protocol.ExpertStatusRejected, protocol.ExpertStatusWithdrawn:
			query.Where(expertrelease.StatusEQ(expertrelease.Status(status)))
		default:
			return nil, ErrExpertManifestInvalid
		}
	}
	records, err := query.Order(ent.Desc(expertrelease.FieldCreatedAt), ent.Desc(expertrelease.FieldID)).All(ctx)
	if err != nil {
		return nil, fmt.Errorf("list expert releases: %w", err)
	}
	result := make([]protocol.ExpertRelease, 0, len(records))
	for _, record := range records {
		release, err := toExpertRelease(record)
		if err != nil {
			return nil, err
		}
		result = append(result, release)
	}
	return result, nil
}

// ReviewExpertRelease performs submitted -> published/rejected with one
// compare-and-swap update. Device identity does not prove a natural person, so
// M1 deliberately does not claim self-review prevention.
func (s *Store) ReviewExpertRelease(ctx context.Context, releaseID string, expectedRevision int64, targetStatus, actor, reason string, now time.Time) (protocol.ExpertRelease, error) {
	if expectedRevision < 1 || !validExpertText(actor, 128) ||
		(targetStatus != protocol.ExpertStatusPublished && targetStatus != protocol.ExpertStatusRejected) ||
		(targetStatus == protocol.ExpertStatusRejected && !validExpertText(reason, 4096)) {
		return protocol.ExpertRelease{}, ErrExpertStateConflict
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	affected, err := s.client.ExpertRelease.Update().Where(
		expertrelease.IDEQ(releaseID),
		expertrelease.RevisionEQ(expectedRevision),
		expertrelease.StatusEQ(expertrelease.Status(protocol.ExpertStatusSubmitted)),
	).
		SetStatus(expertrelease.Status(targetStatus)).
		SetReviewedBy(actor).
		SetReviewedAt(now.UTC()).
		SetReviewReason(reason).
		SetUpdatedAt(now.UTC()).
		AddRevision(1).
		Save(ctx)
	if err != nil {
		return protocol.ExpertRelease{}, fmt.Errorf("review expert release: %w", err)
	}
	if affected == 0 {
		return protocol.ExpertRelease{}, s.expertReleaseConditionError(ctx, releaseID, expectedRevision)
	}
	return s.ExpertRelease(ctx, releaseID)
}

// WithdrawExpertRelease performs published -> withdrawn without modifying or
// deleting the immutable manifest, so devices can synchronize revocation.
func (s *Store) WithdrawExpertRelease(ctx context.Context, releaseID string, expectedRevision int64, actor, reason string, now time.Time) (protocol.ExpertRelease, error) {
	if expectedRevision < 1 || !validExpertText(actor, 128) || !validExpertText(reason, 4096) {
		return protocol.ExpertRelease{}, ErrExpertStateConflict
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	affected, err := s.client.ExpertRelease.Update().Where(
		expertrelease.IDEQ(releaseID),
		expertrelease.RevisionEQ(expectedRevision),
		expertrelease.StatusEQ(expertrelease.Status(protocol.ExpertStatusPublished)),
	).
		SetStatus(expertrelease.Status(protocol.ExpertStatusWithdrawn)).
		SetWithdrawnBy(actor).
		SetWithdrawnAt(now.UTC()).
		SetWithdrawReason(reason).
		SetUpdatedAt(now.UTC()).
		AddRevision(1).
		Save(ctx)
	if err != nil {
		return protocol.ExpertRelease{}, fmt.Errorf("withdraw expert release: %w", err)
	}
	if affected == 0 {
		return protocol.ExpertRelease{}, s.expertReleaseConditionError(ctx, releaseID, expectedRevision)
	}
	return s.ExpertRelease(ctx, releaseID)
}

func (s *Store) expertReleaseConditionError(ctx context.Context, releaseID string, expectedRevision int64) error {
	record, err := s.client.ExpertRelease.Query().Where(expertrelease.IDEQ(releaseID)).Only(ctx)
	if ent.IsNotFound(err) {
		return ErrExpertReleaseNotFound
	}
	if err != nil {
		return fmt.Errorf("check expert release condition: %w", err)
	}
	if record.Revision != expectedRevision {
		return ErrExpertRevisionConflict
	}
	return ErrExpertStateConflict
}

// ExpertCatalog lists published summaries only; no roleText or manifest is
// disclosed by a list operation.
func (s *Store) ExpertCatalog(ctx context.Context) ([]protocol.ExpertCatalogItem, error) {
	records, err := s.client.ExpertRelease.Query().
		Where(expertrelease.StatusEQ(expertrelease.Status(protocol.ExpertStatusPublished))).
		Order(ent.Asc(expertrelease.FieldCreatedAt), ent.Asc(expertrelease.FieldID)).
		All(ctx)
	if err != nil {
		return nil, fmt.Errorf("list expert catalog: %w", err)
	}
	result := make([]protocol.ExpertCatalogItem, 0, len(records))
	for _, record := range records {
		release, err := toExpertRelease(record)
		if err != nil {
			return nil, err
		}
		manifest, _, err := ParseExpertManifest(release.ManifestJSON)
		if err != nil {
			return nil, fmt.Errorf("catalog manifest validation: %w", err)
		}
		result = append(result, protocol.ExpertCatalogItem{
			ReleaseID: release.ReleaseID, ExpertID: release.ExpertID, Version: release.Version, SHA256: release.SHA256,
			Title: manifest.Title, RoleLabel: manifest.RoleLabel, Summary: manifest.Summary,
			Status: release.Status, Revision: release.Revision, CreatedAt: release.CreatedAt, UpdatedAt: release.UpdatedAt,
		})
	}
	return result, nil
}

// ExpertCatalogRelease returns only published or withdrawn content. Submitted
// and rejected snapshots are not exposed through the device catalog channel.
func (s *Store) ExpertCatalogRelease(ctx context.Context, releaseID string) (protocol.ExpertRelease, error) {
	release, err := s.ExpertRelease(ctx, releaseID)
	if err != nil {
		return protocol.ExpertRelease{}, err
	}
	if release.Status != protocol.ExpertStatusPublished && release.Status != protocol.ExpertStatusWithdrawn {
		return protocol.ExpertRelease{}, ErrExpertReleaseNotFound
	}
	// Device catalog responses do not expose Admin or submission metadata.
	release.SubmittedByDeviceID = ""
	release.SubmissionRequestID = ""
	release.ReviewedBy = ""
	release.WithdrawnBy = ""
	return release, nil
}

func toExpertRelease(record *ent.ExpertRelease) (protocol.ExpertRelease, error) {
	manifest, digest, err := ParseExpertManifest(record.ManifestJSON)
	if err != nil || manifest.ExpertID != record.ExpertID || manifest.Version != record.Version || digest != record.Sha256 {
		return protocol.ExpertRelease{}, fmt.Errorf("stored expert release failed immutable manifest validation")
	}
	result := protocol.ExpertRelease{
		ReleaseID: record.ID, ExpertID: record.ExpertID, Version: record.Version, SHA256: record.Sha256,
		Status: string(record.Status), Revision: record.Revision, ManifestJSON: record.ManifestJSON,
		CreatedAt: record.CreatedAt.UTC(), UpdatedAt: record.UpdatedAt.UTC(),
		SubmittedByDeviceID: record.SubmittedByDeviceID, SubmissionRequestID: record.SubmissionRequestID,
		ReviewedBy: record.ReviewedBy, ReviewedAt: record.ReviewedAt, ReviewReason: record.ReviewReason,
		WithdrawnBy: record.WithdrawnBy, WithdrawnAt: record.WithdrawnAt, WithdrawReason: record.WithdrawReason,
	}
	return result, nil
}
