package schema

import (
	"time"

	"entgo.io/ent"
	"entgo.io/ent/schema/field"
)

// Expert binds a stable expertId to the only desktop allowed to submit later
// versions. Creation is Connector-only; there is no Admin-owned root.
type Expert struct {
	ent.Schema
}

func (Expert) Fields() []ent.Field {
	return []ent.Field{
		field.String("id").
			Unique().
			NotEmpty().
			Immutable().
			Comment("Stable manifest expertId"),
		field.String("original_device_id").
			NotEmpty().
			Immutable().
			Comment("Only this Connector device may submit later versions"),
		field.Time("created_at").
			Immutable().
			Default(time.Now),
	}
}
