package schema

import (
	"time"

	"entgo.io/ent"
	"entgo.io/ent/schema/field"
	"entgo.io/ent/schema/index"
)

// Invitation admits one visitor to the invite-only personal beta. The plaintext
// code is returned to an Owner/Admin exactly once and is never persisted.
type Invitation struct {
	ent.Schema
}

func (Invitation) Fields() []ent.Field {
	return []ent.Field{
		field.String("id").
			Unique().
			NotEmpty().
			Immutable().
			Comment("Public invitation id, e.g. inv_xxx"),
		field.String("code_hash").
			Unique().
			NotEmpty().
			Immutable().
			Sensitive().
			Comment("SHA-256 hex of the normalized high-entropy invitation code"),
		field.String("code_suffix").
			NotEmpty().
			Immutable().
			Comment("Last four code characters for operator identification"),
		field.String("created_by").
			NotEmpty().
			Immutable().
			Comment("Creating user id or bootstrap"),
		field.String("internal_note").
			Optional().
			Comment("Operator-only source or campaign note"),
		field.Time("created_at").
			Immutable().
			Default(time.Now),
		field.Time("expires_at"),
		field.String("redeemed_by_user_id").
			Optional(),
		field.Time("redeemed_at").
			Optional().
			Nillable(),
		field.String("revoked_by").
			Optional(),
		field.Time("revoked_at").
			Optional().
			Nillable(),
	}
}

func (Invitation) Indexes() []ent.Index {
	return []ent.Index{
		index.Fields("expires_at"),
		index.Fields("created_at"),
		index.Fields("redeemed_by_user_id"),
	}
}
