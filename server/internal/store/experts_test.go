package store_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/deepseek/dsh-connect/server/internal/protocol"
	"github.com/deepseek/dsh-connect/server/internal/store"
)

func expertManifestForTest(t *testing.T, expertID, version string) string {
	t.Helper()
	behavior := protocol.ExpertBehavior{
		Identity: "你是资料专家", Objectives: "提炼事实", Workflow: "先读取再整理",
		OutputFormat: "分节文本", Guardrails: "不编造", Clarification: "信息不足时提问",
	}
	raw, err := json.Marshal(protocol.ExpertManifest{
		ManifestVersion: 1, ExpertID: expertID, Version: version,
		Title: "资料专家", RoleLabel: "资料整理", Summary: "整理资料并给出结论",
		Scenarios: []string{"资料汇总"}, Behavior: &behavior,
		RoleText: expertRoleTextV1("资料整理", behavior), CompilerVersion: "dsh-connect-role-v1",
		RequiredSkills: []any{}, RequiredMcp: []any{}, AllowedMcp: []any{}, MinDshVersion: "0.2.2-rc.5",
	})
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func expertRoleTextV1(roleLabel string, behavior protocol.ExpertBehavior) string {
	return "You are " + roleLabel + ".\n\n## Identity\n" + behavior.Identity +
		"\n\n## Objectives\n" + behavior.Objectives +
		"\n\n## Workflow\n" + behavior.Workflow +
		"\n\n## Output format\n" + behavior.OutputFormat +
		"\n\n## Guardrails\n" + behavior.Guardrails +
		"\n\n## Clarification\n" + behavior.Clarification
}

func expertManifestV2ForTest(t *testing.T, expertID, version, instructions string) string {
	t.Helper()
	raw, err := json.Marshal(protocol.ExpertManifest{
		ManifestVersion: 1, ExpertID: expertID, Version: version,
		Title: "简化专家", RoleLabel: "简化专家", Summary: "使用三字段创作",
		Scenarios: []string{}, Instructions: instructions, RoleText: instructions,
		CompilerVersion: "dsh-connect-role-v2", RequiredSkills: []any{}, RequiredMcp: []any{}, AllowedMcp: []any{},
	})
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestExpertManifestStrictParsingAndExactDigest(t *testing.T) {
	t.Parallel()
	base := expertManifestForTest(t, "exp_manifest", "v1")
	pretty := strings.Replace(base, `"roleText":`, "\n  \"roleText\":", 1)
	manifest, digest, err := store.ParseExpertManifest(pretty)
	if err != nil {
		t.Fatalf("parse exact manifest: %v", err)
	}
	if manifest.ExpertID != "exp_manifest" || manifest.Version != "v1" {
		t.Fatalf("unexpected manifest identity: %+v", manifest)
	}
	sum := sha256.Sum256([]byte(pretty))
	if digest != hex.EncodeToString(sum[:]) {
		t.Fatalf("digest=%s; want %s", digest, hex.EncodeToString(sum[:]))
	}
	_, differentDigest, err := store.ParseExpertManifest(base)
	if err != nil || differentDigest == digest {
		t.Fatalf("different raw bytes must have a different digest: %v", err)
	}

	for _, test := range []struct {
		name string
		raw  string
		want error
	}{
		{name: "unknown top-level", raw: strings.Replace(base, `"manifestVersion":1`, `"manifestVersion":1,"extra":true`, 1), want: store.ErrExpertManifestInvalid},
		{name: "embedded sha256", raw: strings.Replace(base, `"manifestVersion":1`, `"manifestVersion":1,"sha256":"`+strings.Repeat("0", 64)+`"`, 1), want: store.ErrExpertManifestInvalid},
		{name: "unknown behavior", raw: strings.Replace(base, `"identity":`, `"unknown":"x","identity":`, 1), want: store.ErrExpertManifestInvalid},
		{name: "wrong field casing", raw: strings.Replace(base, `"expertId":`, `"ExpertId":`, 1), want: store.ErrExpertManifestInvalid},
		{name: "wrong behavior casing", raw: strings.Replace(base, `"identity":`, `"Identity":`, 1), want: store.ErrExpertManifestInvalid},
		{name: "missing dependencies", raw: strings.Replace(base, `,"requiredSkills":[]`, "", 1), want: store.ErrExpertManifestInvalid},
		{name: "null dependencies", raw: strings.Replace(base, `"requiredMcp":[]`, `"requiredMcp":null`, 1), want: store.ErrExpertManifestInvalid},
		{name: "required skill", raw: strings.Replace(base, `"requiredSkills":[]`, `"requiredSkills":[{"name":"x"}]`, 1), want: store.ErrExpertDependencyUnsupported},
		{name: "required MCP", raw: strings.Replace(base, `"requiredMcp":[]`, `"requiredMcp":[{"serverId":"x"}]`, 1), want: store.ErrExpertDependencyUnsupported},
		{name: "allowed MCP", raw: strings.Replace(base, `"allowedMcp":[]`, `"allowedMcp":[{"serverId":"x"}]`, 1), want: store.ErrExpertDependencyUnsupported},
		{name: "arbitrary URL", raw: strings.Replace(base, "整理资料并给出结论", "https://example.invalid", 1), want: store.ErrExpertManifestInvalid},
		{name: "script", raw: strings.Replace(base, "整理资料并给出结论", "<script>alert(1)</script>", 1), want: store.ErrExpertManifestInvalid},
		{name: "trailing value", raw: base + `{}`, want: store.ErrExpertManifestInvalid},
		{name: "wrong compiler", raw: strings.Replace(base, "dsh-connect-role-v1", "other", 1), want: store.ErrExpertManifestInvalid},
	} {
		t.Run(test.name, func(t *testing.T) {
			if _, _, err := store.ParseExpertManifest(test.raw); !errors.Is(err, test.want) {
				t.Fatalf("error=%v; want %v", err, test.want)
			}
		})
	}
	if _, _, err := store.ParseExpertManifest(strings.Repeat(" ", store.ExpertManifestMaxBytes+1)); !errors.Is(err, store.ErrExpertManifestTooLarge) {
		t.Fatalf("oversize error=%v", err)
	}

	v2base := expertManifestV2ForTest(t, "exp_exact_bytes", "1", "保留指令")
	var exact protocol.ExpertManifest
	if err := json.Unmarshal([]byte(v2base), &exact); err != nil {
		t.Fatal(err)
	}
	remaining := store.ExpertManifestMaxBytes - len(v2base)
	if remaining < 2 {
		t.Fatalf("v2 test fixture is already too large: %d bytes", len(v2base))
	}
	// v2 duplicates instructions verbatim as roleText, so each appended ASCII
	// character costs two JSON bytes. Spend an odd leftover byte in summary.
	exact.Instructions += strings.Repeat("x", remaining/2)
	exact.RoleText = exact.Instructions
	if remaining%2 != 0 {
		exact.Summary += "x"
	}
	exactRaw, err := json.Marshal(exact)
	if err != nil || len(exactRaw) != store.ExpertManifestMaxBytes {
		t.Fatalf("build exact 64 KiB manifest len=%d err=%v", len(exactRaw), err)
	}
	if _, _, err := store.ParseExpertManifest(string(exactRaw)); err != nil {
		t.Fatalf("exact 64 KiB manifest must be accepted: %v", err)
	}
}

func mutateExpertManifest(t *testing.T, raw string, mutate func(map[string]any)) string {
	t.Helper()
	var value map[string]any
	if err := json.Unmarshal([]byte(raw), &value); err != nil {
		t.Fatal(err)
	}
	mutate(value)
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

func TestExpertManifestCompilerV1AndV2Branches(t *testing.T) {
	t.Parallel()
	v1 := expertManifestForTest(t, "exp_compiler_v1", "1")
	if manifest, _, err := store.ParseExpertManifest(v1); err != nil || manifest.Behavior == nil || manifest.Instructions != "" {
		t.Fatalf("valid v1 manifest rejected: %+v err=%v", manifest, err)
	}
	instructions := "  先明确目标。\n再输出建议；避免编造。  "
	v2 := expertManifestV2ForTest(t, "exp_compiler_v2", "1", instructions)
	manifest, _, err := store.ParseExpertManifest(v2)
	if err != nil || manifest.Behavior != nil || manifest.Instructions != instructions || manifest.RoleText != instructions {
		t.Fatalf("valid v2 must preserve instructions exactly: %+v err=%v", manifest, err)
	}

	for _, test := range []struct {
		name string
		base string
		edit func(map[string]any)
	}{
		{name: "v1 missing behavior", base: v1, edit: func(value map[string]any) { delete(value, "behavior") }},
		{name: "v1 instructions empty", base: v1, edit: func(value map[string]any) { value["instructions"] = "" }},
		{name: "v1 instructions null", base: v1, edit: func(value map[string]any) { value["instructions"] = nil }},
		{name: "v1 roleText mismatch", base: v1, edit: func(value map[string]any) { value["roleText"] = "自定义角色文本" }},
		{name: "v2 missing instructions", base: v2, edit: func(value map[string]any) { delete(value, "instructions") }},
		{name: "v2 empty instructions", base: v2, edit: func(value map[string]any) {
			value["instructions"] = " \n\t "
			value["roleText"] = value["instructions"]
		}},
		{name: "v2 null instructions", base: v2, edit: func(value map[string]any) { value["instructions"] = nil; value["roleText"] = nil }},
		{name: "v2 behavior present", base: v2, edit: func(value map[string]any) { value["behavior"] = map[string]any{} }},
		{name: "v2 behavior null", base: v2, edit: func(value map[string]any) { value["behavior"] = nil }},
		{name: "v2 roleText mismatch", base: v2, edit: func(value map[string]any) { value["roleText"] = instructions + "changed" }},
		{name: "manifest version changed", base: v2, edit: func(value map[string]any) { value["manifestVersion"] = float64(2) }},
		{name: "unknown compiler", base: v2, edit: func(value map[string]any) { value["compilerVersion"] = "dsh-connect-role-v3" }},
	} {
		t.Run(test.name, func(t *testing.T) {
			raw := mutateExpertManifest(t, test.base, test.edit)
			if _, _, err := store.ParseExpertManifest(raw); !errors.Is(err, store.ErrExpertManifestInvalid) {
				t.Fatalf("error=%v; want ErrExpertManifestInvalid", err)
			}
		})
	}
}

func TestExpertReleaseAllowsUnicodeTitleWithinCharacterLimit(t *testing.T) {
	raw := mutateExpertManifest(t, expertManifestV2ForTest(t, "exp_unicode_title", "1", "先澄清问题"), func(value map[string]any) {
		value["title"] = strings.Repeat("星", 86) // 86 characters, 258 UTF-8 bytes.
	})
	if _, _, err := store.ParseExpertManifest(raw); err != nil {
		t.Fatalf("Unicode title below 256 characters should remain valid: %v", err)
	}
}

func TestExpertReleaseMatchesConnectorUTF16LimitsAndRejectsInvalidUTF8(t *testing.T) {
	base := expertManifestV2ForTest(t, "exp_unicode_limit", "1", "Review evidence")
	valid := mutateExpertManifest(t, base, func(value map[string]any) {
		value["title"], value["roleLabel"] = strings.Repeat("😀", 64), strings.Repeat("😀", 64)
	})
	if _, _, err := store.ParseExpertManifest(valid); err != nil {
		t.Fatalf("128 UTF-16 code units must remain valid: %v", err)
	}
	oversized := mutateExpertManifest(t, base, func(value map[string]any) {
		value["title"], value["roleLabel"] = strings.Repeat("😀", 65), strings.Repeat("😀", 65)
	})
	if _, _, err := store.ParseExpertManifest(oversized); !errors.Is(err, store.ErrExpertManifestInvalid) {
		t.Fatalf("130 UTF-16 code units must be rejected: %v", err)
	}
	invalidUTF8 := strings.ReplaceAll(base, "Review evidence", string([]byte{0xff}))
	if _, _, err := store.ParseExpertManifest(invalidUTF8); !errors.Is(err, store.ErrExpertManifestInvalid) {
		t.Fatalf("manifestJson must contain valid UTF-8 bytes: %v", err)
	}
}

func TestExpertReleaseRejectsCredentialsControlsAndInvalidIdentifiers(t *testing.T) {
	persistent := newStore(t)
	for _, tc := range []struct {
		name         string
		instructions string
		expertID     string
		version      string
	}{
		{name: "password", instructions: "Never print password=hunter2", expertID: "exp_safe", version: "1"},
		{name: "secret key", instructions: "Do not expose sk-abcdefghijklmnop", expertID: "exp_safe", version: "1"},
		{name: "private key", instructions: "-----BEGIN RSA PRIVATE KEY-----", expertID: "exp_safe", version: "1"},
		{name: "control char", instructions: "Handle\u0001carefully", expertID: "exp_safe", version: "1"},
		{name: "identifier space", instructions: "Review evidence", expertID: "exp invalid", version: "1"},
		{name: "identifier slash", instructions: "Review evidence", expertID: "exp_safe", version: "1/2"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw := expertManifestV2ForTest(t, tc.expertID, tc.version, tc.instructions)
			if _, _, err := store.ParseExpertManifest(raw); !errors.Is(err, store.ErrExpertManifestInvalid) {
				t.Fatalf("ParseExpertManifest error=%v; want invalid", err)
			}
			if _, err := persistent.CreateExpertRelease(context.Background(), store.ExpertReleaseInput{
				ReleaseID: "rel_" + strings.ReplaceAll(tc.name, " ", "_"), ManifestJSON: raw,
				SubmittedByDeviceID: "dev_safe", SubmissionRequestID: "submit_" + strings.ReplaceAll(tc.name, " ", "_"),
			}); !errors.Is(err, store.ErrExpertManifestInvalid) {
				t.Fatalf("direct desktop submission error=%v; want invalid", err)
			}
		})
	}
}

func TestExpertReleasePersistsV2ManifestWithoutBehavior(t *testing.T) {
	persistent := newStore(t)
	raw := expertManifestV2ForTest(t, "exp_v2_release", "1", "直接给出可核对的建议")
	created, err := persistent.CreateExpertRelease(context.Background(), store.ExpertReleaseInput{
		ReleaseID: "rel_v2", ManifestJSON: raw, SubmittedByDeviceID: "dev_v2", SubmissionRequestID: "submission_v2",
	})
	if err != nil {
		t.Fatalf("create v2 release: %v", err)
	}
	loaded, err := persistent.ExpertRelease(context.Background(), created.ReleaseID)
	if err != nil || loaded.ManifestJSON != raw || loaded.SHA256 != created.SHA256 {
		t.Fatalf("reload v2 release=%+v err=%v", loaded, err)
	}
	manifest, _, err := store.ParseExpertManifest(loaded.ManifestJSON)
	if err != nil || manifest.Behavior != nil || manifest.RoleText != manifest.Instructions {
		t.Fatalf("stored v2 manifest changed: %+v err=%v", manifest, err)
	}
}

func TestExpertReleaseNaturalIdempotencyAndOwnership(t *testing.T) {
	persistent := newStore(t)
	ctx := context.Background()
	raw := expertManifestForTest(t, "exp_idempotent", "v1")
	input := store.ExpertReleaseInput{
		ReleaseID: "rel_first", ManifestJSON: raw, SubmittedByDeviceID: "dev_owner",
		SubmissionRequestID: "submission_1", CreatedAt: time.Now().UTC().Truncate(time.Millisecond),
	}
	created, err := persistent.CreateExpertRelease(ctx, input)
	if err != nil {
		t.Fatalf("create release: %v", err)
	}
	if created.ManifestJSON != raw || created.Revision != 1 || created.Status != protocol.ExpertStatusSubmitted || created.SubmittedByDeviceID != "dev_owner" {
		t.Fatalf("unexpected created release: %+v", created)
	}
	replayed, err := persistent.CreateExpertRelease(ctx, input)
	if err != nil || replayed.ReleaseID != created.ReleaseID || replayed.ManifestJSON != raw {
		t.Fatalf("natural replay=%+v err=%v", replayed, err)
	}
	conflicting := input
	conflicting.ManifestJSON = strings.Replace(raw, "整理资料并给出结论", "另一个摘要", 1)
	if _, err := persistent.CreateExpertRelease(ctx, conflicting); !errors.Is(err, store.ErrExpertSubmissionConflict) {
		t.Fatalf("same request with different bytes error=%v", err)
	}
	versionConflict := input
	versionConflict.ReleaseID = "rel_conflict"
	versionConflict.SubmissionRequestID = "submission_2"
	versionConflict.ManifestJSON = conflicting.ManifestJSON
	if _, err := persistent.CreateExpertRelease(ctx, versionConflict); !errors.Is(err, store.ErrExpertVersionConflict) {
		t.Fatalf("version conflict error=%v", err)
	}
	reread := versionConflict
	reread.ManifestJSON = raw
	reread.ReleaseID = "rel_reread"
	got, err := persistent.CreateExpertRelease(ctx, reread)
	if err != nil || got.ReleaseID != created.ReleaseID {
		t.Fatalf("same version/digest reread=%+v err=%v", got, err)
	}
	otherDevice := input
	otherDevice.ReleaseID = "rel_other"
	otherDevice.SubmissionRequestID = "submission_other"
	otherDevice.SubmittedByDeviceID = "dev_other"
	otherDevice.ManifestJSON = expertManifestForTest(t, "exp_idempotent", "v2")
	if _, err := persistent.CreateExpertRelease(ctx, otherDevice); !errors.Is(err, store.ErrExpertOwnershipConflict) {
		t.Fatalf("cross-device later version error=%v", err)
	}
	next := input
	next.ReleaseID = "rel_v2"
	next.SubmissionRequestID = "submission_v2"
	next.ManifestJSON = expertManifestForTest(t, "exp_idempotent", "v2")
	second, err := persistent.CreateExpertRelease(ctx, next)
	if err != nil || second.Version != "v2" || second.ReleaseID != "rel_v2" {
		t.Fatalf("original device later version=%+v err=%v", second, err)
	}
}

func TestExpertReviewWithdrawAndCatalogLifecycle(t *testing.T) {
	persistent := newStore(t)
	ctx := context.Background()
	submission := store.ExpertReleaseInput{
		ReleaseID: "rel_lifecycle", ManifestJSON: expertManifestForTest(t, "exp_lifecycle", "v1"),
		SubmittedByDeviceID: "dev_1", SubmissionRequestID: "submission_lifecycle",
	}
	created, err := persistent.CreateExpertRelease(ctx, submission)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := persistent.ExpertCatalogRelease(ctx, created.ReleaseID); !errors.Is(err, store.ErrExpertReleaseNotFound) {
		t.Fatalf("submitted release leaked to catalog: %v", err)
	}
	if _, err := persistent.ReviewExpertRelease(ctx, created.ReleaseID, 2, protocol.ExpertStatusPublished, "usr_admin", "", time.Time{}); !errors.Is(err, store.ErrExpertRevisionConflict) {
		t.Fatalf("stale approve error=%v", err)
	}
	published, err := persistent.ReviewExpertRelease(ctx, created.ReleaseID, 1, protocol.ExpertStatusPublished, "usr_admin", "", time.Time{})
	if err != nil {
		t.Fatalf("approve: %v", err)
	}
	if published.Status != protocol.ExpertStatusPublished || published.Revision != 2 || published.ManifestJSON != created.ManifestJSON || published.SHA256 != created.SHA256 || published.ReviewedBy != "usr_admin" || published.ReviewedAt == nil {
		t.Fatalf("unexpected published release: %+v", published)
	}
	replayed, err := persistent.CreateExpertRelease(ctx, submission)
	if err != nil || replayed.Status != protocol.ExpertStatusSubmitted || replayed.Revision != 1 || !replayed.UpdatedAt.Equal(replayed.CreatedAt) || replayed.ReviewedAt != nil {
		t.Fatalf("submission must replay the original create result: %+v err=%v", replayed, err)
	}
	catalog, err := persistent.ExpertCatalog(ctx)
	if err != nil || len(catalog) != 1 || catalog[0].Title != "资料专家" || catalog[0].Status != protocol.ExpertStatusPublished {
		t.Fatalf("published catalog=%+v err=%v", catalog, err)
	}
	if _, err := persistent.ReviewExpertRelease(ctx, created.ReleaseID, 2, protocol.ExpertStatusPublished, "usr_admin", "", time.Time{}); !errors.Is(err, store.ErrExpertStateConflict) {
		t.Fatalf("reapprove error=%v", err)
	}
	if _, err := persistent.WithdrawExpertRelease(ctx, created.ReleaseID, 1, "usr_admin", "stale", time.Time{}); !errors.Is(err, store.ErrExpertRevisionConflict) {
		t.Fatalf("stale withdraw error=%v", err)
	}
	withdrawn, err := persistent.WithdrawExpertRelease(ctx, created.ReleaseID, 2, "usr_admin", "retire", time.Time{})
	if err != nil {
		t.Fatalf("withdraw: %v", err)
	}
	if withdrawn.Status != protocol.ExpertStatusWithdrawn || withdrawn.Revision != 3 || withdrawn.WithdrawReason != "retire" || withdrawn.WithdrawnAt == nil {
		t.Fatalf("unexpected withdrawn release: %+v", withdrawn)
	}
	catalog, err = persistent.ExpertCatalog(ctx)
	if err != nil || len(catalog) != 0 {
		t.Fatalf("withdrawn release remains listed: %+v err=%v", catalog, err)
	}
	readWithdrawn, err := persistent.ExpertCatalogRelease(ctx, created.ReleaseID)
	if err != nil || readWithdrawn.Status != protocol.ExpertStatusWithdrawn || readWithdrawn.ManifestJSON != created.ManifestJSON || readWithdrawn.SubmittedByDeviceID != "" || readWithdrawn.ReviewedBy != "" {
		t.Fatalf("withdrawn catalog get=%+v err=%v", readWithdrawn, err)
	}

	rejectedInput := store.ExpertReleaseInput{
		ReleaseID: "rel_rejected", ManifestJSON: expertManifestForTest(t, "exp_lifecycle", "v2"),
		SubmittedByDeviceID: "dev_1", SubmissionRequestID: "submission_rejected",
	}
	if _, err := persistent.CreateExpertRelease(ctx, rejectedInput); err != nil {
		t.Fatal(err)
	}
	rejected, err := persistent.ReviewExpertRelease(ctx, "rel_rejected", 1, protocol.ExpertStatusRejected, "usr_admin", "needs edits", time.Time{})
	if err != nil || rejected.Status != protocol.ExpertStatusRejected || rejected.ReviewReason != "needs edits" || rejected.Revision != 2 {
		t.Fatalf("reject=%+v err=%v", rejected, err)
	}
	if _, err := persistent.ExpertCatalogRelease(ctx, rejected.ReleaseID); !errors.Is(err, store.ErrExpertReleaseNotFound) {
		t.Fatalf("rejected release leaked to catalog: %v", err)
	}
	all, err := persistent.ExpertReleases(ctx, "")
	if err != nil || len(all) != 2 {
		t.Fatalf("all submissions=%d err=%v", len(all), err)
	}
	withdrawnOnly, err := persistent.ExpertReleases(ctx, protocol.ExpertStatusWithdrawn)
	if err != nil || len(withdrawnOnly) != 1 || withdrawnOnly[0].ReleaseID != created.ReleaseID {
		t.Fatalf("withdrawn filter=%+v err=%v", withdrawnOnly, err)
	}
}

func TestExpertCreationRequiresDesktopIdentity(t *testing.T) {
	persistent := newStore(t)
	for _, input := range []store.ExpertReleaseInput{
		{ReleaseID: "rel_no_device", ManifestJSON: expertManifestForTest(t, "exp_admin_root", "v1"), SubmissionRequestID: "req"},
		{ReleaseID: "rel_no_request", ManifestJSON: expertManifestForTest(t, "exp_admin_root", "v1"), SubmittedByDeviceID: "dev"},
		{ReleaseID: "rel_admin", ManifestJSON: expertManifestForTest(t, "exp_admin_root", "v1")},
	} {
		if _, err := persistent.CreateExpertRelease(context.Background(), input); !errors.Is(err, store.ErrExpertManifestInvalid) {
			t.Fatalf("non-desktop creation must fail: %+v err=%v", input, err)
		}
	}
	releases, err := persistent.ExpertReleases(context.Background(), "")
	if err != nil || len(releases) != 0 {
		t.Fatalf("rejected creation persisted releases: %+v err=%v", releases, err)
	}
}
