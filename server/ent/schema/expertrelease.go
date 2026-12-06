package schema

import (
	"time"

	"entgo.io/ent"
	"entgo.io/ent/schema/field"
	"entgo.io/ent/schema/index"
)

// ExpertRelease stores exact immutable manifest bytes and their independently
// computed digest. Only lifecycle metadata and the optimistic revision change.
type ExpertRelease struct {
	ent.Schema
}

func (ExpertRelease) Fields() []ent.Field {
	return []ent.Field{
		field.String("id").
			Unique().
			NotEmpty().
			Immutable().
			Comment("Public release id, e.g. rel_xxx"),
		field.String("expert_id").
			NotEmpty().
			Immutable(),
		field.String("version").
			NotEmpty().
			Immutable(),
		field.String("manifest_json").
			Immutable().
			Comment("Exact manifestJson UTF-8 text; sha256 is not a manifest field"),
		field.String("sha256").
			Immutable().
			NotEmpty().
			Comment("Lowercase SHA-256 of exact manifestJson UTF-8 bytes"),
		field.Enum("status").
			Values("submitted", "published", "rejected", "withdrawn").
			Default("submitted"),
		field.Int64("revision").
			Default(1),
		field.String("submitted_by_device_id").
			NotEmpty().
			Immutable(),
		field.String("submission_request_id").
			NotEmpty().
			Immutable(),
		field.String("reviewed_by").
			Optional(),
		field.Time("reviewed_at").
			Optional().
			Nillable(),
		field.String("review_reason").
			Optional(),
		field.String("withdrawn_by").
			Optional(),
		field.Time("withdrawn_at").
			Optional().
			Nillable(),
		field.String("withdraw_reason").
			Optional(),
		field.Time("created_at").
			Immutable().
			Default(time.Now),
		field.Time("updated_at").
			Default(time.Now).
			UpdateDefault(time.Now),
	}
}

func (ExpertRelease) Indexes() []ent.Index {
	return []ent.Index{
		index.Fields("expert_id", "version").Unique(),
		index.Fields("submitted_by_device_id", "submission_request_id").Unique(),
		index.Fields("status", "created_at"),
	}
}
